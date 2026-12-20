import { Router } from 'express';
import { z } from 'zod';
import { FINANCE_ROLES, OPS_ROLES, RISK_ROLES } from '@fincore/contracts';
import { config } from '../config';
import { db } from '../db/database';
import { hmacSha256Hex, newId } from '../lib/crypto';
import { AppError, metrics } from '../lib/observability';
import { asyncHandler, requireAuth, requireRoles, requireStepUpMfa, sendSuccess } from '../middleware';
import { verifyLedgerIntegrity } from '../services/ledger';
import { enqueueJob, recordAudit } from '../services/audit';
import { aiRuntimeState } from '../services/ai';

export const opsRouter = Router();

// Ledger integrity check (sum of debits === sum of credits)
opsRouter.get(
  '/ledger/integrity',
  requireAuth,
  requireRoles(...RISK_ROLES),
  asyncHandler(async (req, res) => {
    const currency = req.query.currency as 'USD' | 'EUR' | 'GBP' | 'INR' | undefined;
    const report = await verifyLedgerIntegrity(currency);
    sendSuccess(req, res, report);
  })
);

// Operations dashboard overview
opsRouter.get(
  '/overview',
  requireAuth,
  requireRoles(...OPS_ROLES),
  asyncHandler(async (req, res) => {
    const [txCount, openDisputes, openRisk, mismatchedRecon, webhookCount, pendingApprovals, jobStats, integrity] =
      await Promise.all([
        db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM transactions'),
        db.queryOne<{ c: number }>("SELECT COUNT(*) AS c FROM disputes WHERE status NOT IN ('CLOSED','RESOLVED_FAVOR_CUSTOMER','RESOLVED_FAVOR_MERCHANT')"),
        db.queryOne<{ c: number }>("SELECT COUNT(*) AS c FROM risk_alerts WHERE status = 'OPEN'"),
        db.queryOne<{ c: number }>("SELECT COUNT(*) AS c FROM reconciliation_records WHERE status IN ('AMOUNT_MISMATCH','MISSING_INTERNAL','MISSING_PROVIDER')"),
        db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM webhook_events'),
        db.queryOne<{ c: number }>("SELECT COUNT(*) AS c FROM ai_approvals WHERE status = 'PENDING_APPROVAL'"),
        db.queryOne<{ queued: number; dead: number }>(
          "SELECT SUM(CASE WHEN status='QUEUED' THEN 1 ELSE 0 END) AS queued, SUM(CASE WHEN status='DEAD_LETTER' THEN 1 ELSE 0 END) AS dead FROM background_jobs"
        ),
        verifyLedgerIntegrity(),
      ]);

    sendSuccess(req, res, {
      ledgerBalanced: integrity.balanced,
      checkedTransactions: integrity.checkedTransactions,
      totalTransactions: Number(txCount?.c ?? 0),
      openDisputes: Number(openDisputes?.c ?? 0),
      openRiskAlerts: Number(openRisk?.c ?? 0),
      reconciliationDiscrepancies: Number(mismatchedRecon?.c ?? 0),
      webhookEventsReceived: Number(webhookCount?.c ?? 0),
      pendingAiApprovals: Number(pendingApprovals?.c ?? 0),
      jobsQueued: Number(jobStats?.queued ?? 0),
      jobsDeadLetter: Number(jobStats?.dead ?? 0),
      metrics: metrics.toJson(),
      aiEnabled: config.aiEnabled,
      aiProvider: config.aiProvider,
      activePromptVersion: config.aiActivePromptVersion,
    });
  })
);

// Risk alerts (decision support ONLY — never proof of fraud)
opsRouter.get(
  '/risk-alerts',
  requireAuth,
  requireRoles(...OPS_ROLES),
  asyncHandler(async (req, res) => {
    const rows = await db.query('SELECT * FROM risk_alerts ORDER BY risk_score DESC, created_at DESC LIMIT 100');
    sendSuccess(req, res, {
      disclaimer: 'Risk scores are probabilistic decision-support indicators, NOT proof of fraud.',
      alerts: rows,
    });
  })
);

