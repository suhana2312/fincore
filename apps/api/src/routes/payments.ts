import { Router } from 'express';
import { z } from 'zod';
import { ALLOWED_DISPUTE_TRANSITIONS, FINANCE_ROLES, OPS_ROLES, type DisputeStatus } from '@fincore/contracts';
import { config } from '../config';
import { db } from '../db/database';
import { computePaymentIntentFeeCents, hmacSha256Hex, newId, safeEqualHex, stableRequestHash } from '../lib/crypto';
import { AppError, metrics } from '../lib/observability';
import { asyncHandler, requireAuth, requireRoles, sendSuccess } from '../middleware';
import {
  checkIdempotency,
  postBalancedTransaction,
  saveIdempotency,
} from '../services/ledger';
import { enqueueJob, recordAudit, recordSandboxNotification } from '../services/audit';

export const paymentsRouter = Router();

const paymentIntentSchema = z.object({
  walletAccountId: z.string().min(1),
  amountCents: z.number().int().positive().max(10_000_000),
  currency: z.enum(['USD', 'EUR', 'GBP', 'INR']),
  merchantName: z.string().min(2).max(100),
  description: z.string().min(2).max(200),
});

const refundSchema = z.object({
  amountCents: z.number().int().positive().optional(),
  reason: z.string().min(3).max(240),
});

const disputeSchema = z.object({
  transactionId: z.string().min(1),
  reason: z.enum(['UNAUTHORIZED', 'DUPLICATE_CHARGE', 'AMOUNT_ERROR', 'SERVICE_NOT_RECEIVED', 'OTHER']),
  description: z.string().min(10).max(500),
});

// Create & optionally confirm Payment Intent (simulated provider test mode)
paymentsRouter.post(
  '/payment-intents',
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = paymentIntentSchema.parse(req.body);
    const idempotencyKey = req.header('idempotency-key')?.trim() || undefined;
    const reqHash = stableRequestHash(body);

    const outcome = await db.withTransaction(async (tx) => {
      if (idempotencyKey) {
        const hit = await checkIdempotency(tx, `pi:${req.user!.userId}:${idempotencyKey}`, reqHash);
        if (hit) return { statusCode: hit.statusCode, replayed: true, body: hit.response };
      }

      const wallet = await tx.queryOne<{ id: string; user_id: string | null; tenant_id: string; currency: string; status: string }>(
        'SELECT id, user_id, tenant_id, currency, status FROM accounts WHERE id = $1',
        [body.walletAccountId]
      );
      if (!wallet) throw new AppError(404, 'NOT_FOUND', 'Wallet not found');
      if (wallet.user_id !== req.user!.userId && !FINANCE_ROLES.includes(req.user!.role)) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot initiate payment from another user wallet');
      }
      if (wallet.currency !== body.currency) {
        throw new AppError(400, 'CURRENCY_MISMATCH', 'Currency mismatch between wallet and payment intent');
      }

      const id = newId('pi');
      const providerIntentId = `pi_prov_${newId('mock').slice(5)}`;
      const feeCents = computePaymentIntentFeeCents(body.amountCents);
      const now = new Date().toISOString();

      await tx.execute(
        `INSERT INTO payment_intents
          (id, tenant_id, user_id, wallet_account_id, provider_intent_id, amount_cents, refunded_cents, fee_cents,
           currency, status, merchant_name, description, idempotency_key, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,'REQUIRES_CONFIRMATION',$9,$10,$11,$12,$13)`,
        [
          id,
          wallet.tenant_id,
          req.user!.userId,
          wallet.id,
          providerIntentId,
          body.amountCents,
          feeCents,
          body.currency,
          body.merchantName.trim(),
          body.description.trim(),
          idempotencyKey ?? null,
          now,
          now,
        ]
      );

      const resBody = {
        id,
        providerIntentId,
        amountCents: body.amountCents,
        feeCents,
        currency: body.currency,
        status: 'REQUIRES_CONFIRMATION',
        merchantName: body.merchantName.trim(),
        description: body.description.trim(),
        simulated: true,
      };
      if (idempotencyKey) {
        await saveIdempotency(tx, {
          scopeKey: `pi:${req.user!.userId}:${idempotencyKey}`,
          userId: req.user!.userId,
          endpoint: 'POST /api/v1/payment-intents',
          requestHash: reqHash,
          statusCode: 201,
          response: resBody,
        });
      }
      return { statusCode: 201, replayed: false, body: resBody };
    });

    sendSuccess(req, res, outcome.body, outcome.statusCode, { idempotentReplay: outcome.replayed });
  })
);

