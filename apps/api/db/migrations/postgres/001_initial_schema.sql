-- =============================================================================
-- FinCore Project 02 — PostgreSQL 16 + pgvector Production Schema Migration 001
-- Double-Entry Immutable Ledger, Payment Intents, Holds, Settlements, Disputes,
-- Reconciliation, Risk Alerts, Auth/MFA Sessions, Audit Logs, Jobs & AI RAG.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "vector";

-- 1. Users & Customer Profiles
CREATE TABLE IF NOT EXISTS users (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  email             TEXT NOT NULL UNIQUE,
  full_name         TEXT NOT NULL,
  phone             TEXT,
  password_hash     TEXT NOT NULL,
  role              TEXT NOT NULL CHECK (role IN ('customer','support_agent','operations_analyst','finance_admin','platform_admin')),
  kyc_status        TEXT NOT NULL DEFAULT 'SIMULATED_VERIFIED' CHECK (kyc_status IN ('PENDING','SIMULATED_VERIFIED','MANUAL_REVIEW','RESTRICTED')),
  mfa_enabled       BOOLEAN NOT NULL DEFAULT TRUE,
  mfa_secret_hash   TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','CLOSED')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_users_tenant_role ON users(tenant_id, role);

-- 2. Sessions & Refresh Token Rotation (stores SHA-256 hash only, never raw token)
CREATE TABLE IF NOT EXISTS sessions (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  mfa_verified_at   TIMESTAMPTZ,
  stepup_expires_at TIMESTAMPTZ,
  user_agent        TEXT,
  ip_address        TEXT,
  revoked_at        TIMESTAMPTZ,
  expires_at        TIMESTAMPTZ NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

-- 3. Accounts / Wallets (optimistic version + pessimistic FOR UPDATE support)
CREATE TABLE IF NOT EXISTS accounts (
  id                TEXT PRIMARY KEY,
  user_id           TEXT REFERENCES users(id),
  tenant_id         TEXT NOT NULL,
  account_number    TEXT NOT NULL UNIQUE,
  label             TEXT NOT NULL,
  account_type      TEXT NOT NULL CHECK (account_type IN ('ASSET_WALLET','ASSET_PROVIDER_CLEARING','LIABILITY_SETTLEMENT','REVENUE_FEE','EXPENSE_PROMO','SYSTEM_FUNDING')),
  currency          TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  posted_balance_cents BIGINT NOT NULL DEFAULT 0,
  held_balance_cents   BIGINT NOT NULL DEFAULT 0 CHECK (held_balance_cents >= 0),
  allow_negative    BOOLEAN NOT NULL DEFAULT FALSE,
  status            TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','FROZEN','CLOSED')),
  version           INTEGER NOT NULL DEFAULT 1,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_non_negative_wallet CHECK (allow_negative OR (posted_balance_cents - held_balance_cents) >= 0)
);
CREATE INDEX IF NOT EXISTS idx_accounts_user_currency ON accounts(user_id, currency);
CREATE INDEX IF NOT EXISTS idx_accounts_tenant ON accounts(tenant_id);

-- 4. Beneficiaries
CREATE TABLE IF NOT EXISTS beneficiaries (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id           TEXT NOT NULL,
  nickname            TEXT NOT NULL,
  recipient_name      TEXT NOT NULL,
  target_account_id   TEXT REFERENCES accounts(id),
  target_account_number TEXT NOT NULL,
  currency            TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  bank_code           TEXT NOT NULL DEFAULT 'FINCORE_INTERNAL',
  status              TEXT NOT NULL DEFAULT 'VERIFIED' CHECK (status IN ('PENDING','VERIFIED','REMOVED')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_beneficiaries_user ON beneficiaries(user_id, status);

-- 5. Transactions (envelope linking balanced double-entry ledger lines)
CREATE TABLE IF NOT EXISTS transactions (
  id                    TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL,
  initiated_by_user_id  TEXT REFERENCES users(id),
  tx_type               TEXT NOT NULL CHECK (tx_type IN ('DEPOSIT','TRANSFER','PAYMENT_INTENT','FEE','REFUND','REVERSAL','SETTLEMENT','PROMO_CREDIT')),
  status                TEXT NOT NULL CHECK (status IN ('PENDING','PROCESSING','SETTLED','FAILED','REVERSED','CANCELLED')),
  currency              TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  amount_cents          BIGINT NOT NULL CHECK (amount_cents > 0),
  fee_cents             BIGINT NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  description           TEXT NOT NULL,
  parent_transaction_id TEXT REFERENCES transactions(id),
  provider_event_id     TEXT,
  correlation_id        TEXT NOT NULL,
  idempotency_key       TEXT,
  metadata_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at            TIMESTAMPTZ,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_transactions_tenant_created ON transactions(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(status);
CREATE INDEX IF NOT EXISTS idx_transactions_parent ON transactions(parent_transaction_id);

-- 6. Immutable Double-Entry Ledger Entries
CREATE TABLE IF NOT EXISTS ledger_entries (
  id                TEXT PRIMARY KEY,
  transaction_id    TEXT NOT NULL REFERENCES transactions(id),
  account_id        TEXT NOT NULL REFERENCES accounts(id),
  direction         TEXT NOT NULL CHECK (direction IN ('DEBIT','CREDIT')),
  amount_cents      BIGINT NOT NULL CHECK (amount_cents > 0),
  currency          TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  balance_after_cents BIGINT NOT NULL,
  entry_memo        TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ledger_tx ON ledger_entries(transaction_id);
CREATE INDEX IF NOT EXISTS idx_ledger_account_created ON ledger_entries(account_id, created_at DESC);

-- Immutability triggers (Assessment 03)
CREATE OR REPLACE FUNCTION prevent_immutable_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only and immutable. Use compensating entries instead.', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_ledger_entries_no_update ON ledger_entries;
CREATE TRIGGER trg_ledger_entries_no_update BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION prevent_immutable_mutation();

-- 7. Holds (reserved funds before capture/release)
CREATE TABLE IF NOT EXISTS holds (
  id                TEXT PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES accounts(id),
  transaction_id    TEXT REFERENCES transactions(id),
  amount_cents      BIGINT NOT NULL CHECK (amount_cents > 0),
  currency          TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  reason            TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('ACTIVE','CAPTURED','RELEASED','EXPIRED')),
  expires_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. Payment Intents
CREATE TABLE IF NOT EXISTS payment_intents (
  id                    TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL,
  user_id               TEXT NOT NULL REFERENCES users(id),
  wallet_account_id     TEXT NOT NULL REFERENCES accounts(id),
  provider_intent_id    TEXT NOT NULL UNIQUE,
  amount_cents          BIGINT NOT NULL CHECK (amount_cents > 0),
  refunded_cents        BIGINT NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0 AND refunded_cents <= amount_cents),
  fee_cents             BIGINT NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  currency              TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  status                TEXT NOT NULL CHECK (status IN ('REQUIRES_CONFIRMATION','PROCESSING','SUCCEEDED','FAILED','CANCELLED','REFUNDED','PARTIALLY_REFUNDED')),
  merchant_name         TEXT NOT NULL,
  description           TEXT NOT NULL,
  transaction_id        TEXT REFERENCES transactions(id),
  idempotency_key       TEXT,
  failure_reason        TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 9. Settlements
CREATE TABLE IF NOT EXISTS settlements (
  id                    TEXT PRIMARY KEY,
  batch_ref             TEXT NOT NULL,
  provider_settlement_id TEXT NOT NULL UNIQUE,
  transaction_id        TEXT REFERENCES transactions(id),
  currency              TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  gross_cents           BIGINT NOT NULL CHECK (gross_cents > 0),
  fee_cents             BIGINT NOT NULL DEFAULT 0,
  net_cents             BIGINT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('PENDING','SETTLED','FAILED','MISMATCHED')),
  failure_reason        TEXT,
  settled_at            TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. Disputes
CREATE TABLE IF NOT EXISTS disputes (
  id                    TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL,
  user_id               TEXT NOT NULL REFERENCES users(id),
  transaction_id        TEXT NOT NULL REFERENCES transactions(id),
  amount_cents          BIGINT NOT NULL CHECK (amount_cents > 0),
  currency              TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  reason                TEXT NOT NULL CHECK (reason IN ('UNAUTHORIZED','DUPLICATE_CHARGE','AMOUNT_ERROR','SERVICE_NOT_RECEIVED','OTHER')),
  description           TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('OPEN','UNDER_REVIEW','EVIDENCE_REQUIRED','RESOLVED_FAVOR_CUSTOMER','RESOLVED_FAVOR_MERCHANT','CLOSED')),
  evidence_json         JSONB NOT NULL DEFAULT '[]'::jsonb,
  resolution_note       TEXT,
  resolved_by_user_id   TEXT REFERENCES users(id),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 11. Idempotency Keys
CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope_key             TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL,
  endpoint              TEXT NOT NULL,
  request_hash          TEXT NOT NULL,
  status_code           INTEGER NOT NULL,
  response_json         JSONB NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at            TIMESTAMPTZ NOT NULL
);

-- 12. Webhook Events (replay & duplicate defense)
CREATE TABLE IF NOT EXISTS webhook_events (
  id                    TEXT PRIMARY KEY,
  provider              TEXT NOT NULL,
  event_id              TEXT NOT NULL UNIQUE,
  event_type            TEXT NOT NULL,
  signature_valid       BOOLEAN NOT NULL,
  payload_json          JSONB NOT NULL,
  processing_status     TEXT NOT NULL CHECK (processing_status IN ('RECEIVED','PROCESSED','DUPLICATE_IGNORED','FAILED','REJECTED_SIGNATURE','REJECTED_REPLAY')),
  error_message         TEXT,
  correlation_id        TEXT NOT NULL,
  received_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at          TIMESTAMPTZ
);

-- 13. Reconciliation Records
CREATE TABLE IF NOT EXISTS reconciliation_records (
  id                    TEXT PRIMARY KEY,
  run_id                TEXT NOT NULL,
  provider_event_id     TEXT,
  transaction_id        TEXT REFERENCES transactions(id),
  currency              TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  internal_cents        BIGINT,
  provider_cents        BIGINT,
  discrepancy_cents     BIGINT NOT NULL DEFAULT 0,
  status                TEXT NOT NULL CHECK (status IN ('MATCHED','MISSING_INTERNAL','MISSING_PROVIDER','AMOUNT_MISMATCH','RESOLVED')),
  note                  TEXT,
  resolved_by_user_id   TEXT REFERENCES users(id),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at           TIMESTAMPTZ
);

-- 14. Risk Alerts (decision support, NOT proof of fraud)
CREATE TABLE IF NOT EXISTS risk_alerts (
  id                    TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL,
  user_id               TEXT REFERENCES users(id),
  transaction_id        TEXT REFERENCES transactions(id),
  risk_score            NUMERIC(5,2) NOT NULL CHECK (risk_score >= 0 AND risk_score <= 100),
  severity              TEXT NOT NULL CHECK (severity IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  signals_json          JSONB NOT NULL DEFAULT '[]'::jsonb,
  explanation           TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','ACKNOWLEDGED','CLEARED','ESCALATED')),
  reviewed_by_user_id   TEXT REFERENCES users(id),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 15. Immutable Audit Logs
CREATE TABLE IF NOT EXISTS audit_logs (
  id                    TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL,
  actor_user_id         TEXT,
  actor_role            TEXT,
  action                TEXT NOT NULL,
  resource_type         TEXT NOT NULL,
  resource_id           TEXT,
  outcome               TEXT NOT NULL CHECK (outcome IN ('SUCCESS','FAILURE','DENIED')),
  correlation_id        TEXT NOT NULL,
  details_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
DROP TRIGGER IF EXISTS trg_audit_logs_no_update ON audit_logs;
CREATE TRIGGER trg_audit_logs_no_update BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_immutable_mutation();

-- 16. Sandbox Notifications (Email / SMS test mode)
CREATE TABLE IF NOT EXISTS sandbox_notifications (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT REFERENCES users(id),
  channel               TEXT NOT NULL CHECK (channel IN ('EMAIL','SMS')),
  recipient             TEXT NOT NULL,
  subject               TEXT,
  body                  TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'SENT_SANDBOX',
  correlation_id        TEXT NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 17. Background Jobs & Dead-Letter Recovery
CREATE TABLE IF NOT EXISTS background_jobs (
  id                    TEXT PRIMARY KEY,
  job_type              TEXT NOT NULL,
  idempotency_key       TEXT UNIQUE,
  payload_json          JSONB NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED','DEAD_LETTER')),
  attempts              INTEGER NOT NULL DEFAULT 0,
  max_attempts          INTEGER NOT NULL DEFAULT 3,
  last_error            TEXT,
  scheduled_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at          TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 18. AI-Ready Knowledge Documents & pgvector Chunks (Assessment 03 AI Extension)
CREATE TABLE IF NOT EXISTS ai_knowledge_chunks (
  id                    TEXT PRIMARY KEY,
  doc_key               TEXT NOT NULL,
  title                 TEXT NOT NULL,
  category              TEXT NOT NULL,
  tenant_id             TEXT NOT NULL,
  access_scope          TEXT NOT NULL CHECK (access_scope IN ('all','ops_only','tenant_only')),
  chunk_index           INTEGER NOT NULL,
  content               TEXT NOT NULL,
  content_hash          TEXT NOT NULL,
  embedding_version     TEXT NOT NULL,
  embedding             VECTOR(64) NOT NULL,
  retention_days        INTEGER NOT NULL DEFAULT 365,
  revoked               BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(doc_key, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_ai_chunks_tenant_scope ON ai_knowledge_chunks(tenant_id, access_scope, revoked);

-- 19. AI Request Metadata, Feedback, Agent Checkpoints & Human Approvals
CREATE TABLE IF NOT EXISTS ai_requests (
  id                    TEXT PRIMARY KEY,
  correlation_id        TEXT NOT NULL,
  user_id               TEXT NOT NULL,
  tenant_id             TEXT NOT NULL,
  role                  TEXT NOT NULL,
  provider              TEXT NOT NULL,
  model                 TEXT NOT NULL,
  prompt_version        TEXT NOT NULL,
  intent                TEXT,
  status                TEXT NOT NULL CHECK (status IN ('COMPLETED','BLOCKED','DEGRADED','ERROR','PENDING_APPROVAL')),
  latency_ms            INTEGER NOT NULL,
  input_tokens          INTEGER NOT NULL DEFAULT 0,
  output_tokens         INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd    NUMERIC(10,6) NOT NULL DEFAULT 0,
  cited_sources_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  feedback_rating       INTEGER,
  feedback_note         TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_checkpoints (
  id                    TEXT PRIMARY KEY,
  workflow_id           TEXT NOT NULL,
  user_id               TEXT NOT NULL,
  tenant_id             TEXT NOT NULL,
  current_state         TEXT NOT NULL,
  state_json            JSONB NOT NULL,
  iteration_count       INTEGER NOT NULL DEFAULT 0,
  status                TEXT NOT NULL CHECK (status IN ('RUNNING','AWAITING_APPROVAL','COMPLETED','FAILED','ESCALATED')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_approvals (
  id                    TEXT PRIMARY KEY,
  workflow_id           TEXT,
  requested_by_user_id  TEXT NOT NULL REFERENCES users(id),
  tenant_id             TEXT NOT NULL,
  tool_name             TEXT NOT NULL,
  proposed_args_json    JSONB NOT NULL,
  summary               TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('PENDING_APPROVAL','APPROVED','REJECTED','EXECUTED','EXPIRED')),
  idempotency_key       TEXT UNIQUE,
  decided_by_user_id    TEXT REFERENCES users(id),
  decision_note         TEXT,
  execution_result_json JSONB,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at            TIMESTAMPTZ
);
