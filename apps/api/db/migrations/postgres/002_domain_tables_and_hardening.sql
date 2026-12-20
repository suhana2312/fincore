-- =============================================================================
-- FinCore Project 02 — PostgreSQL Migration 002
-- Adds explicit domain tables: customer_profiles, transfers, refunds, incidents,
-- and strengthens constraints/indexes for daily limits and recovery workflows.
-- Forward-only migration: NEVER modify posted ledger_entries or audit_logs.
-- =============================================================================

-- 1. Customer Profiles (limits, KYC metadata, preferences — separate from auth credentials)
CREATE TABLE IF NOT EXISTS customer_profiles (
  user_id                    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id                  TEXT NOT NULL,
  preferred_currency         TEXT NOT NULL DEFAULT 'USD' CHECK (preferred_currency IN ('USD','EUR','GBP','INR')),
  country_code               TEXT NOT NULL DEFAULT 'US',
  daily_transfer_limit_cents BIGINT NOT NULL DEFAULT 500000 CHECK (daily_transfer_limit_cents > 0),
  single_transfer_limit_cents BIGINT NOT NULL DEFAULT 250000 CHECK (single_transfer_limit_cents > 0),
  email_alerts_enabled       BOOLEAN NOT NULL DEFAULT TRUE,
  sms_alerts_enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  kyc_tier                   TEXT NOT NULL DEFAULT 'TIER_1_SIMULATED' CHECK (kyc_tier IN ('TIER_0_UNVERIFIED','TIER_1_SIMULATED','TIER_2_SIMULATED')),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_customer_profiles_tenant ON customer_profiles(tenant_id);

-- 2. Explicit Transfers table linked 1:1 to double-entry transaction envelope
CREATE TABLE IF NOT EXISTS transfers (
  id                    TEXT PRIMARY KEY,
  transaction_id        TEXT NOT NULL UNIQUE REFERENCES transactions(id),
  tenant_id             TEXT NOT NULL,
  initiated_by_user_id  TEXT NOT NULL REFERENCES users(id),
  from_account_id       TEXT NOT NULL REFERENCES accounts(id),
  to_account_id         TEXT NOT NULL REFERENCES accounts(id),
  amount_cents          BIGINT NOT NULL CHECK (amount_cents > 0),
  fee_cents             BIGINT NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  currency              TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  status                TEXT NOT NULL CHECK (status IN ('PENDING','PROCESSING','SETTLED','FAILED','REVERSED','CANCELLED')),
  memo                  TEXT NOT NULL,
  idempotency_key       TEXT,
  correlation_id        TEXT NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_transfer_distinct_accounts CHECK (from_account_id <> to_account_id)
);
CREATE INDEX IF NOT EXISTS idx_transfers_tenant_created ON transfers(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transfers_from_account ON transfers(from_account_id, created_at DESC);

-- 3. Explicit Refunds & Reversals table
CREATE TABLE IF NOT EXISTS refunds (
  id                      TEXT PRIMARY KEY,
  kind                    TEXT NOT NULL CHECK (kind IN ('REFUND','REVERSAL')),
  tenant_id               TEXT NOT NULL,
  payment_intent_id       TEXT REFERENCES payment_intents(id),
  original_transaction_id TEXT NOT NULL REFERENCES transactions(id),
  refund_transaction_id   TEXT NOT NULL UNIQUE REFERENCES transactions(id),
  amount_cents            BIGINT NOT NULL CHECK (amount_cents > 0),
  currency                TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  reason                  TEXT NOT NULL,
  status                  TEXT NOT NULL DEFAULT 'SETTLED' CHECK (status IN ('PENDING','SETTLED','FAILED')),
  approved_by_user_id     TEXT NOT NULL REFERENCES users(id),
  correlation_id          TEXT NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_refunds_original_tx ON refunds(original_transaction_id);

-- 4. Incident Simulation & Response Log (Assessment 15)
CREATE TABLE IF NOT EXISTS incidents (
  id                  TEXT PRIMARY KEY,
  scenario            TEXT NOT NULL CHECK (scenario IN ('DUPLICATE_WEBHOOK','FAILED_SETTLEMENT','SUSPICIOUS_TRANSFER','AI_OUTAGE','DB_RETRY_SIMULATION')),
  severity            TEXT NOT NULL CHECK (severity IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  status              TEXT NOT NULL CHECK (status IN ('DETECTED','CONTAINED','AWAITING_RECOVERY_APPROVAL','RESOLVED')),
  summary             TEXT NOT NULL,
  detection_signal    TEXT NOT NULL,
  root_cause          TEXT NOT NULL,
  evidence_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  remediation_note    TEXT,
  triggered_by_user_id TEXT REFERENCES users(id),
  resolved_by_user_id TEXT REFERENCES users(id),
  correlation_id      TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_incidents_status_created ON incidents(status, created_at DESC);

-- 5. Ledger Accounts metadata view alias for double-entry clarity
CREATE OR REPLACE VIEW ledger_accounts AS
SELECT id, tenant_id, account_number, label, account_type, currency,
       posted_balance_cents, held_balance_cents,
       (posted_balance_cents - held_balance_cents) AS available_balance_cents,
       status, version, updated_at
FROM accounts;
