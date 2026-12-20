import { Router } from 'express';
import { z } from 'zod';
import { FINANCE_ROLES, OPS_ROLES } from '@fincore/contracts';
import { db } from '../db/database';
import { newId } from '../lib/crypto';
import { AppError } from '../lib/observability';
import { asyncHandler, rateLimit, requireAuth, requireRoles, sendSuccess } from '../middleware';
import {
  executeAtomicTransfer,
  postBalancedTransaction,
  reverseTransaction,
} from '../services/ledger';
import { recordAudit } from '../services/audit';

export const transfersRouter = Router();

const transferSchema = z.object({
  fromWalletId: z.string().min(1),
  toWalletId: z.string().min(1),
  amountCents: z.number().int().positive().max(10_000_000),
  currency: z.enum(['USD', 'EUR', 'GBP', 'INR']),
  memo: z.string().max(140).default('Simulated wallet transfer'),
});

const depositSchema = z.object({
  walletId: z.string().min(1),
  amountCents: z.number().int().positive().max(5_000_000),
  currency: z.enum(['USD', 'EUR', 'GBP', 'INR']),
  memo: z.string().max(140).default('Simulated sandbox deposit'),
});

const holdSchema = z.object({
  walletId: z.string().min(1),
  amountCents: z.number().int().positive().max(5_000_000),
  currency: z.enum(['USD', 'EUR', 'GBP', 'INR']),
  reason: z.string().min(3).max(200),
});

// Simulated deposit into customer wallet (clearly labeled sandbox funding)
transfersRouter.post(
  '/deposits',
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = depositSchema.parse(req.body);
    const wallet = await db.queryOne<{ id: string; user_id: string | null; tenant_id: string; currency: string }>(
      'SELECT id, user_id, tenant_id, currency FROM accounts WHERE id = $1',
      [body.walletId]
    );
    if (!wallet) throw new AppError(404, 'NOT_FOUND', 'Wallet not found');
    if (wallet.user_id !== req.user!.userId && !FINANCE_ROLES.includes(req.user!.role)) {
      throw new AppError(403, 'FORBIDDEN', 'Cannot deposit to another user wallet');
    }

    const fundingAccountId = body.currency === 'EUR' ? 'acc_sys_fund_eur' : 'acc_sys_fund_usd';
    const result = await db.withTransaction(async (tx) => {
      const posted = await postBalancedTransaction(tx, {
        tenantId: wallet.tenant_id,
        initiatedByUserId: req.user!.userId,
        txType: 'DEPOSIT',
        status: 'SETTLED',
        currency: body.currency,
        amountCents: body.amountCents,
        description: body.memo,
        correlationId: req.requestId,
        legs: [
          { accountId: fundingAccountId, direction: 'DEBIT', amountCents: body.amountCents, memo: 'Sandbox funding source' },
          { accountId: wallet.id, direction: 'CREDIT', amountCents: body.amountCents, memo: body.memo },
        ],
      });
      await recordAudit(
        {
          tenantId: wallet.tenant_id,
          actorUserId: req.user!.userId,
          actorRole: req.user!.role,
          action: 'SIMULATED_DEPOSIT',
          resourceType: 'transaction',
          resourceId: posted.transactionId,
          outcome: 'SUCCESS',
          correlationId: req.requestId,
          details: { amountCents: body.amountCents, currency: body.currency },
        },
        tx
      );
      return posted;
    });

    sendSuccess(req, res, { ...result, amountCents: body.amountCents, currency: body.currency, status: 'SETTLED' }, 201);
  })
);

// List explicit transfers table rows (RBAC/tenant scoped)
transfersRouter.get(
  '/transfers',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isOps = OPS_ROLES.includes(req.user!.role);
    const rows = isOps
      ? await db.query('SELECT * FROM transfers ORDER BY created_at DESC LIMIT 100')
      : await db.query('SELECT * FROM transfers WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100', [
          req.user!.tenantId,
        ]);
    sendSuccess(req, res, { transfers: rows });
  })
);

