import fs from 'node:fs';
import path from 'node:path';
import { db, type DbClient } from '../db/database';
import { computeDeterministicEmbedding, hashPassword, newId, sha256Hex } from '../lib/crypto';
import { log } from '../lib/observability';
import { config } from '../config';

// Fixed synthetic demo password documented in README.md — NEVER use real credentials
export const DEMO_USERS = [
  {
    id: 'usr_alice',
    tenantId: 'tenant_alice',
    email: 'alice@fincore.sim',
    fullName: 'Alice Mercer',
    phone: '+1-555-0101',
    password: 'FinCore!User2026',
    role: 'customer' as const,
  },
  {
    id: 'usr_bob',
    tenantId: 'tenant_bob',
    email: 'bob@fincore.sim',
    fullName: 'Bob Patel',
    phone: '+1-555-0102',
    password: 'FinCore!User2026',
    role: 'customer' as const,
  },
  {
    id: 'usr_support',
    tenantId: 'tenant_ops',
    email: 'support@fincore.sim',
    fullName: 'Sara Lin',
    phone: '+1-555-0110',
    password: 'FinCore!Ops2026',
    role: 'support_agent' as const,
  },
  {
    id: 'usr_analyst',
    tenantId: 'tenant_ops',
    email: 'analyst@fincore.sim',
    fullName: 'Marcus Chen',
    phone: '+1-555-0111',
    password: 'FinCore!Ops2026',
    role: 'operations_analyst' as const,
  },
  {
    id: 'usr_finance',
    tenantId: 'tenant_ops',
    email: 'finance@fincore.sim',
    fullName: 'Priya Nair',
    phone: '+1-555-0112',
    password: 'FinCore!Admin2026',
    role: 'finance_admin' as const,
  },
  {
    id: 'usr_admin',
    tenantId: 'tenant_ops',
    email: 'admin@fincore.sim',
    fullName: 'Jordan Vance',
    phone: '+1-555-0199',
    password: 'FinCore!Admin2026',
    role: 'platform_admin' as const,
  },
];

// Simulated OTP code used only in local/sandbox MFA simulation
export const DEMO_MFA_CODE = '123456';

interface CorpusDoc {
  docKey: string;
  title: string;
  category: string;
  tenantId: string;
  accessScope: 'all' | 'ops_only' | 'tenant_only';
  retentionDays: number;
  revoked?: boolean;
  content: string;
}

