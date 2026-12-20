import { ALLOWED_TRANSACTION_TRANSITIONS, type Currency, type TransactionStatus, type TransactionType } from '@fincore/contracts';
import { db, type DbClient } from '../db/database';
import { computeTransferFeeCents, newId, stableRequestHash } from '../lib/crypto';
import { AppError, metrics } from '../lib/observability';
import { recordAudit, recordSandboxNotification } from './audit';

export interface LedgerLeg {
  accountId: string;
  direction: 'DEBIT' | 'CREDIT';
  amountCents: number;
  memo: string;
}

export interface LockedAccount {
  id: string;
  user_id: string | null;
  tenant_id: string;
  label: string;
  account_type: string;
  currency: Currency;
  posted_balance_cents: number;
  held_balance_cents: number;
  allow_negative: number;
  status: string;
  version: number;
}

export async function checkIdempotency(
  tx: DbClient,
  scopeKey: string,
  requestHash: string
): Promise<{ statusCode: number; response: Record<string, unknown> } | null> {
  const existing = await tx.queryOne<{
    request_hash: string;
    status_code: number;
    response_json: string;
    expires_at: string;
  }>(
    'SELECT request_hash, status_code, response_json, expires_at FROM idempotency_keys WHERE scope_key = $1',
    [scopeKey]
  );
  if (!existing) return null;
  if (existing.request_hash !== requestHash) {
    throw new AppError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'Idempotency-Key was already used with a different request payload.'
    );
  }
  const parsed =
    typeof existing.response_json === 'string'
      ? JSON.parse(existing.response_json)
      : existing.response_json;
  return { statusCode: existing.status_code, response: parsed as Record<string, unknown> };
}

