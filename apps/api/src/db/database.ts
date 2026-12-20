import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config, isPostgresUrl } from '../config';
import { log } from '../lib/observability';

export type DbDialect = 'sqlite' | 'postgres';

export interface DbClient {
  dialect: DbDialect;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  execute(sql: string, params?: unknown[]): Promise<{ changes: number }>;
}

const SQLITE_SCHEMA = `
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS users (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  email             TEXT NOT NULL UNIQUE,
  full_name         TEXT NOT NULL,
  phone             TEXT,
  password_hash     TEXT NOT NULL,
  role              TEXT NOT NULL CHECK (role IN ('customer','support_agent','operations_analyst','finance_admin','platform_admin')),
  kyc_status        TEXT NOT NULL DEFAULT 'SIMULATED_VERIFIED' CHECK (kyc_status IN ('PENDING','SIMULATED_VERIFIED','MANUAL_REVIEW','RESTRICTED')),
  mfa_enabled       INTEGER NOT NULL DEFAULT 1,
  mfa_secret_hash   TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','CLOSED')),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_tenant_role ON users(tenant_id, role);

CREATE TABLE IF NOT EXISTS sessions (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  mfa_verified_at   TEXT,
  stepup_expires_at TEXT,
  user_agent        TEXT,
  ip_address        TEXT,
  revoked_at        TEXT,
  expires_at        TEXT NOT NULL,
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

CREATE TABLE IF NOT EXISTS accounts (
  id                TEXT PRIMARY KEY,
  user_id           TEXT REFERENCES users(id),
  tenant_id         TEXT NOT NULL,
  account_number    TEXT NOT NULL UNIQUE,
  label             TEXT NOT NULL,
  account_type      TEXT NOT NULL CHECK (account_type IN ('ASSET_WALLET','ASSET_PROVIDER_CLEARING','LIABILITY_SETTLEMENT','REVENUE_FEE','EXPENSE_PROMO','SYSTEM_FUNDING')),
  currency          TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  posted_balance_cents INTEGER NOT NULL DEFAULT 0,
  held_balance_cents   INTEGER NOT NULL DEFAULT 0 CHECK (held_balance_cents >= 0),
  allow_negative    INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','FROZEN','CLOSED')),
  version           INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  CHECK (allow_negative = 1 OR (posted_balance_cents - held_balance_cents) >= 0)
);
CREATE INDEX IF NOT EXISTS idx_accounts_user_currency ON accounts(user_id, currency);
CREATE INDEX IF NOT EXISTS idx_accounts_tenant ON accounts(tenant_id);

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
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_beneficiaries_user ON beneficiaries(user_id, status);

CREATE TABLE IF NOT EXISTS transactions (
  id                    TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL,
  initiated_by_user_id  TEXT REFERENCES users(id),
  tx_type               TEXT NOT NULL CHECK (tx_type IN ('DEPOSIT','TRANSFER','PAYMENT_INTENT','FEE','REFUND','REVERSAL','SETTLEMENT','PROMO_CREDIT')),
  status                TEXT NOT NULL CHECK (status IN ('PENDING','PROCESSING','SETTLED','FAILED','REVERSED','CANCELLED')),
  currency              TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  amount_cents          INTEGER NOT NULL CHECK (amount_cents > 0),
  fee_cents             INTEGER NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  description           TEXT NOT NULL,
  parent_transaction_id TEXT REFERENCES transactions(id),
  provider_event_id     TEXT,
  correlation_id        TEXT NOT NULL,
  idempotency_key       TEXT,
  metadata_json         TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL,
  settled_at            TEXT,
  updated_at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transactions_tenant_created ON transactions(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(status);
CREATE INDEX IF NOT EXISTS idx_transactions_parent ON transactions(parent_transaction_id);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id                TEXT PRIMARY KEY,
  transaction_id    TEXT NOT NULL REFERENCES transactions(id),
  account_id        TEXT NOT NULL REFERENCES accounts(id),
  direction         TEXT NOT NULL CHECK (direction IN ('DEBIT','CREDIT')),
  amount_cents      INTEGER NOT NULL CHECK (amount_cents > 0),
  currency          TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  balance_after_cents INTEGER NOT NULL,
  entry_memo        TEXT NOT NULL,
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_tx ON ledger_entries(transaction_id);
CREATE INDEX IF NOT EXISTS idx_ledger_account_created ON ledger_entries(account_id, created_at DESC);

CREATE TRIGGER IF NOT EXISTS trg_ledger_entries_no_update
BEFORE UPDATE ON ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'ledger_entries is immutable; use compensating reversal entries');
END;

CREATE TRIGGER IF NOT EXISTS trg_ledger_entries_no_delete
BEFORE DELETE ON ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'ledger_entries is immutable; deletions are prohibited');
END;

CREATE TABLE IF NOT EXISTS holds (
  id                TEXT PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES accounts(id),
  transaction_id    TEXT REFERENCES transactions(id),
  amount_cents      INTEGER NOT NULL CHECK (amount_cents > 0),
  currency          TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  reason            TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('ACTIVE','CAPTURED','RELEASED','EXPIRED')),
  expires_at        TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_intents (
  id                    TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL,
  user_id               TEXT NOT NULL REFERENCES users(id),
  wallet_account_id     TEXT NOT NULL REFERENCES accounts(id),
  provider_intent_id    TEXT NOT NULL UNIQUE,
  amount_cents          INTEGER NOT NULL CHECK (amount_cents > 0),
  refunded_cents        INTEGER NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0 AND refunded_cents <= amount_cents),
  fee_cents             INTEGER NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  currency              TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  status                TEXT NOT NULL CHECK (status IN ('REQUIRES_CONFIRMATION','PROCESSING','SUCCEEDED','FAILED','CANCELLED','REFUNDED','PARTIALLY_REFUNDED')),
  merchant_name         TEXT NOT NULL,
  description           TEXT NOT NULL,
  transaction_id        TEXT REFERENCES transactions(id),
  idempotency_key       TEXT,
  failure_reason        TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settlements (
  id                    TEXT PRIMARY KEY,
  batch_ref             TEXT NOT NULL,
  provider_settlement_id TEXT NOT NULL UNIQUE,
  transaction_id        TEXT REFERENCES transactions(id),
  currency              TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  gross_cents           INTEGER NOT NULL CHECK (gross_cents > 0),
  fee_cents             INTEGER NOT NULL DEFAULT 0,
  net_cents             INTEGER NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('PENDING','SETTLED','FAILED','MISMATCHED')),
  failure_reason        TEXT,
  settled_at            TEXT,
  created_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS disputes (
  id                    TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL,
  user_id               TEXT NOT NULL REFERENCES users(id),
  transaction_id        TEXT NOT NULL REFERENCES transactions(id),
  amount_cents          INTEGER NOT NULL CHECK (amount_cents > 0),
  currency              TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  reason                TEXT NOT NULL CHECK (reason IN ('UNAUTHORIZED','DUPLICATE_CHARGE','AMOUNT_ERROR','SERVICE_NOT_RECEIVED','OTHER')),
  description           TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('OPEN','UNDER_REVIEW','EVIDENCE_REQUIRED','RESOLVED_FAVOR_CUSTOMER','RESOLVED_FAVOR_MERCHANT','CLOSED')),
  evidence_json         TEXT NOT NULL DEFAULT '[]',
  resolution_note       TEXT,
  resolved_by_user_id   TEXT REFERENCES users(id),
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope_key             TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL,
  endpoint              TEXT NOT NULL,
  request_hash          TEXT NOT NULL,
  status_code           INTEGER NOT NULL,
  response_json         TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  expires_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_events (
  id                    TEXT PRIMARY KEY,
  provider              TEXT NOT NULL,
  event_id              TEXT NOT NULL UNIQUE,
  event_type            TEXT NOT NULL,
  signature_valid       INTEGER NOT NULL,
  payload_json          TEXT NOT NULL,
  processing_status     TEXT NOT NULL CHECK (processing_status IN ('RECEIVED','PROCESSED','DUPLICATE_IGNORED','FAILED','REJECTED_SIGNATURE','REJECTED_REPLAY')),
  error_message         TEXT,
  correlation_id        TEXT NOT NULL,
  received_at           TEXT NOT NULL,
  processed_at          TEXT
);

CREATE TABLE IF NOT EXISTS reconciliation_records (
  id                    TEXT PRIMARY KEY,
  run_id                TEXT NOT NULL,
  provider_event_id     TEXT,
  transaction_id        TEXT REFERENCES transactions(id),
  currency              TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  internal_cents        INTEGER,
  provider_cents        INTEGER,
  discrepancy_cents     INTEGER NOT NULL DEFAULT 0,
  status                TEXT NOT NULL CHECK (status IN ('MATCHED','MISSING_INTERNAL','MISSING_PROVIDER','AMOUNT_MISMATCH','RESOLVED')),
  note                  TEXT,
  resolved_by_user_id   TEXT REFERENCES users(id),
  created_at            TEXT NOT NULL,
  resolved_at           TEXT
);

CREATE TABLE IF NOT EXISTS risk_alerts (
  id                    TEXT PRIMARY KEY,
  tenant_id             TEXT NOT NULL,
  user_id               TEXT REFERENCES users(id),
  transaction_id        TEXT REFERENCES transactions(id),
  risk_score            REAL NOT NULL CHECK (risk_score >= 0 AND risk_score <= 100),
  severity              TEXT NOT NULL CHECK (severity IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  signals_json          TEXT NOT NULL DEFAULT '[]',
  explanation           TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','ACKNOWLEDGED','CLEARED','ESCALATED')),
  reviewed_by_user_id   TEXT REFERENCES users(id),
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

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
  details_json          TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);

CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_update
BEFORE UPDATE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'audit_logs is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_delete
BEFORE DELETE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'audit_logs is immutable');
END;

CREATE TABLE IF NOT EXISTS sandbox_notifications (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT REFERENCES users(id),
  channel               TEXT NOT NULL CHECK (channel IN ('EMAIL','SMS')),
  recipient             TEXT NOT NULL,
  subject               TEXT,
  body                  TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'SENT_SANDBOX',
  correlation_id        TEXT NOT NULL,
  created_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS background_jobs (
  id                    TEXT PRIMARY KEY,
  job_type              TEXT NOT NULL,
  idempotency_key       TEXT UNIQUE,
  payload_json          TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED','DEAD_LETTER')),
  attempts              INTEGER NOT NULL DEFAULT 0,
  max_attempts          INTEGER NOT NULL DEFAULT 3,
  last_error            TEXT,
  scheduled_at          TEXT NOT NULL,
  completed_at          TEXT,
  created_at            TEXT NOT NULL
);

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
  embedding_json        TEXT NOT NULL,
  retention_days        INTEGER NOT NULL DEFAULT 365,
  revoked               INTEGER NOT NULL DEFAULT 0,
  updated_at            TEXT NOT NULL,
  UNIQUE(doc_key, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_ai_chunks_tenant_scope ON ai_knowledge_chunks(tenant_id, access_scope, revoked);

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
  estimated_cost_usd    REAL NOT NULL DEFAULT 0,
  cited_sources_json    TEXT NOT NULL DEFAULT '[]',
  feedback_rating       INTEGER,
  feedback_note         TEXT,
  created_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_checkpoints (
  id                    TEXT PRIMARY KEY,
  workflow_id           TEXT NOT NULL,
  user_id               TEXT NOT NULL,
  tenant_id             TEXT NOT NULL,
  current_state         TEXT NOT NULL,
  state_json            TEXT NOT NULL,
  iteration_count       INTEGER NOT NULL DEFAULT 0,
  status                TEXT NOT NULL CHECK (status IN ('RUNNING','AWAITING_APPROVAL','COMPLETED','FAILED','ESCALATED')),
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_approvals (
  id                    TEXT PRIMARY KEY,
  workflow_id           TEXT,
  requested_by_user_id  TEXT NOT NULL REFERENCES users(id),
  tenant_id             TEXT NOT NULL,
  tool_name             TEXT NOT NULL,
  proposed_args_json    TEXT NOT NULL,
  summary               TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('PENDING_APPROVAL','APPROVED','REJECTED','EXECUTED','EXPIRED')),
  idempotency_key       TEXT UNIQUE,
  decided_by_user_id    TEXT REFERENCES users(id),
  decision_note         TEXT,
  execution_result_json TEXT,
  created_at            TEXT NOT NULL,
  decided_at            TEXT
);

-- Migration 002: Explicit domain tables for customer_profiles, transfers, refunds, incidents & ledger_accounts view
CREATE TABLE IF NOT EXISTS customer_profiles (
  user_id                    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id                  TEXT NOT NULL,
  preferred_currency         TEXT NOT NULL DEFAULT 'USD' CHECK (preferred_currency IN ('USD','EUR','GBP','INR')),
  country_code               TEXT NOT NULL DEFAULT 'US',
  daily_transfer_limit_cents INTEGER NOT NULL DEFAULT 500000 CHECK (daily_transfer_limit_cents > 0),
  single_transfer_limit_cents INTEGER NOT NULL DEFAULT 250000 CHECK (single_transfer_limit_cents > 0),
  email_alerts_enabled       INTEGER NOT NULL DEFAULT 1,
  sms_alerts_enabled         INTEGER NOT NULL DEFAULT 1,
  kyc_tier                   TEXT NOT NULL DEFAULT 'TIER_1_SIMULATED' CHECK (kyc_tier IN ('TIER_0_UNVERIFIED','TIER_1_SIMULATED','TIER_2_SIMULATED')),
  updated_at                 TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_customer_profiles_tenant ON customer_profiles(tenant_id);

CREATE TABLE IF NOT EXISTS transfers (
  id                    TEXT PRIMARY KEY,
  transaction_id        TEXT NOT NULL UNIQUE REFERENCES transactions(id),
  tenant_id             TEXT NOT NULL,
  initiated_by_user_id  TEXT NOT NULL REFERENCES users(id),
  from_account_id       TEXT NOT NULL REFERENCES accounts(id),
  to_account_id         TEXT NOT NULL REFERENCES accounts(id),
  amount_cents          INTEGER NOT NULL CHECK (amount_cents > 0),
  fee_cents             INTEGER NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  currency              TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  status                TEXT NOT NULL CHECK (status IN ('PENDING','PROCESSING','SETTLED','FAILED','REVERSED','CANCELLED')),
  memo                  TEXT NOT NULL,
  idempotency_key       TEXT,
  correlation_id        TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  CHECK (from_account_id <> to_account_id)
);
CREATE INDEX IF NOT EXISTS idx_transfers_tenant_created ON transfers(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transfers_from_account ON transfers(from_account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS refunds (
  id                      TEXT PRIMARY KEY,
  kind                    TEXT NOT NULL CHECK (kind IN ('REFUND','REVERSAL')),
  tenant_id               TEXT NOT NULL,
  payment_intent_id       TEXT REFERENCES payment_intents(id),
  original_transaction_id TEXT NOT NULL REFERENCES transactions(id),
  refund_transaction_id   TEXT NOT NULL UNIQUE REFERENCES transactions(id),
  amount_cents            INTEGER NOT NULL CHECK (amount_cents > 0),
  currency                TEXT NOT NULL CHECK (currency IN ('USD','EUR','GBP','INR')),
  reason                  TEXT NOT NULL,
  status                  TEXT NOT NULL DEFAULT 'SETTLED' CHECK (status IN ('PENDING','SETTLED','FAILED')),
  approved_by_user_id     TEXT NOT NULL REFERENCES users(id),
  correlation_id          TEXT NOT NULL,
  created_at              TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refunds_original_tx ON refunds(original_transaction_id);

CREATE TABLE IF NOT EXISTS incidents (
  id                  TEXT PRIMARY KEY,
  scenario            TEXT NOT NULL CHECK (scenario IN ('DUPLICATE_WEBHOOK','FAILED_SETTLEMENT','SUSPICIOUS_TRANSFER','AI_OUTAGE','DB_RETRY_SIMULATION')),
  severity            TEXT NOT NULL CHECK (severity IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  status              TEXT NOT NULL CHECK (status IN ('DETECTED','CONTAINED','AWAITING_RECOVERY_APPROVAL','RESOLVED')),
  summary             TEXT NOT NULL,
  detection_signal    TEXT NOT NULL,
  root_cause          TEXT NOT NULL,
  evidence_json       TEXT NOT NULL DEFAULT '{}',
  remediation_note    TEXT,
  triggered_by_user_id TEXT REFERENCES users(id),
  resolved_by_user_id TEXT REFERENCES users(id),
  correlation_id      TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  resolved_at         TEXT
);
CREATE INDEX IF NOT EXISTS idx_incidents_status_created ON incidents(status, created_at DESC);

CREATE VIEW IF NOT EXISTS ledger_accounts AS
SELECT id, tenant_id, account_number, label, account_type, currency,
       posted_balance_cents, held_balance_cents,
       (posted_balance_cents - held_balance_cents) AS available_balance_cents,
       status, version, updated_at
FROM accounts;
`;