export async function postSeedDoubleEntry(
  tx: DbClient,
  opts: {
    txId: string;
    tenantId: string;
    initiatedByUserId: string | null;
    txType: string;
    status: string;
    currency: string;
    amountCents: number;
    feeCents?: number;
    description: string;
    debitAccountId: string;
    creditAccountId: string;
    createdAt: string;
    providerEventId?: string | null;
    correlationId?: string;
  }
) {
  const existing = await tx.queryOne('SELECT id FROM transactions WHERE id = $1', [opts.txId]);
  if (existing) return;

  await tx.execute(
    `INSERT INTO transactions
      (id, tenant_id, initiated_by_user_id, tx_type, status, currency, amount_cents, fee_cents,
       description, provider_event_id, correlation_id, metadata_json, created_at, settled_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [
      opts.txId,
      opts.tenantId,
      opts.initiatedByUserId,
      opts.txType,
      opts.status,
      opts.currency,
      opts.amountCents,
      opts.feeCents ?? 0,
      opts.description,
      opts.providerEventId ?? null,
      opts.correlationId ?? `corr_${opts.txId}`,
      JSON.stringify({ seeded: true }),
      opts.createdAt,
      opts.status === 'SETTLED' ? opts.createdAt : null,
      opts.createdAt,
    ]
  );

  // Debit account decreases asset / increases debit balance depending on perspective;
  // In wallet ledger convention:
  //   posting debit subtracts from source wallet posted_balance_cents,
  //   posting credit adds to destination wallet posted_balance_cents.
  // For every tx, SUM(DEBIT amount_cents) === SUM(CREDIT amount_cents).
  const debitAcc = await tx.queryOne<{ posted_balance_cents: number }>(
    'SELECT posted_balance_cents FROM accounts WHERE id = $1',
    [opts.debitAccountId]
  );
  const creditAcc = await tx.queryOne<{ posted_balance_cents: number }>(
    'SELECT posted_balance_cents FROM accounts WHERE id = $1',
    [opts.creditAccountId]
  );
  if (!debitAcc || !creditAcc) throw new Error('Seed account missing');

  const newDebitBal = Number(debitAcc.posted_balance_cents) - opts.amountCents;
  const newCreditBal = Number(creditAcc.posted_balance_cents) + opts.amountCents;

  await tx.execute(
    'UPDATE accounts SET posted_balance_cents = $1, version = version + 1, updated_at = $2 WHERE id = $3',
    [newDebitBal, opts.createdAt, opts.debitAccountId]
  );
  await tx.execute(
    'UPDATE accounts SET posted_balance_cents = $1, version = version + 1, updated_at = $2 WHERE id = $3',
    [newCreditBal, opts.createdAt, opts.creditAccountId]
  );

  await tx.execute(
    `INSERT INTO ledger_entries
      (id, transaction_id, account_id, direction, amount_cents, currency, balance_after_cents, entry_memo, created_at)
     VALUES ($1,$2,$3,'DEBIT',$4,$5,$6,$7,$8)`,
    [
      `le_${opts.txId}_d`,
      opts.txId,
      opts.debitAccountId,
      opts.amountCents,
      opts.currency,
      newDebitBal,
      opts.description,
      opts.createdAt,
    ]
  );
  await tx.execute(
    `INSERT INTO ledger_entries
      (id, transaction_id, account_id, direction, amount_cents, currency, balance_after_cents, entry_memo, created_at)
     VALUES ($1,$2,$3,'CREDIT',$4,$5,$6,$7,$8)`,
    [
      `le_${opts.txId}_c`,
      opts.txId,
      opts.creditAccountId,
      opts.amountCents,
      opts.currency,
      newCreditBal,
      opts.description,
      opts.createdAt,
    ]
  );
}

export async function seedDatabase(): Promise<void> {
  await db.migrate();
  const now = new Date().toISOString();

  await db.withTransaction(async (tx) => {
    // 1. Seed users & customer_profiles
    for (const u of DEMO_USERS) {
      const existing = await tx.queryOne('SELECT id FROM users WHERE id = $1', [u.id]);
      if (!existing) {
        await tx.execute(
          `INSERT INTO users (id, tenant_id, email, full_name, phone, password_hash, role, kyc_status, mfa_enabled, mfa_secret_hash, status, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'SIMULATED_VERIFIED',1,$8,'ACTIVE',$9,$10)`,
          [
            u.id,
            u.tenantId,
            u.email,
            u.fullName,
            u.phone,
            hashPassword(u.password),
            u.role,
            sha256Hex(DEMO_MFA_CODE),
            now,
            now,
          ]
        );
      }
      const profExists = await tx.queryOne('SELECT user_id FROM customer_profiles WHERE user_id = $1', [u.id]);
      if (!profExists) {
        await tx.execute(
          `INSERT INTO customer_profiles
            (user_id, tenant_id, preferred_currency, country_code, daily_transfer_limit_cents, single_transfer_limit_cents, email_alerts_enabled, sms_alerts_enabled, kyc_tier, updated_at)
           VALUES ($1,$2,'USD','US',$3,$4,1,1,'TIER_1_SIMULATED',$5)`,
          [u.id, u.tenantId, u.role === 'customer' ? 500000 : 2500000, u.role === 'customer' ? 250000 : 1000000, now]
        );
      }
    }

    // 2. Seed system & customer accounts (multi-currency wallets)
    const accounts = [
      { id: 'acc_sys_fund_usd', userId: null, tenantId: 'system', num: 'SYS-FUND-USD-0001', label: 'System Sandbox Funding (USD)', type: 'SYSTEM_FUNDING', currency: 'USD', allowNeg: 1 },
      { id: 'acc_sys_fee_usd', userId: null, tenantId: 'system', num: 'SYS-FEE-USD-0001', label: 'Platform Fee Revenue (USD)', type: 'REVENUE_FEE', currency: 'USD', allowNeg: 0 },
      { id: 'acc_sys_clr_usd', userId: null, tenantId: 'system', num: 'SYS-CLR-USD-0001', label: 'Provider Clearing Account (USD)', type: 'ASSET_PROVIDER_CLEARING', currency: 'USD', allowNeg: 1 },
      { id: 'acc_sys_fund_eur', userId: null, tenantId: 'system', num: 'SYS-FUND-EUR-0001', label: 'System Sandbox Funding (EUR)', type: 'SYSTEM_FUNDING', currency: 'EUR', allowNeg: 1 },
      { id: 'acc_sys_fee_eur', userId: null, tenantId: 'system', num: 'SYS-FEE-EUR-0001', label: 'Platform Fee Revenue (EUR)', type: 'REVENUE_FEE', currency: 'EUR', allowNeg: 0 },
      { id: 'acc_alice_usd', userId: 'usr_alice', tenantId: 'tenant_alice', num: 'FC-1001-0001-USD', label: 'Alice Primary Checking (USD)', type: 'ASSET_WALLET', currency: 'USD', allowNeg: 0 },
      { id: 'acc_alice_eur', userId: 'usr_alice', tenantId: 'tenant_alice', num: 'FC-1001-0002-EUR', label: 'Alice Travel Wallet (EUR)', type: 'ASSET_WALLET', currency: 'EUR', allowNeg: 0 },
      { id: 'acc_bob_usd', userId: 'usr_bob', tenantId: 'tenant_bob', num: 'FC-2001-0001-USD', label: 'Bob Merchant Wallet (USD)', type: 'ASSET_WALLET', currency: 'USD', allowNeg: 0 },
      { id: 'acc_ops_usd', userId: 'usr_finance', tenantId: 'tenant_ops', num: 'FC-9001-0001-USD', label: 'Treasury Settlement Reserve (USD)', type: 'LIABILITY_SETTLEMENT', currency: 'USD', allowNeg: 0 },
    ];

    for (const a of accounts) {
      const existing = await tx.queryOne('SELECT id FROM accounts WHERE id = $1', [a.id]);
      if (!existing) {
        await tx.execute(
          `INSERT INTO accounts (id, user_id, tenant_id, account_number, label, account_type, currency, posted_balance_cents, held_balance_cents, allow_negative, status, version, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,0,0,$8,'ACTIVE',1,$9,$10)`,
          [a.id, a.userId, a.tenantId, a.num, a.label, a.type, a.currency, a.allowNeg, now, now]
        );
      }
    }

    // 3. Seed balanced double-entry transactions
    const t0 = '2026-12-10T09:00:00.000Z';
    const t1 = '2026-12-12T14:30:00.000Z';
    const t2 = '2026-12-14T11:15:00.000Z';
    const t3 = '2026-12-16T16:45:00.000Z';
    const t4 = '2026-12-18T10:20:00.000Z';
    const t5 = '2026-12-19T08:00:00.000Z';

    await postSeedDoubleEntry(tx, {
      txId: 'tx_seed_001', tenantId: 'tenant_alice', initiatedByUserId: 'usr_alice',
      txType: 'DEPOSIT', status: 'SETTLED', currency: 'USD', amountCents: 500000,
      description: 'Simulated initial deposit to Alice USD wallet',
      debitAccountId: 'acc_sys_fund_usd', creditAccountId: 'acc_alice_usd', createdAt: t0,
      providerEventId: 'evt_seed_dep_001',
    });
    await postSeedDoubleEntry(tx, {
      txId: 'tx_seed_002', tenantId: 'tenant_alice', initiatedByUserId: 'usr_alice',
      txType: 'DEPOSIT', status: 'SETTLED', currency: 'EUR', amountCents: 120000,
      description: 'Simulated travel wallet top-up (EUR)',
      debitAccountId: 'acc_sys_fund_eur', creditAccountId: 'acc_alice_eur', createdAt: t0,
      providerEventId: 'evt_seed_dep_002',
    });
    await postSeedDoubleEntry(tx, {
      txId: 'tx_seed_003', tenantId: 'tenant_bob', initiatedByUserId: 'usr_bob',
      txType: 'DEPOSIT', status: 'SETTLED', currency: 'USD', amountCents: 250000,
      description: 'Simulated merchant opening balance',
      debitAccountId: 'acc_sys_fund_usd', creditAccountId: 'acc_bob_usd', createdAt: t1,
      providerEventId: 'evt_seed_dep_003',
    });
    await postSeedDoubleEntry(tx, {
      txId: 'tx_seed_004', tenantId: 'tenant_ops', initiatedByUserId: 'usr_finance',
      txType: 'DEPOSIT', status: 'SETTLED', currency: 'USD', amountCents: 1000000,
      description: 'Simulated treasury settlement reserve allocation',
      debitAccountId: 'acc_sys_fund_usd', creditAccountId: 'acc_ops_usd', createdAt: t1,
    });
    await postSeedDoubleEntry(tx, {
      txId: 'tx_seed_005', tenantId: 'tenant_alice', initiatedByUserId: 'usr_alice',
      txType: 'TRANSFER', status: 'SETTLED', currency: 'USD', amountCents: 12500, feeCents: 31,
      description: 'Invoice #4021 payment to Bob Patel Merchant',
      debitAccountId: 'acc_alice_usd', creditAccountId: 'acc_bob_usd', createdAt: t2,
    });
    await postSeedDoubleEntry(tx, {
      txId: 'tx_seed_006', tenantId: 'tenant_alice', initiatedByUserId: 'usr_alice',
      txType: 'FEE', status: 'SETTLED', currency: 'USD', amountCents: 31,
      description: 'Standard 0.25% transfer fee for tx_seed_005',
      debitAccountId: 'acc_alice_usd', creditAccountId: 'acc_sys_fee_usd', createdAt: t2,
    });
    await postSeedDoubleEntry(tx, {
      txId: 'tx_seed_007', tenantId: 'tenant_alice', initiatedByUserId: 'usr_alice',
      txType: 'PAYMENT_INTENT', status: 'SETTLED', currency: 'USD', amountCents: 8900, feeCents: 164,
      description: 'CloudBox Pro Monthly Subscription (Simulated)',
      debitAccountId: 'acc_alice_usd', creditAccountId: 'acc_sys_clr_usd', createdAt: t3,
      providerEventId: 'evt_seed_pi_007',
    });
    await postSeedDoubleEntry(tx, {
      txId: 'tx_seed_008', tenantId: 'tenant_bob', initiatedByUserId: 'usr_bob',
      txType: 'TRANSFER', status: 'SETTLED', currency: 'USD', amountCents: 45000, feeCents: 113,
      description: 'Vendor settlement payout (Simulated)',
      debitAccountId: 'acc_bob_usd', creditAccountId: 'acc_ops_usd', createdAt: t4,
    });
    await postSeedDoubleEntry(tx, {
      txId: 'tx_seed_009', tenantId: 'tenant_alice', initiatedByUserId: 'usr_alice',
      txType: 'PAYMENT_INTENT', status: 'SETTLED', currency: 'USD', amountCents: 24500, feeCents: 398,
      description: 'Nordic Air Booking Fee (Simulated)',
      debitAccountId: 'acc_alice_usd', creditAccountId: 'acc_sys_clr_usd', createdAt: t5,
      providerEventId: 'evt_seed_pi_009',
    });

    // 4. Beneficiaries
    const beneficiaries = [
      { id: 'ben_bob_usd', userId: 'usr_alice', tenantId: 'tenant_alice', nick: 'Bob Merchant Store', name: 'Bob Patel', targetId: 'acc_bob_usd', targetNum: 'FC-2001-0001-USD', currency: 'USD' },
      { id: 'ben_ops_usd', userId: 'usr_bob', tenantId: 'tenant_bob', nick: 'Treasury Settlement', name: 'FinCore Treasury', targetId: 'acc_ops_usd', targetNum: 'FC-9001-0001-USD', currency: 'USD' },
    ];
    for (const b of beneficiaries) {
      await tx.execute(
        `INSERT OR IGNORE INTO beneficiaries (id, user_id, tenant_id, nickname, recipient_name, target_account_id, target_account_number, currency, bank_code, status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'FINCORE_INTERNAL','VERIFIED',$9)`.replace(
          'INSERT OR IGNORE',
          tx.dialect === 'postgres' ? 'INSERT' : 'INSERT OR IGNORE'
        ) + (tx.dialect === 'postgres' ? ' ON CONFLICT (id) DO NOTHING' : ''),
        [b.id, b.userId, b.tenantId, b.nick, b.name, b.targetId, b.targetNum, b.currency, now]
      );
    }

    // 5. Seed explicit transfers, payment intent, dispute, settlement, reconciliation record, and risk alert
    const insertIgnore = (sql: string, pk = 'id') =>
      tx.dialect === 'postgres'
        ? `${sql} ON CONFLICT (${pk}) DO NOTHING`
        : sql.replace(/^INSERT INTO/, 'INSERT OR IGNORE INTO');

    await tx.execute(
      insertIgnore(`INSERT INTO transfers (id, transaction_id, tenant_id, initiated_by_user_id, from_account_id, to_account_id, amount_cents, fee_cents, currency, status, memo, correlation_id, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'USD','SETTLED',$9,$10,$11,$12)`),
      ['trf_seed_001', 'tx_seed_005', 'tenant_alice', 'usr_alice', 'acc_alice_usd', 'acc_bob_usd', 12500, 31, 'Invoice #4021 payment to Bob Patel Merchant', 'corr_tx_seed_005', t2, t2]
    );
    await tx.execute(
      insertIgnore(`INSERT INTO transfers (id, transaction_id, tenant_id, initiated_by_user_id, from_account_id, to_account_id, amount_cents, fee_cents, currency, status, memo, correlation_id, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'USD','SETTLED',$9,$10,$11,$12)`),
      ['trf_seed_002', 'tx_seed_008', 'tenant_bob', 'usr_bob', 'acc_bob_usd', 'acc_ops_usd', 45000, 113, 'Vendor settlement payout (Simulated)', 'corr_tx_seed_008', t4, t4]
    );

    await tx.execute(
      insertIgnore(`INSERT INTO payment_intents (id, tenant_id, user_id, wallet_account_id, provider_intent_id, amount_cents, refunded_cents, fee_cents, currency, status, merchant_name, description, transaction_id, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,0,$7,'USD','SUCCEEDED',$8,$9,$10,$11,$12)`),
      ['pi_seed_001', 'tenant_alice', 'usr_alice', 'acc_alice_usd', 'pi_prov_seed_001', 8900, 164, 'CloudBox Pro', 'CloudBox Pro Monthly Subscription (Simulated)', 'tx_seed_007', t3, t3]
    );
    await tx.execute(
      insertIgnore(`INSERT INTO settlements (id, batch_ref, provider_settlement_id, transaction_id, currency, gross_cents, fee_cents, net_cents, status, settled_at, created_at)
       VALUES ($1,$2,$3,$4,'USD',$5,$6,$7,'SETTLED',$8,$9)`),
      ['stl_seed_001', 'BATCH-2026-12-16', 'pstl_seed_001', 'tx_seed_007', 8900, 164, 8736, t3, t3]
    );
    await tx.execute(
      insertIgnore(`INSERT INTO settlements (id, batch_ref, provider_settlement_id, transaction_id, currency, gross_cents, fee_cents, net_cents, status, failure_reason, created_at)
       VALUES ($1,$2,$3,$4,'USD',$5,$6,$7,'MISMATCHED',$8,$9)`),
      ['stl_seed_002', 'BATCH-2026-12-19', 'pstl_seed_002', 'tx_seed_009', 24500, 398, 24002, 'Provider net settlement $1.00 below expected (simulated mismatch)', t5]
    );
    await tx.execute(
      insertIgnore(`INSERT INTO disputes (id, tenant_id, user_id, transaction_id, amount_cents, currency, reason, description, status, evidence_json, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,'USD','DUPLICATE_CHARGE',$6,'UNDER_REVIEW',$7,$8,$9)`),
      ['dsp_seed_001', 'tenant_alice', 'usr_alice', 'tx_seed_007', 8900, 'Customer reported seeing a duplicate pending authorization before settlement completed.', JSON.stringify([{ note: 'Initial statement line attached', at: t4 }]), t4, t5]
    );
    await tx.execute(
      insertIgnore(`INSERT INTO reconciliation_records (id, run_id, provider_event_id, transaction_id, currency, internal_cents, provider_cents, discrepancy_cents, status, note, created_at)
       VALUES ($1,$2,$3,$4,'USD',$5,$6,$7,'MATCHED',$8,$9)`),
      ['rec_seed_001', 'run_seed_20261219', 'evt_seed_pi_007', 'tx_seed_007', 8900, 8900, 0, 'Matched against CloudBox sandbox settlement', t5]
    );
    await tx.execute(
      insertIgnore(`INSERT INTO reconciliation_records (id, run_id, provider_event_id, transaction_id, currency, internal_cents, provider_cents, discrepancy_cents, status, note, created_at)
       VALUES ($1,$2,$3,$4,'USD',$5,$6,$7,'AMOUNT_MISMATCH',$8,$9)`),
      ['rec_seed_002', 'run_seed_20261219', 'evt_seed_pi_009', 'tx_seed_009', 24500, 24400, 100, 'Simulated $1.00 provider settlement discrepancy queued for investigation', t5]
    );
    await tx.execute(
      insertIgnore(`INSERT INTO risk_alerts (id, tenant_id, user_id, transaction_id, risk_score, severity, signals_json, explanation, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,64.5,'HIGH',$5,$6,'OPEN',$7,$8)`),
      [
        'rsk_seed_001',
        'tenant_bob',
        'usr_bob',
        'tx_seed_008',
        JSON.stringify([
          { signal: 'large_transfer_ratio', weight: 34.5, detail: 'Transfer exceeds 2.8x trailing 7-day average (simulated)' },
          { signal: 'new_destination_payout', weight: 30.0, detail: 'First settlement payout to treasury account within 24h window' },
        ]),
        'Decision support only — NOT proof of fraud. Verify vendor invoice and MFA confirmation before taking account action.',
        t4,
        t4,
      ]
    );

    // 6. Seed Audit Log baseline
    await tx.execute(
      insertIgnore(`INSERT INTO audit_logs (id, tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, outcome, correlation_id, details_json, created_at)
       VALUES ($1,'tenant_ops','usr_admin','platform_admin','SYSTEM_SEED','database','seed_v1','SUCCESS','corr_seed_init',$2,$3)`),
      ['aud_seed_001', JSON.stringify({ note: 'Initial synthetic seed completed cleanly' }), now]
    );

    // 7. Seed AI knowledge chunks from data/knowledge_corpus.json
    const corpusCandidates = [
      path.resolve(__dirname, '../../../../data/knowledge_corpus.json'),
      path.resolve(__dirname, '../../../data/knowledge_corpus.json'),
      path.resolve(process.cwd(), 'data/knowledge_corpus.json'),
      path.resolve(process.cwd(), '../../data/knowledge_corpus.json'),
    ];
    const corpusPath = corpusCandidates.find((p) => fs.existsSync(p)) || corpusCandidates[0];
    if (fs.existsSync(corpusPath)) {
      const corpus = JSON.parse(fs.readFileSync(corpusPath, 'utf-8')) as { documents: CorpusDoc[] };
      for (const doc of corpus.documents) {
        const contentHash = sha256Hex(doc.content);
        const embedding = computeDeterministicEmbedding(`${doc.title} ${doc.content}`, config.embeddingDim);
        const existingChunk = await tx.queryOne<{ id: string; content_hash: string }>(
          'SELECT id, content_hash FROM ai_knowledge_chunks WHERE doc_key = $1 AND chunk_index = 0',
          [doc.docKey]
        );
        if (!existingChunk) {
          if (tx.dialect === 'postgres') {
            await tx.execute(
              `INSERT INTO ai_knowledge_chunks
                (id, doc_key, title, category, tenant_id, access_scope, chunk_index, content, content_hash, embedding_version, embedding, retention_days, revoked, updated_at)
               VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,$9,$10::vector,$11,$12,$13)`,
              [
                newId('chk'), doc.docKey, doc.title, doc.category, doc.tenantId, doc.accessScope,
                doc.content, contentHash, config.embeddingModel, `[${embedding.join(',')}]`,
                doc.retentionDays, Boolean(doc.revoked), now,
              ]
            );
          } else {
            await tx.execute(
              `INSERT INTO ai_knowledge_chunks
                (id, doc_key, title, category, tenant_id, access_scope, chunk_index, content, content_hash, embedding_version, embedding_json, retention_days, revoked, updated_at)
               VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,$9,$10,$11,$12,$13)`,
              [
                newId('chk'), doc.docKey, doc.title, doc.category, doc.tenantId, doc.accessScope,
                doc.content, contentHash, config.embeddingModel, JSON.stringify(embedding),
                doc.retentionDays, doc.revoked ? 1 : 0, now,
              ]
            );
          }
        } else if (existingChunk.content_hash !== contentHash) {
          // Re-index when source content changes (Assessment 03 AI Extension)
          if (tx.dialect === 'postgres') {
            await tx.execute(
              `UPDATE ai_knowledge_chunks SET content=$1, content_hash=$2, embedding=$3::vector, revoked=$4, updated_at=$5 WHERE id=$6`,
              [doc.content, contentHash, `[${embedding.join(',')}]`, Boolean(doc.revoked), now, existingChunk.id]
            );
          } else {
            await tx.execute(
              `UPDATE ai_knowledge_chunks SET content=$1, content_hash=$2, embedding_json=$3, revoked=$4, updated_at=$5 WHERE id=$6`,
              [doc.content, contentHash, JSON.stringify(embedding), doc.revoked ? 1 : 0, now, existingChunk.id]
            );
          }
        }
      }
    }
  });

  log('info', 'FinCore synthetic database seed completed');
}

if (require.main === module) {
  seedDatabase()
    .then(() => db.close())
    .catch((err) => {
      log('error', 'Seed failed', { error: String(err) });
      process.exit(1);
    });
}