paymentsRouter.get(
  '/payment-intents',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isOps = OPS_ROLES.includes(req.user!.role);
    const rows = isOps
      ? await db.query('SELECT * FROM payment_intents ORDER BY created_at DESC LIMIT 100')
      : await db.query('SELECT * FROM payment_intents WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [
          req.user!.userId,
        ]);
    sendSuccess(req, res, { paymentIntents: rows });
  })
);

paymentsRouter.post(
  '/payment-intents/:id/confirm',
  requireAuth,
  asyncHandler(async (req, res) => {
    const simulateFailure = req.body?.simulateFailure === true;
    const outcome = await db.withTransaction(async (tx) => {
      const pi = await tx.queryOne<{
        id: string;
        tenant_id: string;
        user_id: string;
        wallet_account_id: string;
        provider_intent_id: string;
        amount_cents: number;
        fee_cents: number;
        currency: 'USD' | 'EUR' | 'GBP' | 'INR';
        status: string;
        merchant_name: string;
        description: string;
      }>('SELECT * FROM payment_intents WHERE id = $1', [req.params.id]);
      if (!pi) throw new AppError(404, 'NOT_FOUND', 'Payment intent not found');
      if (pi.user_id !== req.user!.userId && !FINANCE_ROLES.includes(req.user!.role)) {
        throw new AppError(403, 'FORBIDDEN', 'Not authorized to confirm this payment intent');
      }
      if (pi.status === 'SUCCEEDED') {
        return { ...pi, replayed: true };
      }
      if (pi.status !== 'REQUIRES_CONFIRMATION') {
        throw new AppError(409, 'INVALID_STATE_TRANSITION', `Cannot confirm intent in status '${pi.status}'`);
      }

      const now = new Date().toISOString();
      if (simulateFailure) {
        await tx.execute(
          "UPDATE payment_intents SET status = 'FAILED', failure_reason = 'Simulated provider decline', updated_at = $1 WHERE id = $2",
          [now, pi.id]
        );
        return { id: pi.id, status: 'FAILED', failureReason: 'Simulated provider decline' };
      }

      const clearingAcc = pi.currency === 'EUR' ? 'acc_sys_fund_eur' : 'acc_sys_clr_usd';
      const posted = await postBalancedTransaction(tx, {
        tenantId: pi.tenant_id,
        initiatedByUserId: req.user!.userId,
        txType: 'PAYMENT_INTENT',
        status: 'SETTLED',
        currency: pi.currency,
        amountCents: Number(pi.amount_cents),
        feeCents: Number(pi.fee_cents),
        description: `${pi.merchant_name}: ${pi.description}`,
        providerEventId: pi.provider_intent_id,
        correlationId: req.requestId,
        legs: [
          { accountId: pi.wallet_account_id, direction: 'DEBIT', amountCents: Number(pi.amount_cents), memo: `Payment to ${pi.merchant_name}` },
          { accountId: clearingAcc, direction: 'CREDIT', amountCents: Number(pi.amount_cents), memo: `Provider clearing ${pi.provider_intent_id}` },
        ],
      });

      await tx.execute(
        "UPDATE payment_intents SET status = 'SUCCEEDED', transaction_id = $1, updated_at = $2 WHERE id = $3",
        [posted.transactionId, now, pi.id]
      );
      await tx.execute(
        `INSERT INTO settlements (id, batch_ref, provider_settlement_id, transaction_id, currency, gross_cents, fee_cents, net_cents, status, settled_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'SETTLED',$9,$10)`,
        [
          newId('stl'),
          `BATCH-${now.slice(0, 10)}`,
          `pstl_${pi.id}`,
          posted.transactionId,
          pi.currency,
          Number(pi.amount_cents),
          Number(pi.fee_cents),
          Number(pi.amount_cents) - Number(pi.fee_cents),
          now,
          now,
        ]
      );

      await recordAudit(
        {
          tenantId: pi.tenant_id,
          actorUserId: req.user!.userId,
          actorRole: req.user!.role,
          action: 'PAYMENT_INTENT_CONFIRMED',
          resourceType: 'payment_intent',
          resourceId: pi.id,
          outcome: 'SUCCESS',
          correlationId: req.requestId,
          details: { transactionId: posted.transactionId, amountCents: Number(pi.amount_cents) },
        },
        tx
      );
      await recordSandboxNotification(
        {
          userId: pi.user_id,
          channel: 'EMAIL',
          recipient: req.user!.email,
          subject: `Simulated Payment Confirmed — ${pi.merchant_name}`,
          body: `Payment intent ${pi.id} settled for ${(Number(pi.amount_cents) / 100).toFixed(2)} ${pi.currency}.`,
          correlationId: req.requestId,
        },
        tx
      );

      return { id: pi.id, status: 'SUCCEEDED', transactionId: posted.transactionId };
    });

    sendSuccess(req, res, outcome);
  })
);

