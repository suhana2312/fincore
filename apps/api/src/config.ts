import dotenv from 'dotenv';
import path from 'node:path';

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
dotenv.config();

function intEnv(key: string, fallback: number): number {
  const val = process.env[key];
  if (!val) return fallback;
  const n = Number.parseInt(val, 10);
  return Number.isFinite(n) ? n : fallback;
}

function floatEnv(key: string, fallback: number): number {
  const val = process.env[key];
  if (!val) return fallback;
  const n = Number.parseFloat(val);
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  appEnv: process.env.APP_ENV || 'local',
  port: intEnv('PORT', 4000),
  logLevel: process.env.LOG_LEVEL || 'info',
  corsOrigin: (process.env.CORS_ORIGIN || 'http://localhost:3000').split(',').map((s) => s.trim()),

  databaseUrl:
    process.env.DATABASE_URL ||
    (process.env.VERCEL
      ? 'sqlite:/tmp/fincore.db'
      : `sqlite:${path.resolve(__dirname, '../../../data/fincore.db').replace(/\\/g, '/')}`),
  pgSsl: process.env.PG_SSL === 'true',
  redisUrl: process.env.REDIS_URL || '',

  jwtAccessSecret:
    process.env.JWT_ACCESS_SECRET || 'fincore-dev-only-access-secret-not-for-production-32chars',
  jwtRefreshSecret:
    process.env.JWT_REFRESH_SECRET || 'fincore-dev-only-refresh-secret-not-for-production-32chars',
  jwtAccessTtl: process.env.JWT_ACCESS_TTL || '15m',
  jwtRefreshTtlDays: intEnv('JWT_REFRESH_TTL_DAYS', 7),
  mfaStepupTtlSeconds: intEnv('MFA_STEPUP_TTL_SECONDS', 300),

  paymentProviderMode: process.env.PAYMENT_PROVIDER_MODE || 'sandbox_mock',
  webhookSigningSecret:
    process.env.WEBHOOK_SIGNING_SECRET || 'fincore-dev-only-webhook-hmac-secret-32chars',
  webhookReplayWindowSeconds: intEnv('WEBHOOK_REPLAY_WINDOW_SECONDS', 300),
  paymentTimeoutMs: intEnv('PAYMENT_TIMEOUT_MS', 5000),
  paymentMaxRetries: intEnv('PAYMENT_MAX_RETRIES', 3),

  notificationMode: process.env.NOTIFICATION_MODE || 'sandbox',

  analyticsServiceUrl: process.env.ANALYTICS_SERVICE_URL || 'http://127.0.0.1:8001',
  analyticsApiKey: process.env.ANALYTICS_API_KEY || 'fincore-dev-internal-analytics-key',
  analyticsTimeoutMs: intEnv('ANALYTICS_TIMEOUT_MS', 4000),

  aiEnabled: process.env.AI_ENABLED !== 'false',
  aiProvider: (process.env.AI_PROVIDER || 'mock') as 'mock' | 'openai_compatible',
  llmBaseUrl: process.env.LLM_BASE_URL || '',
  llmApiKey: process.env.LLM_API_KEY || '',
  llmModel: process.env.LLM_MODEL || 'fincore-deterministic-v1',
  llmTimeoutMs: intEnv('LLM_TIMEOUT_MS', 8000),
  llmMaxTokens: intEnv('LLM_MAX_TOKENS', 800),
  llmRateLimitPerMin: intEnv('LLM_RATE_LIMIT_PER_MIN', 30),
  aiActivePromptVersion: process.env.AI_ACTIVE_PROMPT_VERSION || 'v1.1.0',
  aiCostBudgetUsdPerDay: floatEnv('AI_COST_BUDGET_USD_PER_DAY', 10.0),
  embeddingModel: process.env.EMBEDDING_MODEL || 'fincore-hash-embed-v1',
  embeddingDim: intEnv('EMBEDDING_DIM', 64),
};

export function isPostgresUrl(url: string): boolean {
  return url.startsWith('postgres://') || url.startsWith('postgresql://');
}
