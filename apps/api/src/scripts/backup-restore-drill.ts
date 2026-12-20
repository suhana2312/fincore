import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db, FinCoreDatabase } from '../db/database';
import { verifyLedgerIntegrity } from '../services/ledger';
import { seedDatabase } from './seed';

/**
 * Automated encrypted backup & restore drill (Assessment 14).
 * Encrypts a database snapshot with AES-256-GCM, computes SHA-256 checksum,
 * decrypts to a clean restore path, and verifies the double-entry ledger invariant.
 */
async function main() {
  const start = Date.now();
  const workDir = path.resolve(__dirname, '../../../../data/backups');
  fs.mkdirSync(workDir, { recursive: true });

  await db.migrate();
  await seedDatabase();
  const srcPath = db.getSqlitePath();
  if (!srcPath || srcPath === ':memory:') {
    throw new Error('Backup drill requires file-backed SQLite database URL');
  }
  await db.close();

  const key = crypto.randomBytes(32); // Ephemeral drill key (use KMS/Vault in production)
  const iv = crypto.randomBytes(12);
  const raw = fs.readFileSync(srcPath);
  const srcHash = crypto.createHash('sha256').update(raw).digest('hex');

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(raw), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const encPath = path.join(workDir, 'fincore-backup-drill.db.enc');
  fs.writeFileSync(encPath, Buffer.concat([iv, authTag, encrypted]));

  // Restore into isolated verification DB
  const blob = fs.readFileSync(encPath);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
  decipher.setAuthTag(blob.subarray(12, 28));
  const restored = Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]);
  const restoreHash = crypto.createHash('sha256').update(restored).digest('hex');

  const restoredPath = path.join(workDir, 'fincore-restored-drill.db');
  fs.writeFileSync(restoredPath, restored);

  const restoredDb = new FinCoreDatabase(`sqlite:${restoredPath}`);
  await restoredDb.init();
  const txCount = await restoredDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM transactions');
  const entryCount = await restoredDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM ledger_entries');
  const bal = await restoredDb.queryOne<{ debits: number; credits: number }>(
    `SELECT SUM(CASE WHEN direction='DEBIT' THEN amount_cents ELSE 0 END) AS debits,
            SUM(CASE WHEN direction='CREDIT' THEN amount_cents ELSE 0 END) AS credits
     FROM ledger_entries`
  );
  await restoredDb.close();

  const report = {
    drillAt: new Date().toISOString(),
    durationMs: Date.now() - start,
    encryption: 'AES-256-GCM',
    backupSizeBytes: encrypted.length,
    sourceSha256: srcHash,
    restoredSha256: restoreHash,
    checksumMatch: srcHash === restoreHash,
    restoredTransactions: Number(txCount?.c ?? 0),
    restoredLedgerEntries: Number(entryCount?.c ?? 0),
    ledgerDebitsCents: Number(bal?.debits ?? 0),
    ledgerCreditsCents: Number(bal?.credits ?? 0),
    ledgerBalanced: Number(bal?.debits ?? 0) === Number(bal?.credits ?? 0),
    rtoSeconds: Number(((Date.now() - start) / 1000).toFixed(3)),
  };

  const outPath = path.resolve(__dirname, '../../../../docs/evidence/backup-restore-drill.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  if (!report.checksumMatch || !report.ledgerBalanced) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