export async function saveIdempotency(
  tx: DbClient,
  params: {
    scopeKey: string;
    userId: string;
    endpoint: string;
    requestHash: string;
    statusCode: number;
    response: Record<string, unknown>;
  }
): Promise<void> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 24 * 3600_000).toISOString();
  await tx.execute(
    `INSERT INTO idempotency_keys (scope_key, user_id, endpoint, request_hash, status_code, response_json, created_at, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      params.scopeKey,
      params.userId,
      params.endpoint,
      params.requestHash,
      params.statusCode,
      JSON.stringify(params.response),
      now.toISOString(),
      expiresAt,
    ]
  );
}

/**
 * Posts a balanced multi-leg double-entry transaction atomically inside `tx`.
 * - Enforces SUM(DEBIT) === SUM(CREDIT)
 * - Locks accounts in deterministic lexicographical order (deadlock-free on Postgres FOR UPDATE)
 * - Verifies currency match, active status, and non-negative available balance
 * - Increments account optimistic version atomically
 */
export async function postBalancedTransaction(
  tx: DbClient,
  params: {
    tenantId: string;
    initiatedByUserId: string | null;
    txType: TransactionType;
    status: TransactionStatus;
    currency: Currency;
    amountCents: number;
    feeCents?: number;
    description: string;
    parentTransactionId?: string | null;
    providerEventId?: string | null;
    correlationId: string;
    idempotencyKey?: string | null;
    metadata?: Record<string, unknown>;
    legs: LedgerLeg[];
  }
): Promise<{
  transactionId: string;
  entries: Array<{
    id: string;
    accountId: string;
    direction: 'DEBIT' | 'CREDIT';
    amountCents: number;
    balanceAfterCents: number;
  }>;
}> {
  if (params.amountCents <= 0 || !Number.isInteger(params.amountCents)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Amount must be a positive integer in cents');
  }
  if (params.legs.length < 2) {
    throw new AppError(400, 'LEDGER_IMBALANCE', 'Double-entry transaction requires at least 2 legs');
  }

  let totalDebit = 0;
  let totalCredit = 0;
  for (const leg of params.legs) {
    if (leg.amountCents <= 0 || !Number.isInteger(leg.amountCents)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Each ledger leg amount must be a positive integer');
    }
    if (leg.direction === 'DEBIT') totalDebit += leg.amountCents;
    else totalCredit += leg.amountCents;
  }
  if (totalDebit !== totalCredit) {
    throw new AppError(
      500,
      'LEDGER_IMBALANCE',
      `Ledger invariant violated: debits (${totalDebit}) != credits (${totalCredit})`
    );
  }

  // Deterministic lock ordering to avoid deadlocks under concurrent cross-transfers
  const uniqueIds = [...new Set(params.legs.map((l) => l.accountId))].sort();
  const locked = new Map<string, LockedAccount>();

  for (const accId of uniqueIds) {
    const lockSuffix = tx.dialect === 'postgres' ? ' FOR UPDATE' : '';
    const acc = await tx.queryOne<LockedAccount>(
      `SELECT id, user_id, tenant_id, label, account_type, currency, posted_balance_cents,
              held_balance_cents, allow_negative, status, version
       FROM accounts WHERE id = $1${lockSuffix}`,
      [accId]
    );
    if (!acc) {
      throw new AppError(404, 'NOT_FOUND', `Account '${accId}' not found`);
    }
    if (acc.currency !== params.currency) {
      throw new AppError(
        400,
        'CURRENCY_MISMATCH',
        `Account '${accId}' currency (${acc.currency}) does not match transaction currency (${params.currency})`
      );
    }
    if (acc.status !== 'ACTIVE') {
      throw new AppError(409, 'ACCOUNT_FROZEN', `Account '${accId}' is ${acc.status}`);
    }
    locked.set(accId, {
      ...acc,
      posted_balance_cents: Number(acc.posted_balance_cents),
      held_balance_cents: Number(acc.held_balance_cents),
      allow_negative: Number(Boolean(acc.allow_negative)),
      version: Number(acc.version),
    });
  }

  // Compute net balance deltas and verify funds before writing any entry
  const runningBalances = new Map<string, number>();
  for (const [id, acc] of locked.entries()) {
    runningBalances.set(id, acc.posted_balance_cents);
  }

  const now = new Date().toISOString();
  const transactionId = newId('tx');

  // Insert transaction envelope first (FK target for ledger_entries)
  await tx.execute(
    `INSERT INTO transactions
      (id, tenant_id, initiated_by_user_id, tx_type, status, currency, amount_cents, fee_cents,
       description, parent_transaction_id, provider_event_id, correlation_id, idempotency_key,
       metadata_json, created_at, settled_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [
      transactionId,
      params.tenantId,
      params.initiatedByUserId,
      params.txType,
      params.status,
      params.currency,
      params.amountCents,
      params.feeCents ?? 0,
      params.description,
      params.parentTransactionId ?? null,
      params.providerEventId ?? null,
      params.correlationId,
      params.idempotencyKey ?? null,
      JSON.stringify(params.metadata ?? {}),
      now,
      params.status === 'SETTLED' ? now : null,
      now,
    ]
  );

  // Check final balance constraints per account before committing legs
  const netDelta = new Map<string, number>();
  for (const leg of params.legs) {
    const delta = leg.direction === 'CREDIT' ? leg.amountCents : -leg.amountCents;
    netDelta.set(leg.accountId, (netDelta.get(leg.accountId) ?? 0) + delta);
  }
  for (const [accId, delta] of netDelta.entries()) {
    const acc = locked.get(accId)!;
    const finalBalance = acc.posted_balance_cents + delta;
    const availableAfter = finalBalance - acc.held_balance_cents;
    if (!acc.allow_negative && availableAfter < 0) {
      throw new AppError(
        409,
        'INSUFFICIENT_FUNDS',
        `Insufficient available funds on account '${acc.label}'`,
        {
          accountId: accId,
          availableBalanceCents: acc.posted_balance_cents - acc.held_balance_cents,
          requiredCents: -delta,
        }
      );
    }
  }

  // Persist immutable ledger_entries rows
  const entries: Array<{
    id: string;
    accountId: string;
    direction: 'DEBIT' | 'CREDIT';
    amountCents: number;
    balanceAfterCents: number;
  }> = [];

  for (const leg of params.legs) {
    const currentBal = runningBalances.get(leg.accountId)!;
    const nextBal = leg.direction === 'CREDIT' ? currentBal + leg.amountCents : currentBal - leg.amountCents;
    runningBalances.set(leg.accountId, nextBal);
    const entryId = newId('le');
    await tx.execute(
      `INSERT INTO ledger_entries
        (id, transaction_id, account_id, direction, amount_cents, currency, balance_after_cents, entry_memo, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [entryId, transactionId, leg.accountId, leg.direction, leg.amountCents, params.currency, nextBal, leg.memo, now]
    );
    entries.push({
      id: entryId,
      accountId: leg.accountId,
      direction: leg.direction,
      amountCents: leg.amountCents,
      balanceAfterCents: nextBal,
    });
  }

  // Optimistic version-checked account updates
  for (const [accId, finalBalance] of runningBalances.entries()) {
    const acc = locked.get(accId)!;
    if (finalBalance !== acc.posted_balance_cents) {
      const updated = await tx.execute(
        'UPDATE accounts SET posted_balance_cents = $1, version = version + 1, updated_at = $2 WHERE id = $3 AND version = $4',
        [finalBalance, now, accId, acc.version]
      );
      if (updated.changes !== 1) {
        throw new AppError(409, 'CONFLICT', `Concurrent modification detected on account '${accId}'. Retry safely.`);
      }
    }
  }

  return { transactionId, entries };
}

export async function executeAtomicTransfer(params: {
  actorUserId: string;
  actorRole: string;
  actorTenantId: string;
  fromWalletId: string;
  toWalletId: string;
  amountCents: number;
  currency: Currency;
  memo: string;
  idempotencyKey?: string;
  correlationId: string;
  applyFee?: boolean;
}): Promise<{
  statusCode: number;
  replayed: boolean;
  body: Record<string, unknown>;
}> {
  if (params.fromWalletId === params.toWalletId) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Source and destination wallets must be different');
  }

  const feeCents = params.applyFee === false ? 0 : computeTransferFeeCents(params.amountCents);
  const feeAccountId =
    params.currency === 'EUR' ? 'acc_sys_fee_eur' : 'acc_sys_fee_usd';
  const reqHash = stableRequestHash({
    fromWalletId: params.fromWalletId,
    toWalletId: params.toWalletId,
    amountCents: params.amountCents,
    currency: params.currency,
    memo: params.memo,
  });

  try {
    const result = await db.withTransaction(async (tx) => {
      if (params.idempotencyKey) {
        const scopeKey = `transfer:${params.actorUserId}:${params.idempotencyKey}`;
        const hit = await checkIdempotency(tx, scopeKey, reqHash);
        if (hit) {
          return { statusCode: hit.statusCode, replayed: true, body: hit.response };
        }
      }

      // Authorization: customer can only debit their own wallet
      const source = await tx.queryOne<{ user_id: string | null; tenant_id: string }>(
        'SELECT user_id, tenant_id FROM accounts WHERE id = $1',
        [params.fromWalletId]
      );
      if (!source) throw new AppError(404, 'NOT_FOUND', 'Source wallet not found');
      if (
        params.actorRole === 'customer' &&
        source.user_id !== params.actorUserId
      ) {
        throw new AppError(403, 'FORBIDDEN', 'You can only transfer funds from your own wallet');
      }

      // Enforce customer profile single & daily transfer limits (server-side)
      const profile = await tx.queryOne<{
        single_transfer_limit_cents: number;
        daily_transfer_limit_cents: number;
      }>(
        'SELECT single_transfer_limit_cents, daily_transfer_limit_cents FROM customer_profiles WHERE user_id = $1',
        [params.actorUserId]
      );
      if (profile && params.actorRole === 'customer') {
        const singleLimit = Number(profile.single_transfer_limit_cents);
        const dailyLimit = Number(profile.daily_transfer_limit_cents);
        if (params.amountCents > singleLimit) {
          throw new AppError(
            403,
            'VALIDATION_ERROR',
            `Transfer exceeds your single transfer limit of ${(singleLimit / 100).toFixed(2)} ${params.currency}`
          );
        }
        const dayPrefix = new Date().toISOString().slice(0, 10);
        const dailyRow = await tx.queryOne<{ total: number }>(
          `SELECT COALESCE(SUM(amount_cents), 0) AS total
           FROM transfers
           WHERE initiated_by_user_id = $1 AND status = 'SETTLED' AND created_at >= $2`,
          [params.actorUserId, dayPrefix]
        );
        const usedToday = Number(dailyRow?.total ?? 0);
        if (usedToday + params.amountCents > dailyLimit) {
          throw new AppError(
            403,
            'VALIDATION_ERROR',
            `Transfer exceeds your daily limit of ${(dailyLimit / 100).toFixed(2)} (used today: ${(usedToday / 100).toFixed(2)})`
          );
        }
      }

      const legs: LedgerLeg[] = [
        {
          accountId: params.fromWalletId,
          direction: 'DEBIT',
          amountCents: params.amountCents,
          memo: params.memo || 'Wallet transfer debit',
        },
        {
          accountId: params.toWalletId,
          direction: 'CREDIT',
          amountCents: params.amountCents,
          memo: params.memo || 'Wallet transfer credit',
        },
      ];

      if (feeCents > 0 && (params.currency === 'USD' || params.currency === 'EUR')) {
        legs.push(
          {
            accountId: params.fromWalletId,
            direction: 'DEBIT',
            amountCents: feeCents,
            memo: 'Standard 0.25% transfer fee (ROUND_HALF_EVEN)',
          },
          {
            accountId: feeAccountId,
            direction: 'CREDIT',
            amountCents: feeCents,
            memo: 'Transfer fee revenue',
          }
        );
      }

      const posted = await postBalancedTransaction(tx, {
        tenantId: params.actorTenantId,
        initiatedByUserId: params.actorUserId,
        txType: 'TRANSFER',
        status: 'SETTLED',
        currency: params.currency,
        amountCents: params.amountCents,
        feeCents: params.currency === 'USD' || params.currency === 'EUR' ? feeCents : 0,
        description: params.memo || `Simulated transfer ${params.fromWalletId} -> ${params.toWalletId}`,
        correlationId: params.correlationId,
        idempotencyKey: params.idempotencyKey ?? null,
        metadata: { fromWalletId: params.fromWalletId, toWalletId: params.toWalletId },
        legs,
      });

      const transferId = newId('trf');
      const nowIso = new Date().toISOString();
      await tx.execute(
        `INSERT INTO transfers
          (id, transaction_id, tenant_id, initiated_by_user_id, from_account_id, to_account_id,
           amount_cents, fee_cents, currency, status, memo, idempotency_key, correlation_id, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'SETTLED',$10,$11,$12,$13,$14)`,
        [
          transferId,
          posted.transactionId,
          params.actorTenantId,
          params.actorUserId,
          params.fromWalletId,
          params.toWalletId,
          params.amountCents,
          params.currency === 'USD' || params.currency === 'EUR' ? feeCents : 0,
          params.currency,
          params.memo || 'Simulated wallet transfer',
          params.idempotencyKey ?? null,
          params.correlationId,
          nowIso,
          nowIso,
        ]
      );

      await recordAudit(
        {
          tenantId: params.actorTenantId,
          actorUserId: params.actorUserId,
          actorRole: params.actorRole,
          action: 'TRANSFER_SETTLED',
          resourceType: 'transaction',
          resourceId: posted.transactionId,
          outcome: 'SUCCESS',
          correlationId: params.correlationId,
          details: {
            fromWalletId: params.fromWalletId,
            toWalletId: params.toWalletId,
            amountCents: params.amountCents,
            feeCents: params.currency === 'USD' || params.currency === 'EUR' ? feeCents : 0,
            currency: params.currency,
          },
        },
        tx
      );

      await recordSandboxNotification(
        {
          userId: params.actorUserId,
          channel: 'SMS',
          recipient: '+1-555-SANDBOX',
          body: `FinCore SIMULATED transfer settled: ${(params.amountCents / 100).toFixed(2)} ${params.currency} (tx: ${posted.transactionId})`,
          correlationId: params.correlationId,
        },
        tx
      );

      const responseBody = {
        transactionId: posted.transactionId,
        status: 'SETTLED',
        currency: params.currency,
        amountCents: params.amountCents,
        feeCents: params.currency === 'USD' || params.currency === 'EUR' ? feeCents : 0,
        fromWalletId: params.fromWalletId,
        toWalletId: params.toWalletId,
        entries: posted.entries,
        simulated: true,
      };

      if (params.idempotencyKey) {
        const scopeKey = `transfer:${params.actorUserId}:${params.idempotencyKey}`;
        await saveIdempotency(tx, {
          scopeKey,
          userId: params.actorUserId,
          endpoint: 'POST /api/v1/transfers',
          requestHash: reqHash,
          statusCode: 201,
          response: responseBody,
        });
      }

      return { statusCode: 201, replayed: false, body: responseBody };
    });

    metrics.transfersTotal += 1;
    return result;
  } catch (err) {
    metrics.transfersFailedTotal += 1;
    throw err;
  }
}

export async function reverseTransaction(params: {
  transactionId: string;
  actorUserId: string;
  actorRole: string;
  reason: string;
  correlationId: string;
}): Promise<Record<string, unknown>> {
  return db.withTransaction(async (tx) => {
    const orig = await tx.queryOne<{
      id: string;
      tenant_id: string;
      status: TransactionStatus;
      currency: Currency;
      amount_cents: number;
      fee_cents: number;
      tx_type: string;
    }>('SELECT id, tenant_id, status, currency, amount_cents, fee_cents, tx_type FROM transactions WHERE id = $1', [
      params.transactionId,
    ]);
    if (!orig) throw new AppError(404, 'NOT_FOUND', 'Original transaction not found');

    if (!ALLOWED_TRANSACTION_TRANSITIONS[orig.status].includes('REVERSED')) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot reverse transaction in status '${orig.status}'`
      );
    }

    const origEntries = await tx.query<{
      account_id: string;
      direction: 'DEBIT' | 'CREDIT';
      amount_cents: number;
    }>('SELECT account_id, direction, amount_cents FROM ledger_entries WHERE transaction_id = $1', [
      orig.id,
    ]);
    if (origEntries.length < 2) {
      throw new AppError(409, 'INVALID_STATE_TRANSITION', 'Original transaction has no reversible ledger entries');
    }

    // Invert every original leg (DEBIT <-> CREDIT)
    const reversalLegs: LedgerLeg[] = origEntries.map((e) => ({
      accountId: e.account_id,
      direction: e.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT',
      amountCents: Number(e.amount_cents),
      memo: `Reversal of ${orig.id}: ${params.reason}`,
    }));

    const rev = await postBalancedTransaction(tx, {
      tenantId: orig.tenant_id,
      initiatedByUserId: params.actorUserId,
      txType: 'REVERSAL',
      status: 'SETTLED',
      currency: orig.currency,
      amountCents: Number(orig.amount_cents),
      feeCents: 0,
      description: `Compensating reversal for ${orig.id}: ${params.reason}`,
      parentTransactionId: orig.id,
      correlationId: params.correlationId,
      metadata: { reversedTransactionId: orig.id, reason: params.reason },
      legs: reversalLegs,
    });

    await tx.execute("UPDATE transactions SET status = 'REVERSED', updated_at = $1 WHERE id = $2", [
      new Date().toISOString(),
      orig.id,
    ]);
    await tx.execute("UPDATE transfers SET status = 'REVERSED', updated_at = $1 WHERE transaction_id = $2", [
      new Date().toISOString(),
      orig.id,
    ]);
    const refundId = newId('rfd');
    await tx.execute(
      `INSERT INTO refunds
        (id, kind, tenant_id, payment_intent_id, original_transaction_id, refund_transaction_id, amount_cents, currency, reason, status, approved_by_user_id, correlation_id, created_at)
       VALUES ($1,'REVERSAL',$2,NULL,$3,$4,$5,$6,$7,'SETTLED',$8,$9,$10)`,
      [
        refundId,
        orig.tenant_id,
        orig.id,
        rev.transactionId,
        Number(orig.amount_cents),
        orig.currency,
        params.reason,
        params.actorUserId,
        params.correlationId,
        new Date().toISOString(),
      ]
    );

    await recordAudit(
      {
        tenantId: orig.tenant_id,
        actorUserId: params.actorUserId,
        actorRole: params.actorRole,
        action: 'TRANSACTION_REVERSED',
        resourceType: 'transaction',
        resourceId: orig.id,
        outcome: 'SUCCESS',
        correlationId: params.correlationId,
        details: { reversalTransactionId: rev.transactionId, reason: params.reason },
      },
      tx
    );

    return {
      originalTransactionId: orig.id,
      reversalTransactionId: rev.transactionId,
      status: 'REVERSED',
      entries: rev.entries,
    };
  });
}

