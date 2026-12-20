import { config } from './config';
import { db } from './db/database';
import { seedDatabase } from './scripts/seed';
import { createApp } from './app';
import { log } from './lib/observability';

async function start() {
  await db.migrate();
  await seedDatabase();

  const app = createApp();
  const server = app.listen(config.port, () => {
    log('info', 'FinCore API listening', {
      port: config.port,
      dialect: db.dialect,
      aiEnabled: config.aiEnabled,
      aiProvider: config.aiProvider,
      env: config.appEnv,
    });
  });

  const shutdown = async (signal: string) => {
    log('info', 'Graceful shutdown initiated', { signal });
    server.close(async () => {
      await db.close();
      log('info', 'Shutdown complete');
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

start().catch((err) => {
  log('error', 'Failed to start FinCore API', { error: String(err) });
  process.exit(1);
});
