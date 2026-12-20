import { Router } from 'express';
import { z } from 'zod';
import { FINANCE_ROLES, OPS_ROLES } from '@fincore/contracts';
import { db } from '../db/database';
import { newId } from '../lib/crypto';
import { AppError } from '../lib/observability';
import { asyncHandler, requireAuth, requireRoles, requireStepUpMfa, sendSuccess } from '../middleware';
import { recordAudit } from '../services/audit';

export const accountsRouter = Router();

const createWalletSchema = z.object({
  label: z.string().min(2).max(80),
  currency: z.enum(['USD', 'EUR', 'GBP', 'INR']),
});

const createBeneficiarySchema = z.object({
  nickname: z.string().min(2).max(60),
  recipientName: z.string().min(2).max(100),
  targetAccountNumber: z.string().min(5).max(40),
  currency: z.enum(['USD', 'EUR', 'GBP', 'INR']),
  bankCode: z.string().min(2).max(32).default('FINCORE_INTERNAL'),
});

const updateProfileSchema = z
  .object({
    fullName: z.string().min(2).max(100).optional(),
    phone: z.string().min(6).max(30).nullable().optional(),
    preferredCurrency: z.enum(['USD', 'EUR', 'GBP', 'INR']).optional(),
    countryCode: z.string().length(2).optional(),
    emailAlertsEnabled: z.boolean().optional(),
    smsAlertsEnabled: z.boolean().optional(),
  })
  .strict(); // Rejects mass-assignment attempts like role, tenantId, status, dailyLimit

// Customer Profile GET & PATCH (server-validated, mass-assignment hardened)
accountsRouter.get(
  '/profile',
  requireAuth,
  asyncHandler(async (req, res) => {
    const profile = await db.queryOne(
      `SELECT u.id, u.tenant_id, u.email, u.full_name, u.phone, u.role, u.kyc_status, u.status,
              p.preferred_currency, p.country_code, p.daily_transfer_limit_cents,
              p.single_transfer_limit_cents, p.email_alerts_enabled, p.sms_alerts_enabled,
              p.kyc_tier, p.updated_at
       FROM users u
       LEFT JOIN customer_profiles p ON p.user_id = u.id
       WHERE u.id = $1`,
      [req.user!.userId]
    );
    if (!profile) throw new AppError(404, 'NOT_FOUND', 'Profile not found');
    sendSuccess(req, res, { profile });
  })
);

accountsRouter.patch(
  '/profile',
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = updateProfileSchema.parse(req.body);
    const now = new Date().toISOString();
    await db.withTransaction(async (tx) => {
      if (body.fullName !== undefined || body.phone !== undefined) {
        const cur = await tx.queryOne<{ full_name: string; phone: string | null }>(
          'SELECT full_name, phone FROM users WHERE id = $1',
          [req.user!.userId]
        );
        await tx.execute(
          'UPDATE users SET full_name = $1, phone = $2, updated_at = $3 WHERE id = $4',
          [body.fullName ?? cur?.full_name, body.phone === undefined ? cur?.phone : body.phone, now, req.user!.userId]
        );
      }
      const existingProf = await tx.queryOne<{
        preferred_currency: string;
        country_code: string;
        email_alerts_enabled: number;
        sms_alerts_enabled: number;
      }>(
        'SELECT preferred_currency, country_code, email_alerts_enabled, sms_alerts_enabled FROM customer_profiles WHERE user_id = $1',
        [req.user!.userId]
      );
      if (existingProf) {
        await tx.execute(
          `UPDATE customer_profiles
           SET preferred_currency = $1, country_code = $2, email_alerts_enabled = $3, sms_alerts_enabled = $4, updated_at = $5
           WHERE user_id = $6`,
          [
            body.preferredCurrency ?? existingProf.preferred_currency,
            (body.countryCode ?? existingProf.country_code).toUpperCase(),
            body.emailAlertsEnabled === undefined ? existingProf.email_alerts_enabled : body.emailAlertsEnabled ? 1 : 0,
            body.smsAlertsEnabled === undefined ? existingProf.sms_alerts_enabled : body.smsAlertsEnabled ? 1 : 0,
            now,
            req.user!.userId,
          ]
        );
      }
      await recordAudit(
        {
          tenantId: req.user!.tenantId,
          actorUserId: req.user!.userId,
          actorRole: req.user!.role,
          action: 'PROFILE_UPDATED',
          resourceType: 'customer_profile',
          resourceId: req.user!.userId,
          outcome: 'SUCCESS',
          correlationId: req.requestId,
          details: { fields: Object.keys(body) },
        },
        tx
      );
    });
    sendSuccess(req, res, { updated: true });
  })
);

