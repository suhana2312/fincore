import { db } from './db/database';
import { log, metrics } from './lib/observability';

/**
 * Retry-safe, idempotent background worker with dead-letter recovery.
 * In Docker/production, BullMQ + Redis dispatches jobs; locally, this polls `background_jobs` safely.
 */
async function processPendingJobs(): Promise<number> {
  const jobs = await db.query<{
    id: string;
    job_type: string;
    payload_json: string;
    attempts: number;
    max_attempts: number;
  }>("SELECT id, job_type, payload_json, attempts, max_attempts FROM background_jobs WHERE status = 'QUEUED' ORDER BY created_at ASC LIMIT 10");

  metrics.queueDepth = jobs.length;
  for (const job of jobs) {
    const attempt = Number(job.attempts) + 1;
    await db.execute("UPDATE background_jobs SET status = 'RUNNING', attempts = $1 WHERE id = $2", [attempt, job.id]);
    try {
      const payload = JSON.parse(job.payload_json) as Record<string, unknown>;
      if (job.job_type === 'simulate_fail_once' && attempt === 1) {
        throw new Error('Transient simulated failure');
      }
      log('info', 'worker_job_processed', { jobId: job.id, jobType: job.job_type, attempt, payloadKeys: Object.keys(payload) });
      await db.execute("UPDATE background_jobs SET status = 'COMPLETED', completed_at = $1 WHERE id = $2", [
        new Date().toISOString(),
        job.id,
      ]);
    } catch (err) {
      const nextStatus = attempt >= Number(job.max_attempts) ? 'DEAD_LETTER' : 'QUEUED';
      await db.execute('UPDATE background_jobs SET status = $1, last_error = $2 WHERE id = $3', [
        nextStatus,
        err instanceof Error ? err.message : String(err),
        job.id,
      ]);
      log('warn', 'worker_job_failed', { jobId: job.id, attempt, nextStatus });
    }
  }
  return jobs.length;
}

async function main() {
  await db.migrate();
  log('info', 'FinCore background worker started');
  let stopping = false;
  process.on('SIGTERM', () => {
    stopping = true;
  });
  process.on('SIGINT', () => {
    stopping = true;
  });

  while (!stopping) {
    await processPendingJobs();
    await new Promise((r) => setTimeout(r, 3000));
  }
  await db.close();
  log('info', 'FinCore background worker stopped cleanly');
}

if (require.main === module) {
  main().catch((err) => {
    log('error', 'Worker fatal error', { error: String(err) });
    process.exit(1);
  });
}

export { processPendingJobs };
