import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { config } from './config';
import { db } from './db/database';
import { errorHandler, requestContextMiddleware } from './middleware';
import { metrics } from './lib/observability';
import { buildOpenApiSpec } from './openapi';
import { authRouter } from './routes/auth';
import { accountsRouter } from './routes/accounts';
import { transfersRouter } from './routes/transfers';
import { paymentsRouter } from './routes/payments';
import { opsRouter } from './routes/ops';
import { aiRouter } from './routes/ai';

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    cors({
      origin: config.corsOrigin.includes('*') ? true : config.corsOrigin,
      credentials: true,
    })
  );

  // Capture raw body for HMAC-SHA256 webhook signature verification
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf.toString('utf8');
      },
    })
  );
  app.use(requestContextMiddleware);

  // Health, readiness, metrics & OpenAPI
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'fincore-api',
      environment: config.appEnv,
      dialect: db.dialect,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/ready', async (_req, res) => {
    const ok = await db.healthCheck();
    res.status(ok ? 200 : 503).json({
      ready: ok,
      database: ok ? 'connected' : 'unavailable',
      dialect: db.dialect,
    });
  });

  app.get('/metrics', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; version=0.0.4');
    res.send(metrics.toPrometheus());
  });

  app.get('/api/v1/openapi.json', (req, res) => {
    const host = `${req.protocol}://${req.get('host')}`;
    res.json(buildOpenApiSpec(host));
  });

  // Simple Swagger-style self-contained docs page (no external CDN dependency)
  app.get('/api/docs', (_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.send(`<!doctype html><html><head><title>FinCore API Docs</title><style>body{font-family:system-ui;max-width:960px;margin:2rem auto;padding:0 1rem;background:#0b1120;color:#e2e8f0}a{color:#38bdf8}pre{background:#0f172a;padding:1rem;border-radius:8px;overflow:auto}</style></head><body><h1>FinCore OpenAPI 3.1 Contract</h1><p>Full machine-readable specification: <a href="/api/v1/openapi.json">/api/v1/openapi.json</a></p><pre id="spec">Loading...</pre><script>fetch('/api/v1/openapi.json').then(r=>r.json()).then(d=>{document.getElementById('spec').textContent=JSON.stringify({info:d.info,paths:Object.keys(d.paths),mcpTools:d['x-mcp-tools'].map(t=>t.name)},null,2)})</script></body></html>`);
  });

  // Versioned REST routes
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1', accountsRouter);
  app.use('/api/v1', transfersRouter);
  app.use('/api/v1', paymentsRouter);
  app.use('/api/v1/ops', opsRouter);
  app.use('/api/v1/ai', aiRouter);

  app.use((req, res) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: `Route ${req.method} ${req.originalUrl} not found`,
        requestId: req.requestId,
        timestamp: new Date().toISOString(),
      },
    });
  });

  app.use(errorHandler);
  return app;
}