// List wallets for current user (or all wallets for ops roles via ?scope=all)
accountsRouter.get(
  '/wallets',
  requireAuth,
  asyncHandler(async (req, res) => {
    const scope = req.query.scope;
    const isOps = OPS_ROLES.includes(req.user!.role);

    let rows: Array<Record<string, unknown>>;
    if (scope === 'all' && isOps) {
      rows = await db.query(
        `SELECT id, user_id, tenant_id, account_number, label, account_type, currency,
                posted_balance_cents, held_balance_cents,
                (posted_balance_cents - held_balance_cents) AS available_balance_cents,
                status, version, created_at, updated_at
         FROM accounts
         ORDER BY account_type, created_at ASC`
      );
    } else {
      rows = await db.query(
        `SELECT id, user_id, tenant_id, account_number, label, account_type, currency,
                posted_balance_cents, held_balance_cents,
                (posted_balance_cents - held_balance_cents) AS available_balance_cents,
                status, version, created_at, updated_at
         FROM accounts
         WHERE user_id = $1
         ORDER BY created_at ASC`,
        [req.user!.userId]
      );
    }

    sendSuccess(req, res, { wallets: rows });
  })
);

accountsRouter.post(
  '/wallets',
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = createWalletSchema.parse(req.body);
    const id = newId('acc');
    const now = new Date().toISOString();
    const accountNumber = `FC-${Math.floor(1000 + Math.random() * 9000)}-${Math.floor(1000 + Math.random() * 9000)}-${body.currency}`;

    await db.execute(
      `INSERT INTO accounts (id, user_id, tenant_id, account_number, label, account_type, currency, posted_balance_cents, held_balance_cents, allow_negative, status, version, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,'ASSET_WALLET',$6,0,0,0,'ACTIVE',1,$7,$8)`,
      [id, req.user!.userId, req.user!.tenantId, accountNumber, body.label.trim(), body.currency, now, now]
    );
    await recordAudit({
      tenantId: req.user!.tenantId,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'WALLET_CREATED',
      resourceType: 'account',
      resourceId: id,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
      details: { currency: body.currency },
    });

    sendSuccess(
      req,
      res,
      {
        id,
        account_number: accountNumber,
        label: body.label.trim(),
        currency: body.currency,
        posted_balance_cents: 0,
        held_balance_cents: 0,
        available_balance_cents: 0,
        status: 'ACTIVE',
      },
      201
    );
  })
);

// Freeze/unfreeze wallet — sensitive action requiring finance/admin role + MFA step-up
accountsRouter.patch(
  '/wallets/:id/status',
  requireAuth,
  requireRoles(...FINANCE_ROLES),
  requireStepUpMfa,
  asyncHandler(async (req, res) => {
    const body = z.object({ status: z.enum(['ACTIVE', 'FROZEN']), reason: z.string().min(5).max(300) }).parse(req.body);
    const acc = await db.queryOne<{ id: string; status: string; tenant_id: string }>(
      'SELECT id, status, tenant_id FROM accounts WHERE id = $1',
      [req.params.id]
    );
    if (!acc) throw new AppError(404, 'NOT_FOUND', 'Wallet account not found');

    await db.execute(
      'UPDATE accounts SET status = $1, version = version + 1, updated_at = $2 WHERE id = $3',
      [body.status, new Date().toISOString(), acc.id]
    );
    await recordAudit({
      tenantId: acc.tenant_id,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'WALLET_STATUS_CHANGED',
      resourceType: 'account',
      resourceId: acc.id,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
      details: { from: acc.status, to: body.status, reason: body.reason },
    });

    sendSuccess(req, res, { id: acc.id, status: body.status });
  })
);

// Beneficiaries
accountsRouter.get(
  '/beneficiaries',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.query(
      `SELECT id, nickname, recipient_name, target_account_id, target_account_number, currency, bank_code, status, created_at
       FROM beneficiaries
       WHERE user_id = $1 AND status != 'REMOVED'
       ORDER BY created_at DESC`,
      [req.user!.userId]
    );
    sendSuccess(req, res, { beneficiaries: rows });
  })
);