// Refund (full or partial) — requires finance/admin + step-up MFA
paymentsRouter.post(
  '/payment-intents/:id/refund',
  requireAuth,
  requireRoles(...FINANCE_ROLES),
  asyncHandler(async (req, res) => {
    if (!req.user!.stepupValid) {
      throw new AppError(403, 'STEPUP_REQUIRED', 'Refunds require recent MFA confirmation');
    }
    const body = refundSchema.parse(req.body);
    const result = await db.withTransaction(async (tx) => {
      const pi = await tx.queryOne<{
        id: string;
        tenant_id: string;
        wallet_account_id: string;
        transaction_id: string | null;
        amount_cents: number;
        refunded_cents: number;
        currency: 'USD' | 'EUR' | 'GBP' | 'INR';
        status: string;
        merchant_name: string;
      }>('SELECT * FROM payment_intents WHERE id = $1', [req.params.id]);
      if (!pi) throw new AppError(404, 'NOT_FOUND', 'Payment intent not found');
      if (!['SUCCEEDED', 'PARTIALLY_REFUNDED'].includes(pi.status)) {
        throw new AppError(409, 'INVALID_STATE_TRANSITION', `Cannot refund intent in status '${pi.status}'`);
      }

      const remaining = Number(pi.amount_cents) - Number(pi.refunded_cents);
      const refundAmount = body.amountCents ?? remaining;
      if (refundAmount > remaining) {
        throw new AppError(400, 'VALIDATION_ERROR', `Refund exceeds remaining refundable amount (${remaining} cents)`);
      }

      const clearingAcc = pi.currency === 'EUR' ? 'acc_sys_fund_eur' : 'acc_sys_clr_usd';
      const posted = await postBalancedTransaction(tx, {
        tenantId: pi.tenant_id,
        initiatedByUserId: req.user!.userId,
        txType: 'REFUND',
        status: 'SETTLED',
        currency: pi.currency,
        amountCents: refundAmount,
        description: `Refund for ${pi.merchant_name}: ${body.reason}`,
        parentTransactionId: pi.transaction_id,
        correlationId: req.requestId,
        legs: [
          { accountId: clearingAcc, direction: 'DEBIT', amountCents: refundAmount, memo: `Refund clearing ${pi.id}` },
          { accountId: pi.wallet_account_id, direction: 'CREDIT', amountCents: refundAmount, memo: `Refund credit: ${body.reason}` },
        ],
      });

      const nextRefunded = Number(pi.refunded_cents) + refundAmount;
      const nextStatus = nextRefunded === Number(pi.amount_cents) ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
      await tx.execute(
        'UPDATE payment_intents SET refunded_cents = $1, status = $2, updated_at = $3 WHERE id = $4',
        [nextRefunded, nextStatus, new Date().toISOString(), pi.id]
      );
      if (pi.transaction_id) {
        await tx.execute(
          `INSERT INTO refunds
            (id, kind, tenant_id, payment_intent_id, original_transaction_id, refund_transaction_id, amount_cents, currency, reason, status, approved_by_user_id, correlation_id, created_at)
           VALUES ($1,'REFUND',$2,$3,$4,$5,$6,$7,$8,'SETTLED',$9,$10,$11)`,
          [
            newId('rfd'),
            pi.tenant_id,
            pi.id,
            pi.transaction_id,
            posted.transactionId,
            refundAmount,
            pi.currency,
            body.reason,
            req.user!.userId,
            req.requestId,
            new Date().toISOString(),
          ]
        );
      }
      await recordAudit(
        {
          tenantId: pi.tenant_id,
          actorUserId: req.user!.userId,
          actorRole: req.user!.role,
          action: 'PAYMENT_REFUNDED',
          resourceType: 'payment_intent',
          resourceId: pi.id,
          outcome: 'SUCCESS',
          correlationId: req.requestId,
          details: { refundTransactionId: posted.transactionId, refundAmount, nextStatus },
        },
        tx
      );
      return { id: pi.id, status: nextStatus, refundedCents: nextRefunded, refundTransactionId: posted.transactionId };
    });

    sendSuccess(req, res, result, 201);
  })
);