class FinCoreDatabase {
  public readonly dialect: DbDialect;
  private sqlite: DatabaseSync | null = null;
  private pgPool: import('pg').Pool | null = null;
  private sqlitePath: string | null = null;
  private initialized = false;
  private txChain: Promise<void> = Promise.resolve();

  constructor(databaseUrl?: string) {
    const url = databaseUrl || process.env.DATABASE_URL || config.databaseUrl;
    if (isPostgresUrl(url)) {
      this.dialect = 'postgres';
    } else {
      this.dialect = 'sqlite';
      const cleaned = url.replace(/^sqlite:/, '');
      this.sqlitePath = cleaned === ':memory:' ? ':memory:' : path.resolve(cleaned);
    }
  }

  public getSqlitePath(): string | null {
    return this.sqlitePath;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    if (this.dialect === 'postgres') {
      const { Pool } = await import('pg');
      this.pgPool = new Pool({
        connectionString: config.databaseUrl,
        ssl: config.pgSsl ? { rejectUnauthorized: true } : false,
        max: 20,
        idleTimeoutMillis: 30000,
      });
      await this.pgPool.query('SELECT 1');
      this.initialized = true;
      log('info', 'Connected to PostgreSQL database', { dialect: 'postgres' });
      return;
    }

    if (this.sqlitePath && this.sqlitePath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.sqlitePath), { recursive: true });
    }
    this.sqlite = new DatabaseSync(this.sqlitePath || ':memory:');
    this.sqlite.exec(SQLITE_SCHEMA);
    this.initialized = true;
    log('info', 'Initialized embedded ACID SQLite database', {
      dialect: 'sqlite',
      path: this.sqlitePath,
    });
  }

  async migrate(): Promise<void> {
    await this.init();
    if (this.dialect === 'postgres' && this.pgPool) {
      const migDir = path.resolve(__dirname, '../../db/migrations/postgres');
      const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
      for (const file of files) {
        const sql = fs.readFileSync(path.join(migDir, file), 'utf-8');
        await this.pgPool.query(sql);
        log('info', 'PostgreSQL migration applied', { file });
      }
    } else if (this.sqlite) {
      this.sqlite.exec(SQLITE_SCHEMA);
      log('info', 'SQLite schema migration applied');
    }
  }

  private normalizeSql(sql: string): string {
    if (this.dialect === 'sqlite') {
      // Convert $1, $2 ... placeholders to ?
      return sql.replace(/\$\d+/g, '?');
    }
    return sql;
  }

  private bindSqliteParams(params: unknown[]): Array<string | number | null | Uint8Array> {
    return params.map((p) => {
      if (p === undefined || p === null) return null;
      if (typeof p === 'boolean') return p ? 1 : 0;
      if (typeof p === 'number' || typeof p === 'string') return p;
      if (p instanceof Uint8Array) return p;
      return JSON.stringify(p);
    });
  }

  public get client(): DbClient {
    return {
      dialect: this.dialect,
      query: (sql, params = []) => this.query(sql, params),
      queryOne: (sql, params = []) => this.queryOne(sql, params),
      execute: (sql, params = []) => this.execute(sql, params),
    };
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    await this.init();
    if (this.dialect === 'postgres' && this.pgPool) {
      const res = await this.pgPool.query(sql, params);
      return res.rows as T[];
    }
    const stmt = this.sqlite!.prepare(this.normalizeSql(sql));
    return stmt.all(...this.bindSqliteParams(params)) as T[];
  }

  async queryOne<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T | null> {
    const rows = await this.query<T>(sql, params);
    return rows.length > 0 ? rows[0] : null;
  }

  async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    await this.init();
    if (this.dialect === 'postgres' && this.pgPool) {
      const res = await this.pgPool.query(sql, params);
      return { changes: res.rowCount ?? 0 };
    }
    const stmt = this.sqlite!.prepare(this.normalizeSql(sql));
    const res = stmt.run(...this.bindSqliteParams(params));
    return { changes: Number(res.changes ?? 0) };
  }

  /**
   * Serialized ACID transaction runner:
   * - PostgreSQL: acquires dedicated pooled client, runs BEGIN / COMMIT / ROLLBACK
   * - SQLite: serializes concurrent Node async calls via mutex chain + BEGIN IMMEDIATE
   *   so concurrent transfer requests cannot race or interleave inside a single transaction.
   */
  async withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    await this.init();
    if (this.dialect === 'postgres' && this.pgPool) {
      const pgClient = await this.pgPool.connect();
      try {
        await pgClient.query('BEGIN');
        const txClient: DbClient = {
          dialect: 'postgres',
          async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
            const res = await pgClient.query(sql, params);
            return res.rows as R[];
          },
          async queryOne<R = Record<string, unknown>>(
            sql: string,
            params: unknown[] = []
          ): Promise<R | null> {
            const res = await pgClient.query(sql, params);
            return res.rows.length > 0 ? (res.rows[0] as R) : null;
          },
          async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
            const res = await pgClient.query(sql, params);
            return { changes: res.rowCount ?? 0 };
          },
        };
        const result = await fn(txClient);
        await pgClient.query('COMMIT');
        return result;
      } catch (err) {
        await pgClient.query('ROLLBACK');
        throw err;
      } finally {
        pgClient.release();
      }
    }

    // Serialize SQLite transactions cleanly so Promise.all concurrent transfer tests run atomically
    let release!: () => void;
    const prev = this.txChain;
    this.txChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;

    const sqlite = this.sqlite!;
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      const txClient: DbClient = {
        dialect: 'sqlite',
        query: async <R = Record<string, unknown>>(sql: string, params: unknown[] = []) => {
          const stmt = sqlite.prepare(this.normalizeSql(sql));
          return stmt.all(...this.bindSqliteParams(params)) as R[];
        },
        queryOne: async <R = Record<string, unknown>>(sql: string, params: unknown[] = []) => {
          const stmt = sqlite.prepare(this.normalizeSql(sql));
          const rows = stmt.all(...this.bindSqliteParams(params)) as R[];
          return rows.length > 0 ? rows[0] : null;
        },
        execute: async (sql: string, params: unknown[] = []) => {
          const stmt = sqlite.prepare(this.normalizeSql(sql));
          const res = stmt.run(...this.bindSqliteParams(params));
          return { changes: Number(res.changes ?? 0) };
        },
      };
      const result = await fn(txClient);
      sqlite.exec('COMMIT');
      return result;
    } catch (err) {
      sqlite.exec('ROLLBACK');
      throw err;
    } finally {
      release();
    }
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.query('SELECT 1 AS ok');
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    if (this.pgPool) {
      await this.pgPool.end();
      this.pgPool = null;
    }
    if (this.sqlite) {
      this.sqlite.close();
      this.sqlite = null;
    }
    this.initialized = false;
  }
}

export const db = new FinCoreDatabase();
export { FinCoreDatabase };
