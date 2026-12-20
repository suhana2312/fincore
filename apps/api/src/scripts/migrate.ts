import { db } from '../db/database';
import { log } from '../lib/observability';

async function main() {
  await db.migrate();
  log('info', 'Migrations complete');
  await db.close();
}

main().catch((err) => {
  log('error', 'Migration failed', { error: String(err) });
  process.exit(1);
});