// List explicit refunds & reversals table rows
transfersRouter.get(
  '/refunds',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isOps = OPS_ROLES.includes(req.user!.role);
    const rows = isOps
      ? await db.query('SELECT * FROM refunds ORDER BY created_at DESC LIMIT 100')
      : await db.query('SELECT * FROM refunds WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100', [
          req.user!.tenantId,
        ]);
    sendSuccess(req, res, { refunds: rows });
  })
);

// Atomic double-entry transfer (supports Idempotency-Key; high-value > $1,000 requires step-up MFA)
transfersRouter.post(
  '/transfers',
  requireAuth,
  rateLimit('transfers_post', 40),
  asyncHandler(async (req, res) => {
    const body = transferSchema.parse(req.body);
    if (body.amountCents > 100_000 && !req.user!.stepupValid) {
      throw new AppError(
        403,
        'STEPUP_REQUIRED',
        'Transfers above $1,000.00 require recent MFA confirmation (POST /api/v1/auth/mfa/verify).'
      );
    }

    const idempotencyKey = req.header('idempotency-key')?.trim() || undefined;
    const outcome = await executeAtomicTransfer({
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      actorTenantId: req.user!.tenantId,
      fromWalletId: body.fromWalletId,
      toWalletId: body.toWalletId,
      amountCents: body.amountCents,
      currency: body.currency,
      memo: body.memo,
      idempotencyKey,
      correlationId: req.requestId,
    });

    if (outcome.replayed) {
      res.setHeader('x-idempotent-replay', 'true');
    }
    sendSuccess(req, res, outcome.body, outcome.statusCode, { idempotentReplay: outcome.replayed });
  })
);

// Reverse a settled transaction (finance_admin / platform_admin + step-up MFA)
transfersRouter.post(
  '/transactions/:id/reverse',
  requireAuth,
  requireRoles(...FINANCE_ROLES),
  asyncHandler(async (req, res) => {
    if (!req.user!.stepupValid) {
      throw new AppError(403, 'STEPUP_REQUIRED', 'Reversals require recent MFA confirmation');
    }
    const body = z.object({ reason: z.string().min(5).max(300) }).parse(req.body);
    const rev = await reverseTransaction({
      transactionId: req.params.id,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      reason: body.reason,
      correlationId: req.requestId,
    });
    sendSuccess(req, res, rev, 201);
  })
);

// Place & release holds
transfersRouter.post(
  '/holds',
  requireAuth,
  requireRoles(...OPS_ROLES),
  asyncHandler(async (req, res) => {
    const body = holdSchema.parse(req.body);
    const holdId = newId('hld');
    const now = new Date().toISOString();

    await db.withTransaction(async (tx) => {
      const acc = await tx.queryOne<{
        id: string;
        currency: string;
        posted_balance_cents: number;
        held_balance_cents: number;
      }>('SELECT id, currency, posted_balance_cents, held_balance_cents FROM accounts WHERE id = $1', [
        body.walletId,
      ]);
      if (!acc) throw new AppError(404, 'NOT_FOUND', 'Account not found');
      if (acc.currency !== body.currency) {
        throw new AppError(400, 'CURRENCY_MISMATCH', 'Hold currency must match account currency');
      }
      const available = Number(acc.posted_balance_cents) - Number(acc.held_balance_cents);
      if (available < body.amountCents) {
        throw new AppError(409, 'INSUFFICIENT_FUNDS', 'Insufficient available balance for hold');
      }

      await tx.execute(
        'UPDATE accounts SET held_balance_cents = held_balance_cents + $1, version = version + 1, updated_at = $2 WHERE id = $3',
        [body.amountCents, now, acc.id]
      );
      await tx.execute(
        `INSERT INTO holds (id, account_id, amount_cents, currency, reason, status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,'ACTIVE',$6,$7)`,
        [holdId, acc.id, body.amountCents, body.currency, body.reason, now, now]
      );
    });

    sendSuccess(req, res, { id: holdId, status: 'ACTIVE', amountCents: body.amountCents }, 201);
  })
);