export async function verifyLedgerIntegrity(currency?: Currency): Promise<{
  balanced: boolean;
  checkedTransactions: number;
  imbalancedTransactions: number;
  currencies: Array<{
    currency: string;
    totalDebitsCents: number;
    totalCreditsCents: number;
    netDeltaCents: number;
    balanced: boolean;
  }>;
  anomalies: Array<{ transactionId: string; currency: string; debits: number; credits: number }>;
}> {
  const txRows = await db.query<{
    transaction_id: string;
    currency: string;
    debits: number;
    credits: number;
  }>(
    `SELECT transaction_id, currency,
            SUM(CASE WHEN direction = 'DEBIT' THEN amount_cents ELSE 0 END) AS debits,
            SUM(CASE WHEN direction = 'CREDIT' THEN amount_cents ELSE 0 END) AS credits
     FROM ledger_entries
     ${currency ? 'WHERE currency = $1' : ''}
     GROUP BY transaction_id, currency`,
    currency ? [currency] : []
  );

  const anomalies: Array<{ transactionId: string; currency: string; debits: number; credits: number }> = [];
  const byCurr = new Map<string, { debits: number; credits: number }>();

  for (const r of txRows) {
    const d = Number(r.debits);
    const c = Number(r.credits);
    if (d !== c) {
      anomalies.push({ transactionId: r.transaction_id, currency: r.currency, debits: d, credits: c });
    }
    const prev = byCurr.get(r.currency) ?? { debits: 0, credits: 0 };
    byCurr.set(r.currency, { debits: prev.debits + d, credits: prev.credits + c });
  }

  const currencies = [...byCurr.entries()].map(([curr, totals]) => ({
    currency: curr,
    totalDebitsCents: totals.debits,
    totalCreditsCents: totals.credits,
    netDeltaCents: totals.credits - totals.debits,
    balanced: totals.debits === totals.credits,
  }));

  return {
    balanced: anomalies.length === 0 && currencies.every((c) => c.balanced),
    checkedTransactions: txRows.length,
    imbalancedTransactions: anomalies.length,
    currencies,
    anomalies,
  };
}
