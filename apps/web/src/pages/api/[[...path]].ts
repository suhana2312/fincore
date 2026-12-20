import type { NextApiRequest, NextApiResponse } from 'next';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createApp } = require('../../../../api/dist/app');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { seedDatabase } = require('../../../../api/dist/scripts/seed');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { db } = require('../../../../api/dist/db/database');

export const config = {
  api: {
    bodyParser: false,
    externalResolver: true,
  },
};

let cachedApp: ((req: NextApiRequest, res: NextApiResponse) => void) | null = null;
let initPromise: Promise<(req: NextApiRequest, res: NextApiResponse) => void> | null = null;

async function getExpressApp() {
  if (cachedApp) return cachedApp;
  if (!initPromise) {
    initPromise = (async () => {
      await db.migrate();
      await seedDatabase();
      cachedApp = createApp();
      return cachedApp!;
    })();
  }
  return initPromise;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    const app = await getExpressApp();
    app(req, res);
  } catch (err) {
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to initialize FinCore API runtime',
        details: { error: err instanceof Error ? err.message : String(err) },
        timestamp: new Date().toISOString(),
      },
    });
  }
}