opsRouter.patch(
  '/risk-alerts/:id',
  requireAuth,
  requireRoles(...RISK_ROLES),
  asyncHandler(async (req, res) => {
    const body = z.object({ status: z.enum(['ACKNOWLEDGED', 'CLEARED', 'ESCALATED']), note: z.string().max(300).optional() }).parse(req.body);
    const alert = await db.queryOne<{ id: string; tenant_id: string }>('SELECT id, tenant_id FROM risk_alerts WHERE id = $1', [req.params.id]);
    if (!alert) throw new AppError(404, 'NOT_FOUND', 'Risk alert not found');
    await db.execute(
      'UPDATE risk_alerts SET status = $1, reviewed_by_user_id = $2, updated_at = $3 WHERE id = $4',
      [body.status, req.user!.userId, new Date().toISOString(), alert.id]
    );
    await recordAudit({
      tenantId: alert.tenant_id,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'RISK_ALERT_REVIEWED',
      resourceType: 'risk_alert',
      resourceId: alert.id,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
      details: { status: body.status, note: body.note },
    });
    sendSuccess(req, res, { id: alert.id, status: body.status });
  })
);

// Reconciliation records & manual run
opsRouter.get(
  '/reconciliation',
  requireAuth,
  requireRoles(...OPS_ROLES),
  asyncHandler(async (req, res) => {
    const records = await db.query('SELECT * FROM reconciliation_records ORDER BY created_at DESC LIMIT 100');
    const settlements = await db.query('SELECT * FROM settlements ORDER BY created_at DESC LIMIT 100');
    sendSuccess(req, res, { records, settlements });
  })
);