// Disputes
paymentsRouter.get(
  '/disputes',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isOps = OPS_ROLES.includes(req.user!.role);
    const rows = isOps
      ? await db.query('SELECT * FROM disputes ORDER BY created_at DESC LIMIT 100')
      : await db.query('SELECT * FROM disputes WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [
          req.user!.userId,
        ]);
    sendSuccess(req, res, { disputes: rows });
  })
);

paymentsRouter.post(
  '/disputes',
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = disputeSchema.parse(req.body);
    const txRow = await db.queryOne<{
      id: string;
      tenant_id: string;
      amount_cents: number;
      currency: string;
      status: string;
    }>('SELECT id, tenant_id, amount_cents, currency, status FROM transactions WHERE id = $1', [
      body.transactionId,
    ]);
    if (!txRow) throw new AppError(404, 'NOT_FOUND', 'Transaction not found');
    if (txRow.tenant_id !== req.user!.tenantId && !OPS_ROLES.includes(req.user!.role)) {
      throw new AppError(403, 'FORBIDDEN', 'Cannot dispute another tenant transaction');
    }
    if (txRow.status !== 'SETTLED') {
      throw new AppError(409, 'INVALID_STATE_TRANSITION', 'Only SETTLED transactions can be disputed');
    }

    const id = newId('dsp');
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO disputes (id, tenant_id, user_id, transaction_id, amount_cents, currency, reason, description, status, evidence_json, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'OPEN','[]',$9,$10)`,
      [id, txRow.tenant_id, req.user!.userId, txRow.id, Number(txRow.amount_cents), txRow.currency, body.reason, body.description, now, now]
    );
    await recordAudit({
      tenantId: txRow.tenant_id,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'DISPUTE_OPENED',
      resourceType: 'dispute',
      resourceId: id,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
      details: { transactionId: txRow.id, reason: body.reason },
    });
    sendSuccess(req, res, { id, status: 'OPEN', transactionId: txRow.id }, 201);
  })
);

paymentsRouter.patch(
  '/disputes/:id',
  requireAuth,
  requireRoles(...OPS_ROLES),
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        status: z.enum([
          'UNDER_REVIEW',
          'EVIDENCE_REQUIRED',
          'RESOLVED_FAVOR_CUSTOMER',
          'RESOLVED_FAVOR_MERCHANT',
          'CLOSED',
        ]),
        resolutionNote: z.string().max(400).optional(),
      })
      .parse(req.body);

    const existing = await db.queryOne<{ id: string; tenant_id: string; status: DisputeStatus }>(
      'SELECT id, tenant_id, status FROM disputes WHERE id = $1',
      [req.params.id]
    );
    if (!existing) throw new AppError(404, 'NOT_FOUND', 'Dispute not found');
    if (!ALLOWED_DISPUTE_TRANSITIONS[existing.status].includes(body.status)) {
      throw new AppError(
        409,
        'INVALID_STATE_TRANSITION',
        `Cannot transition dispute from '${existing.status}' to '${body.status}'`
      );
    }

    await db.execute(
      'UPDATE disputes SET status = $1, resolution_note = $2, resolved_by_user_id = $3, updated_at = $4 WHERE id = $5',
      [body.status, body.resolutionNote ?? null, req.user!.userId, new Date().toISOString(), existing.id]
    );
    await recordAudit({
      tenantId: existing.tenant_id,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'DISPUTE_UPDATED',
      resourceType: 'dispute',
      resourceId: existing.id,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
      details: { from: existing.status, to: body.status },
    });
    sendSuccess(req, res, { id: existing.id, status: body.status });
  })
);

// Signed Payment Provider Webhook Receiver (Assessment 08)
// Verifies HMAC-SHA256 over `${timestamp}.${rawBody}`, enforces replay window, deduplicates event_id in DB.
paymentsRouter.post(
  '/webhooks/provider',
  asyncHandler(async (req, res) => {
    metrics.webhookEventsTotal += 1;
    const signature = req.header('x-fincore-signature') || '';
    const timestamp = req.header('x-fincore-timestamp') || '';
    const rawBody = req.rawBody ?? JSON.stringify(req.body);

    if (!signature || !timestamp) {
      metrics.webhookSignatureRejections += 1;
      throw new AppError(401, 'WEBHOOK_SIGNATURE_INVALID', 'Missing webhook signature or timestamp header');
    }

    const tsNum = Number.parseInt(timestamp, 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > config.webhookReplayWindowSeconds) {
      metrics.webhookSignatureRejections += 1;
      await db.execute(
        `INSERT INTO webhook_events (id, provider, event_id, event_type, signature_valid, payload_json, processing_status, error_message, correlation_id, received_at)
         VALUES ($1,'sandbox_mock',$2,'unknown',0,$3,'REJECTED_REPLAY','Timestamp outside replay window',$4,$5)`,
        [newId('whk'), `replay_${newId('evt')}`, rawBody, req.requestId, new Date().toISOString()]
      );
      throw new AppError(401, 'WEBHOOK_REPLAY_DETECTED', 'Webhook timestamp is outside allowed replay window');
    }

    const expected = hmacSha256Hex(config.webhookSigningSecret, `${timestamp}.${rawBody}`);
    const provided = signature.replace(/^sha256=/, '');
    if (!safeEqualHex(expected, provided)) {
      metrics.webhookSignatureRejections += 1;
      await db.execute(
        `INSERT INTO webhook_events (id, provider, event_id, event_type, signature_valid, payload_json, processing_status, error_message, correlation_id, received_at)
         VALUES ($1,'sandbox_mock',$2,'unknown',0,$3,'REJECTED_SIGNATURE','Invalid HMAC-SHA256 signature',$4,$5)`,
        [newId('whk'), `badsig_${newId('evt')}`, rawBody.slice(0, 1000), req.requestId, new Date().toISOString()]
      );
      throw new AppError(401, 'WEBHOOK_SIGNATURE_INVALID', 'Invalid webhook HMAC signature');
    }

    const eventSchema = z.object({
      eventId: z.string().min(4).max(100),
      eventType: z.enum(['payment.settled', 'payment.failed', 'settlement.mismatched', 'deposit.confirmed']),
      data: z.object({
        walletAccountId: z.string().optional(),
        transactionId: z.string().optional(),
        amountCents: z.number().int().positive(),
        currency: z.enum(['USD', 'EUR', 'GBP', 'INR']).default('USD'),
        providerSettlementId: z.string().optional(),
        reason: z.string().optional(),
      }),
    });
    const event = eventSchema.parse(req.body);
    const now = new Date().toISOString();

    // Atomic deduplication via UNIQUE(event_id)
    const result = await db.withTransaction(async (tx) => {
      const existing = await tx.queryOne<{ id: string; processing_status: string }>(
        'SELECT id, processing_status FROM webhook_events WHERE event_id = $1',
        [event.eventId]
      );
      if (existing) {
        metrics.webhookDuplicatesBlocked += 1;
        return { duplicate: true, eventId: event.eventId, status: 'DUPLICATE_IGNORED' };
      }

      const whkId = newId('whk');
      await tx.execute(
        `INSERT INTO webhook_events (id, provider, event_id, event_type, signature_valid, payload_json, processing_status, correlation_id, received_at)
         VALUES ($1,'sandbox_mock',$2,$3,1,$4,'RECEIVED',$5,$6)`,
        [whkId, event.eventId, event.eventType, rawBody, req.requestId, now]
      );

      if (event.eventType === 'deposit.confirmed' && event.data.walletAccountId) {
        const fundingId = event.data.currency === 'EUR' ? 'acc_sys_fund_eur' : 'acc_sys_fund_usd';
        const wallet = await tx.queryOne<{ tenant_id: string }>('SELECT tenant_id FROM accounts WHERE id = $1', [
          event.data.walletAccountId,
        ]);
        if (wallet) {
          await postBalancedTransaction(tx, {
            tenantId: wallet.tenant_id,
            initiatedByUserId: null,
            txType: 'DEPOSIT',
            status: 'SETTLED',
            currency: event.data.currency,
            amountCents: event.data.amountCents,
            description: `Webhook-confirmed deposit (${event.eventId})`,
            providerEventId: event.eventId,
            correlationId: req.requestId,
            legs: [
              { accountId: fundingId, direction: 'DEBIT', amountCents: event.data.amountCents, memo: `Provider deposit ${event.eventId}` },
              { accountId: event.data.walletAccountId, direction: 'CREDIT', amountCents: event.data.amountCents, memo: `Provider deposit credit ${event.eventId}` },
            ],
          });
        }
      } else if (event.eventType === 'settlement.mismatched') {
        await tx.execute(
          `INSERT INTO reconciliation_records (id, run_id, provider_event_id, transaction_id, currency, internal_cents, provider_cents, discrepancy_cents, status, note, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'AMOUNT_MISMATCH',$9,$10)`,
          [
            newId('rec'),
            `whk_${now.slice(0, 10)}`,
            event.eventId,
            event.data.transactionId ?? null,
            event.data.currency,
            event.data.amountCents + 100,
            event.data.amountCents,
            100,
            event.data.reason ?? 'Simulated webhook settlement mismatch',
            now,
          ]
        );
      } else if (event.eventType === 'payment.failed') {
        await enqueueJob(
          'reconcile_failed_settlement',
          { eventId: event.eventId, transactionId: event.data.transactionId, amountCents: event.data.amountCents },
          `job_${event.eventId}`,
          tx
        );
      }

      await tx.execute(
        "UPDATE webhook_events SET processing_status = 'PROCESSED', processed_at = $1 WHERE id = $2",
        [now, whkId]
      );
      return { duplicate: false, eventId: event.eventId, status: 'PROCESSED' };
    });

    sendSuccess(req, res, result, 200);
  })
);