transfersRouter.post(
  '/holds/:id/release',
  requireAuth,
  requireRoles(...OPS_ROLES),
  asyncHandler(async (req, res) => {
    const now = new Date().toISOString();
    await db.withTransaction(async (tx) => {
      const hold = await tx.queryOne<{ id: string; account_id: string; amount_cents: number; status: string }>(
        'SELECT id, account_id, amount_cents, status FROM holds WHERE id = $1',
        [req.params.id]
      );
      if (!hold) throw new AppError(404, 'NOT_FOUND', 'Hold not found');
      if (hold.status !== 'ACTIVE') {
        throw new AppError(409, 'INVALID_STATE_TRANSITION', `Cannot release hold in status '${hold.status}'`);
      }
      await tx.execute(
        'UPDATE accounts SET held_balance_cents = held_balance_cents - $1, version = version + 1, updated_at = $2 WHERE id = $3',
        [Number(hold.amount_cents), now, hold.account_id]
      );
      await tx.execute("UPDATE holds SET status = 'RELEASED', updated_at = $1 WHERE id = $2", [now, hold.id]);
    });
    sendSuccess(req, res, { id: req.params.id, status: 'RELEASED' });
  })
);

// List paginated transactions (RBAC/tenant scoped)
transfersRouter.get(
  '/transactions',
  requireAuth,
  asyncHandler(async (req, res) => {
    const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit || '20'), 10) || 20));
    const offset = (page - 1) * limit;
    const isOps = OPS_ROLES.includes(req.user!.role);

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (!isOps) {
      params.push(req.user!.tenantId);
      conditions.push(`t.tenant_id = $${params.length}`);
    }
    if (req.query.status) {
      params.push(String(req.query.status));
      conditions.push(`t.status = $${params.length}`);
    }
    if (req.query.type) {
      params.push(String(req.query.type));
      conditions.push(`t.tx_type = $${params.length}`);
    }
    if (req.query.currency) {
      params.push(String(req.query.currency));
      conditions.push(`t.currency = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRow = await db.queryOne<{ total: number }>(
      `SELECT COUNT(*) AS total FROM transactions t ${whereClause}`,
      params
    );
    const total = Number(countRow?.total ?? 0);

    const rows = await db.query(
      `SELECT t.id, t.tenant_id, t.initiated_by_user_id, t.tx_type, t.status, t.currency,
              t.amount_cents, t.fee_cents, t.description, t.parent_transaction_id,
              t.provider_event_id, t.correlation_id, t.created_at, t.settled_at
       FROM transactions t
       ${whereClause}
       ORDER BY t.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );

    sendSuccess(req, res, { transactions: rows }, 200, {
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  })
);

// Transaction detail including balanced double-entry ledger lines
transfersRouter.get(
  '/transactions/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const txRow = await db.queryOne<{ id: string; tenant_id: string }>(
      'SELECT * FROM transactions WHERE id = $1',
      [req.params.id]
    );
    if (!txRow) throw new AppError(404, 'NOT_FOUND', 'Transaction not found');
    if (txRow.tenant_id !== req.user!.tenantId && !OPS_ROLES.includes(req.user!.role)) {
      throw new AppError(403, 'FORBIDDEN', 'Not authorized to inspect this transaction');
    }
    const entries = await db.query(
      `SELECT le.id, le.account_id, a.label AS account_label, a.account_number,
              le.direction, le.amount_cents, le.currency, le.balance_after_cents,
              le.entry_memo, le.created_at
       FROM ledger_entries le
       JOIN accounts a ON a.id = le.account_id
       WHERE le.transaction_id = $1
       ORDER BY le.direction DESC, le.created_at ASC`,
      [txRow.id]
    );
    sendSuccess(req, res, { transaction: txRow, entries });
  })
);