accountsRouter.post(
  '/beneficiaries',
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = createBeneficiarySchema.parse(req.body);
    const targetAcc = await db.queryOne<{ id: string; currency: string; status: string }>(
      'SELECT id, currency, status FROM accounts WHERE account_number = $1',
      [body.targetAccountNumber.trim()]
    );
    if (targetAcc && targetAcc.currency !== body.currency) {
      throw new AppError(400, 'CURRENCY_MISMATCH', 'Beneficiary currency must match target account currency');
    }

    const id = newId('ben');
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO beneficiaries (id, user_id, tenant_id, nickname, recipient_name, target_account_id, target_account_number, currency, bank_code, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'VERIFIED',$10)`,
      [
        id,
        req.user!.userId,
        req.user!.tenantId,
        body.nickname.trim(),
        body.recipientName.trim(),
        targetAcc?.id ?? null,
        body.targetAccountNumber.trim(),
        body.currency,
        body.bankCode,
        now,
      ]
    );
    await recordAudit({
      tenantId: req.user!.tenantId,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'BENEFICIARY_ADDED',
      resourceType: 'beneficiary',
      resourceId: id,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
    });
    sendSuccess(
      req,
      res,
      {
        id,
        nickname: body.nickname.trim(),
        recipient_name: body.recipientName.trim(),
        target_account_id: targetAcc?.id ?? null,
        target_account_number: body.targetAccountNumber.trim(),
        currency: body.currency,
        status: 'VERIFIED',
      },
      201
    );
  })
);

accountsRouter.delete(
  '/beneficiaries/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const ben = await db.queryOne<{ id: string; user_id: string }>(
      'SELECT id, user_id FROM beneficiaries WHERE id = $1',
      [req.params.id]
    );
    if (!ben) throw new AppError(404, 'NOT_FOUND', 'Beneficiary not found');
    if (ben.user_id !== req.user!.userId && !OPS_ROLES.includes(req.user!.role)) {
      throw new AppError(403, 'FORBIDDEN', 'Cannot remove another user beneficiary');
    }
    await db.execute("UPDATE beneficiaries SET status = 'REMOVED' WHERE id = $1", [ben.id]);
    sendSuccess(req, res, { id: ben.id, status: 'REMOVED' });
  })
);

// Statements (ledger entry breakdown for a wallet with optional CSV export)
accountsRouter.get(
  '/statements/:walletId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const acc = await db.queryOne<{
      id: string;
      user_id: string;
      label: string;
      account_number: string;
      currency: string;
      posted_balance_cents: number;
      held_balance_cents: number;
    }>('SELECT id, user_id, label, account_number, currency, posted_balance_cents, held_balance_cents FROM accounts WHERE id = $1', [
      req.params.walletId,
    ]);
    if (!acc) throw new AppError(404, 'NOT_FOUND', 'Wallet not found');
    if (acc.user_id !== req.user!.userId && !OPS_ROLES.includes(req.user!.role)) {
      throw new AppError(403, 'FORBIDDEN', 'Not authorized to view this statement');
    }

    const entries = await db.query<{
      id: string;
      transaction_id: string;
      direction: string;
      amount_cents: number;
      currency: string;
      balance_after_cents: number;
      entry_memo: string;
      created_at: string;
      tx_type: string;
      tx_status: string;
    }>(
      `SELECT le.id, le.transaction_id, le.direction, le.amount_cents, le.currency,
              le.balance_after_cents, le.entry_memo, le.created_at,
              t.tx_type, t.status AS tx_status
       FROM ledger_entries le
       JOIN transactions t ON t.id = le.transaction_id
       WHERE le.account_id = $1
       ORDER BY le.created_at DESC
       LIMIT 200`,
      [acc.id]
    );

    if (req.query.format === 'csv') {
      const header = 'entry_id,transaction_id,date,type,status,direction,amount_cents,currency,balance_after_cents,memo';
      const lines = entries.map((e) =>
        [
          e.id,
          e.transaction_id,
          e.created_at,
          e.tx_type,
          e.tx_status,
          e.direction,
          e.amount_cents,
          e.currency,
          e.balance_after_cents,
          `"${String(e.entry_memo).replace(/"/g, '""')}"`,
        ].join(',')
      );
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="fincore-statement-${acc.id}.csv"`);
      res.send([header, ...lines].join('\n'));
      return;
    }

    const totalDebitsCents = entries
      .filter((e) => e.direction === 'DEBIT')
      .reduce((s, e) => s + Number(e.amount_cents), 0);
    const totalCreditsCents = entries
      .filter((e) => e.direction === 'CREDIT')
      .reduce((s, e) => s + Number(e.amount_cents), 0);

    sendSuccess(req, res, {
      account: acc,
      summary: {
        entryCount: entries.length,
        totalDebitsCents,
        totalCreditsCents,
        closingPostedBalanceCents: Number(acc.posted_balance_cents),
        heldBalanceCents: Number(acc.held_balance_cents),
        availableBalanceCents: Number(acc.posted_balance_cents) - Number(acc.held_balance_cents),
      },
      entries,
    });
  })
);