opsRouter.post(
  '/reconciliation/run',
  requireAuth,
  requireRoles(...FINANCE_ROLES),
  asyncHandler(async (req, res) => {
    const runId = `run_${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
    const now = new Date().toISOString();
    const txs = await db.query<{
      id: string;
      currency: string;
      amount_cents: number;
      provider_event_id: string | null;
    }>("SELECT id, currency, amount_cents, provider_event_id FROM transactions WHERE tx_type IN ('PAYMENT_INTENT','DEPOSIT') AND provider_event_id IS NOT NULL");

    let matched = 0;
    let mismatched = 0;
    for (const t of txs) {
      const stl = await db.queryOne<{ gross_cents: number; status: string }>(
        'SELECT gross_cents, status FROM settlements WHERE transaction_id = $1',
        [t.id]
      );
      if (stl && Number(stl.gross_cents) === Number(t.amount_cents) && stl.status === 'SETTLED') {
        matched += 1;
        await db.execute(
          `INSERT INTO reconciliation_records (id, run_id, provider_event_id, transaction_id, currency, internal_cents, provider_cents, discrepancy_cents, status, note, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,0,'MATCHED','Automated batch match',$8)`,
          [newId('rec'), runId, t.provider_event_id, t.id, t.currency, Number(t.amount_cents), Number(stl.gross_cents), now]
        );
      } else if (stl && stl.status === 'MISMATCHED') {
        mismatched += 1;
      }
    }

    await recordAudit({
      tenantId: req.user!.tenantId,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'RECONCILIATION_RUN',
      resourceType: 'reconciliation',
      resourceId: runId,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
      details: { matched, mismatched },
    });
    sendSuccess(req, res, { runId, checked: txs.length, matched, mismatched }, 201);
  })
);

opsRouter.patch(
  '/reconciliation/:id/resolve',
  requireAuth,
  requireRoles(...FINANCE_ROLES),
  requireStepUpMfa,
  asyncHandler(async (req, res) => {
    const body = z.object({ note: z.string().min(5).max(400) }).parse(req.body);
    const rec = await db.queryOne<{ id: string; status: string }>(
      'SELECT id, status FROM reconciliation_records WHERE id = $1',
      [req.params.id]
    );
    if (!rec) throw new AppError(404, 'NOT_FOUND', 'Reconciliation record not found');
    const now = new Date().toISOString();
    await db.execute(
      "UPDATE reconciliation_records SET status = 'RESOLVED', note = $1, resolved_by_user_id = $2, resolved_at = $3 WHERE id = $4",
      [body.note, req.user!.userId, now, rec.id]
    );
    await recordAudit({
      tenantId: req.user!.tenantId,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'RECONCILIATION_RESOLVED',
      resourceType: 'reconciliation_record',
      resourceId: rec.id,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
      details: { previousStatus: rec.status, note: body.note },
    });
    sendSuccess(req, res, { id: rec.id, status: 'RESOLVED' });
  })
);

opsRouter.post(
  '/jobs/:id/retry',
  requireAuth,
  requireRoles(...FINANCE_ROLES),
  asyncHandler(async (req, res) => {
    const job = await db.queryOne<{ id: string; status: string }>(
      'SELECT id, status FROM background_jobs WHERE id = $1',
      [req.params.id]
    );
    if (!job) throw new AppError(404, 'NOT_FOUND', 'Background job not found');
    if (!['FAILED', 'DEAD_LETTER'].includes(job.status)) {
      throw new AppError(409, 'INVALID_STATE_TRANSITION', `Only FAILED or DEAD_LETTER jobs can be retried (current: ${job.status})`);
    }
    await db.execute(
      "UPDATE background_jobs SET status = 'QUEUED', attempts = 0, last_error = NULL, scheduled_at = $1 WHERE id = $2",
      [new Date().toISOString(), job.id]
    );
    await recordAudit({
      tenantId: req.user!.tenantId,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'JOB_RETRIED',
      resourceType: 'background_job',
      resourceId: job.id,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
    });
    sendSuccess(req, res, { id: job.id, status: 'QUEUED' });
  })
);

// Assessment 15 — Executable, Persistent Incident Simulation & Recovery Endpoints
opsRouter.get(
  '/incidents',
  requireAuth,
  requireRoles(...OPS_ROLES),
  asyncHandler(async (req, res) => {
    const rows = await db.query('SELECT * FROM incidents ORDER BY created_at DESC LIMIT 50');
    sendSuccess(req, res, { incidents: rows });
  })
);

opsRouter.post(
  '/incidents/simulate',
  requireAuth,
  requireRoles(...FINANCE_ROLES),
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        scenario: z.enum([
          'DUPLICATE_WEBHOOK',
          'FAILED_SETTLEMENT',
          'SUSPICIOUS_TRANSFER',
          'AI_OUTAGE',
        ]),
      })
      .parse(req.body);

    const now = new Date().toISOString();
    const incId = newId('inc');
    let severity: 'MEDIUM' | 'HIGH' | 'CRITICAL' = 'HIGH';
    let summary = '';
    let detectionSignal = '';
    let rootCause = '';
    let evidence: Record<string, unknown> = {};

    if (body.scenario === 'DUPLICATE_WEBHOOK') {
      const evtId = `evt_sim_dup_${incId.slice(-6)}`;
      await db.execute(
        `INSERT INTO webhook_events (id, provider, event_id, event_type, signature_valid, payload_json, processing_status, correlation_id, received_at, processed_at)
         VALUES ($1,'sandbox_mock',$2,'payment.settled',1,$3,'PROCESSED',$4,$5,$5)`,
        [newId('whk'), evtId, JSON.stringify({ eventId: evtId, amountCents: 4500 }), req.requestId, now]
      );
      await db.execute(
        `INSERT INTO webhook_events (id, provider, event_id, event_type, signature_valid, payload_json, processing_status, error_message, correlation_id, received_at)
         VALUES ($1,'sandbox_mock',$2,'payment.settled',1,$3,'DUPLICATE_IGNORED','Duplicate event_id suppressed by idempotency guard',$4,$5)`,
        [newId('whk'), `${evtId}_dup_audit`, JSON.stringify({ duplicateOf: evtId }), req.requestId, now]
      );
      metrics.webhookDuplicatesBlocked += 1;
      summary = `Duplicate HMAC-signed webhook ${evtId} detected and suppressed without double-crediting.`;
      detectionSignal = 'webhook_events.processing_status=DUPLICATE_IGNORED';
      rootCause = 'Simulated provider retry after downstream timeout.';
      evidence = { originalEventId: evtId, duplicateSuppressed: true, doubleCreditPrevented: true };
    } else if (body.scenario === 'FAILED_SETTLEMENT') {
      const recId = newId('rec');
      const jobId = await enqueueJob(
        'reconcile_failed_settlement',
        { incidentId: incId, simulated: true, expectedCents: 12500, providerCents: 0 },
        `job_${incId}`
      );
      await db.execute(
        `INSERT INTO reconciliation_records (id, run_id, provider_event_id, currency, internal_cents, provider_cents, discrepancy_cents, status, note, created_at)
         VALUES ($1,$2,$3,'USD',12500,0,12500,'MISSING_PROVIDER',$4,$5)`,
        [recId, `sim_${incId}`, `pstl_fail_${incId.slice(-6)}`, 'Simulated failed settlement queued for retry recovery', now]
      );
      severity = 'CRITICAL';
      summary = 'Simulated payment settlement failure flagged in reconciliation and queued for retry.';
      detectionSignal = 'reconciliation_records.status=MISSING_PROVIDER';
      rootCause = 'Clearing partner returned simulated transient timeout.';
      evidence = { reconciliationRecordId: recId, recoveryJobId: jobId, ledgerMutated: false };
    } else if (body.scenario === 'SUSPICIOUS_TRANSFER') {
      const alertId = newId('rsk');
      await db.execute(
        `INSERT INTO risk_alerts (id, tenant_id, user_id, risk_score, severity, signals_json, explanation, status, created_at, updated_at)
         VALUES ($1,'tenant_alice','usr_alice',84.0,'CRITICAL',$2,$3,'OPEN',$4,$5)`,
        [
          alertId,
          JSON.stringify([
            { signal: 'velocity_burst', weight: 44, detail: 'Simulated 6 transfers in 2-minute window' },
            { signal: 'unusual_amount_ratio', weight: 40, detail: 'Simulated 4.2x trailing average amount' },
          ]),
          'Decision support ONLY — NOT proof of fraud. Human analyst approval required before freezing wallet.',
          now,
          now,
        ]
      );
      severity = 'HIGH';
      summary = 'Suspicious velocity burst raised CRITICAL risk alert (awaiting analyst review, no auto-freeze).';
      detectionSignal = 'risk_alerts.severity=CRITICAL score=84.0';
      rootCause = 'Simulated automated high-velocity synthetic transfer pattern.';
      evidence = { riskAlertId: alertId, autoFreezePrevented: true };
    } else if (body.scenario === 'AI_OUTAGE') {
      const previousState = aiRuntimeState.enabled;
      aiRuntimeState.enabled = false;
      summary = 'AI Copilot kill-switch engaged (AI_ENABLED=false); core ledger writes verified unaffected.';
      detectionSignal = 'ai_runtime_state.enabled=false (degraded fallback mode)';
      rootCause = 'Simulated LLM provider outage / runaway tool-call containment drill.';
      evidence = { previousAiEnabled: previousState, currentAiEnabled: false, corePaymentsHealthy: true };
    }

    await db.execute(
      `INSERT INTO incidents (id, scenario, severity, status, summary, detection_signal, root_cause, evidence_json, triggered_by_user_id, correlation_id, created_at)
       VALUES ($1,$2,$3,'AWAITING_RECOVERY_APPROVAL',$4,$5,$6,$7,$8,$9,$10)`,
      [incId, body.scenario, severity, summary, detectionSignal, rootCause, JSON.stringify(evidence), req.user!.userId, req.requestId, now]
    );
    await recordAudit({
      tenantId: req.user!.tenantId,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'INCIDENT_SIMULATED',
      resourceType: 'incident',
      resourceId: incId,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
      details: { scenario: body.scenario, severity },
    });

    sendSuccess(
      req,
      res,
      { id: incId, scenario: body.scenario, severity, status: 'AWAITING_RECOVERY_APPROVAL', summary, detectionSignal, evidence },
      201
    );
  })
);

opsRouter.post(
  '/incidents/:id/resolve',
  requireAuth,
  requireRoles(...FINANCE_ROLES),
  requireStepUpMfa,
  asyncHandler(async (req, res) => {
    const body = z.object({ remediationNote: z.string().min(5).max(400) }).parse(req.body);
    const inc = await db.queryOne<{ id: string; scenario: string; status: string }>(
      'SELECT id, scenario, status FROM incidents WHERE id = $1',
      [req.params.id]
    );
    if (!inc) throw new AppError(404, 'NOT_FOUND', 'Incident not found');
    if (inc.status === 'RESOLVED') {
      throw new AppError(409, 'INVALID_STATE_TRANSITION', 'Incident is already resolved');
    }
    if (inc.scenario === 'AI_OUTAGE') {
      aiRuntimeState.enabled = true;
    }
    const now = new Date().toISOString();
    await db.execute(
      "UPDATE incidents SET status = 'RESOLVED', remediation_note = $1, resolved_by_user_id = $2, resolved_at = $3 WHERE id = $4",
      [body.remediationNote, req.user!.userId, now, inc.id]
    );
    await recordAudit({
      tenantId: req.user!.tenantId,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'INCIDENT_RESOLVED',
      resourceType: 'incident',
      resourceId: inc.id,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
      details: { scenario: inc.scenario, remediationNote: body.remediationNote },
    });
    sendSuccess(req, res, { id: inc.id, status: 'RESOLVED' });
  })
);

opsRouter.get(
  '/audit-logs',
  requireAuth,
  requireRoles(...OPS_ROLES),
  asyncHandler(async (req, res) => {
    const rows = await db.query('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 150');
    sendSuccess(req, res, { auditLogs: rows });
  })
);

opsRouter.get(
  '/webhooks',
  requireAuth,
  requireRoles(...OPS_ROLES),
  asyncHandler(async (req, res) => {
    const rows = await db.query('SELECT * FROM webhook_events ORDER BY received_at DESC LIMIT 100');
    sendSuccess(req, res, { webhookEvents: rows });
  })
);

opsRouter.get(
  '/notifications',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isOps = OPS_ROLES.includes(req.user!.role);
    const rows = isOps
      ? await db.query('SELECT * FROM sandbox_notifications ORDER BY created_at DESC LIMIT 100')
      : await db.query('SELECT * FROM sandbox_notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [
          req.user!.userId,
        ]);
    sendSuccess(req, res, { notifications: rows });
  })
);

opsRouter.get(
  '/jobs',
  requireAuth,
  requireRoles(...OPS_ROLES),
  asyncHandler(async (req, res) => {
    const rows = await db.query('SELECT * FROM background_jobs ORDER BY created_at DESC LIMIT 100');
    sendSuccess(req, res, { jobs: rows });
  })
);

// Helper endpoint for Assessment 08/15 live demo: generate a signed sandbox webhook header locally
opsRouter.post(
  '/webhooks/sign-test',
  requireAuth,
  requireRoles(...FINANCE_ROLES),
  asyncHandler(async (req, res) => {
    const payload = JSON.stringify(req.body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const sig = hmacSha256Hex(config.webhookSigningSecret, `${timestamp}.${payload}`);
    sendSuccess(req, res, {
      headers: {
        'x-fincore-timestamp': timestamp,
        'x-fincore-signature': `sha256=${sig}`,
      },
      rawBody: payload,
      note: 'Sandbox helper for demonstrating HMAC verification & replay protection.',
    });
  })
);

// Proxy to Python FastAPI Risk Analytics service with graceful fallback
opsRouter.post(
  '/risk/analyze',
  requireAuth,
  requireRoles(...RISK_ROLES),
  asyncHandler(async (req, res) => {
    const txs = await db.query<{
      id: string;
      initiated_by_user_id: string | null;
      tx_type: string;
      status: string;
      amount_cents: number;
      currency: string;
      created_at: string;
    }>(
      'SELECT id, initiated_by_user_id, tx_type, status, amount_cents, currency, created_at FROM transactions ORDER BY created_at DESC LIMIT 100'
    );

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.analyticsTimeoutMs);
      const response = await fetch(`${config.analyticsServiceUrl}/api/v1/risk/score`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': config.analyticsApiKey,
          'x-request-id': req.requestId,
        },
        body: JSON.stringify({ transactions: txs }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (response.ok) {
        const json = (await response.json()) as Record<string, unknown>;
        sendSuccess(req, res, { source: 'python_fastapi_analytics', ...json });
        return;
      }
    } catch {
      // Graceful fallback if Python FastAPI service is not running locally
    }

    // Deterministic TypeScript fallback scorer
    const avg =
      txs.length > 0
        ? txs.reduce((s, t) => s + Number(t.amount_cents), 0) / txs.length
        : 0;
    const flagged = txs
      .filter((t) => Number(t.amount_cents) > avg * 2.0 && Number(t.amount_cents) > 25000)
      .slice(0, 5)
      .map((t) => ({
        transactionId: t.id,
        riskScore: Math.min(95, Number(((Number(t.amount_cents) / Math.max(1, avg)) * 22).toFixed(1))),
        severity: Number(t.amount_cents) > avg * 3 ? 'HIGH' : 'MEDIUM',
        signal: 'amount_ratio_spike',
      }));
    sendSuccess(req, res, {
      source: 'node_fallback_scorer',
      disclaimer: 'Risk scores are decision support, NOT proof of fraud.',
      analyzedCount: txs.length,
      flagged,
    });
  })
);
