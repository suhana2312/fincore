import type { ErrorCode } from '@fincore/contracts';

const REDACT_KEYS = new Set([
  'password',
  'password_hash',
  'passwordhash',
  'secret',
  'token',
  'accesstoken',
  'refreshtoken',
  'authorization',
  'api_key',
  'apikey',
  'mfa_secret_hash',
  'mfasecret',
  'otp',
  'signature',
]);

export function redactSensitive(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (/Bearer\s+[A-Za-z0-9._-]+/i.test(value)) {
      return value.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(redactSensitive);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (REDACT_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitive(v);
      }
    }
    return out;
  }
  return value;
}

export interface LogEntry {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  requestId?: string;
  timestamp: string;
  [key: string]: unknown;
}

export function log(
  level: LogEntry['level'],
  message: string,
  meta: Record<string, unknown> = {}
): void {
  const safeMeta = redactSensitive(meta) as Record<string, unknown>;
  const entry: LogEntry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...safeMeta,
  };
  const line = JSON.stringify(entry);
  if (level === 'error') {
    process.stderr.write(line + '\n');
  } else {
    process.stdout.write(line + '\n');
  }
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

// Lightweight in-process Prometheus-friendly metrics registry
class MetricsRegistry {
  public httpRequestsTotal = 0;
  public httpErrorsTotal = 0;
  public transfersTotal = 0;
  public transfersFailedTotal = 0;
  public webhookEventsTotal = 0;
  public webhookDuplicatesBlocked = 0;
  public webhookSignatureRejections = 0;
  public aiRequestsTotal = 0;
  public aiBlockedTotal = 0;
  public aiFallbackTotal = 0;
  public aiTokensTotal = 0;
  public aiLatencySumMs = 0;
  public toolCallsTotal = 0;
  public queueDepth = 0;

  toPrometheus(): string {
    const avgAiLatency =
      this.aiRequestsTotal > 0 ? (this.aiLatencySumMs / this.aiRequestsTotal).toFixed(2) : '0';
    return [
      '# HELP fincore_http_requests_total Total HTTP requests handled',
      '# TYPE fincore_http_requests_total counter',
      `fincore_http_requests_total ${this.httpRequestsTotal}`,
      `fincore_http_errors_total ${this.httpErrorsTotal}`,
      `fincore_transfers_total ${this.transfersTotal}`,
      `fincore_transfers_failed_total ${this.transfersFailedTotal}`,
      `fincore_webhook_events_total ${this.webhookEventsTotal}`,
      `fincore_webhook_duplicates_blocked_total ${this.webhookDuplicatesBlocked}`,
      `fincore_webhook_signature_rejections_total ${this.webhookSignatureRejections}`,
      `fincore_ai_requests_total ${this.aiRequestsTotal}`,
      `fincore_ai_blocked_total ${this.aiBlockedTotal}`,
      `fincore_ai_fallback_total ${this.aiFallbackTotal}`,
      `fincore_ai_tokens_total ${this.aiTokensTotal}`,
      `fincore_ai_latency_avg_ms ${avgAiLatency}`,
      `fincore_tool_calls_total ${this.toolCallsTotal}`,
      `fincore_queue_depth ${this.queueDepth}`,
    ].join('\n');
  }

  toJson(): Record<string, number> {
    return {
      httpRequestsTotal: this.httpRequestsTotal,
      httpErrorsTotal: this.httpErrorsTotal,
      transfersTotal: this.transfersTotal,
      transfersFailedTotal: this.transfersFailedTotal,
      webhookEventsTotal: this.webhookEventsTotal,
      webhookDuplicatesBlocked: this.webhookDuplicatesBlocked,
      webhookSignatureRejections: this.webhookSignatureRejections,
      aiRequestsTotal: this.aiRequestsTotal,
      aiBlockedTotal: this.aiBlockedTotal,
      aiFallbackTotal: this.aiFallbackTotal,
      aiTokensTotal: this.aiTokensTotal,
      aiLatencyAvgMs:
        this.aiRequestsTotal > 0
          ? Number((this.aiLatencySumMs / this.aiRequestsTotal).toFixed(2))
          : 0,
      toolCallsTotal: this.toolCallsTotal,
      queueDepth: this.queueDepth,
    };
  }
}

export const metrics = new MetricsRegistry();
