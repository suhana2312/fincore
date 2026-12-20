import { db, type DbClient } from '../db/database';
import { newId } from '../lib/crypto';
import { redactSensitive } from '../lib/observability';

export interface AuditInput {
  tenantId: string;
  actorUserId?: string | null;
  actorRole?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  outcome: 'SUCCESS' | 'FAILURE' | 'DENIED';
  correlationId: string;
  details?: Record<string, unknown>;
}

export async function recordAudit(input: AuditInput, tx?: DbClient): Promise<void> {
  const executor = tx ?? db.client;
  const safeDetails = redactSensitive(input.details ?? {}) as Record<string, unknown>;
  await executor.execute(
    `INSERT INTO audit_logs
      (id, tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, outcome, correlation_id, details_json, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      newId('aud'),
      input.tenantId,
      input.actorUserId ?? null,
      input.actorRole ?? null,
      input.action,
      input.resourceType,
      input.resourceId ?? null,
      input.outcome,
      input.correlationId,
      JSON.stringify(safeDetails),
      new Date().toISOString(),
    ]
  );
}

export async function recordSandboxNotification(
  input: {
    userId?: string | null;
    channel: 'EMAIL' | 'SMS';
    recipient: string;
    subject?: string;
    body: string;
    correlationId: string;
  },
  tx?: DbClient
): Promise<void> {
  const executor = tx ?? db.client;
  await executor.execute(
    `INSERT INTO sandbox_notifications
      (id, user_id, channel, recipient, subject, body, status, correlation_id, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,'SENT_SANDBOX',$7,$8)`,
    [
      newId('ntf'),
      input.userId ?? null,
      input.channel,
      input.recipient,
      input.subject ?? null,
      input.body,
      input.correlationId,
      new Date().toISOString(),
    ]
  );
}

export async function enqueueJob(
  jobType: string,
  payload: Record<string, unknown>,
  idempotencyKey?: string,
  tx?: DbClient
): Promise<string> {
  const executor = tx ?? db.client;
  const id = newId('job');
  const now = new Date().toISOString();
  try {
    await executor.execute(
      `INSERT INTO background_jobs (id, job_type, idempotency_key, payload_json, status, attempts, max_attempts, scheduled_at, created_at)
       VALUES ($1,$2,$3,$4,'QUEUED',0,3,$5,$6)`,
      [id, jobType, idempotencyKey ?? null, JSON.stringify(payload), now, now]
    );
    return id;
  } catch {
    // Idempotent duplicate job key ignored gracefully
    if (idempotencyKey) {
      const existing = await executor.queryOne<{ id: string }>(
        'SELECT id FROM background_jobs WHERE idempotency_key = $1',
        [idempotencyKey]
      );
      if (existing) return existing.id;
    }
    throw new Error('Failed to enqueue background job');
  }
}
