import { Router } from 'express';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../config';
import { db } from '../db/database';
import { hashPassword, newId, sha256Hex, verifyPassword } from '../lib/crypto';
import { AppError } from '../lib/observability';
import { asyncHandler, rateLimit, requireAuth, sendSuccess } from '../middleware';
import { recordAudit, recordSandboxNotification } from '../services/audit';

export const authRouter = Router();

const registerSchema = z.object({
  email: z.string().email().max(120),
  password: z
    .string()
    .min(10)
    .max(128)
    .regex(/[A-Z]/, 'Must include uppercase letter')
    .regex(/[a-z]/, 'Must include lowercase letter')
    .regex(/[0-9]/, 'Must include digit'),
  fullName: z.string().min(2).max(100),
  phone: z.string().min(6).max(30).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(16),
});

const mfaVerifySchema = z.object({
  code: z.string().regex(/^\d{6}$/, 'OTP code must be 6 digits'),
});

function issueAccessToken(user: {
  id: string;
  role: string;
  tenant_id: string;
  sessionId: string;
}): string {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      tenantId: user.tenant_id,
      sid: user.sessionId,
    },
    config.jwtAccessSecret,
    { expiresIn: config.jwtAccessTtl as jwt.SignOptions['expiresIn'] }
  );
}

authRouter.post(
  '/register',
  rateLimit('auth_register', 15),
  asyncHandler(async (req, res) => {
    const body = registerSchema.parse(req.body);
    const email = body.email.toLowerCase().trim();
    const existing = await db.queryOne('SELECT id FROM users WHERE email = $1', [email]);
    if (existing) {
      throw new AppError(409, 'CONFLICT', 'An account with that email already exists');
    }

    const now = new Date().toISOString();
    const userId = newId('usr');
    const tenantId = `tenant_${userId.slice(4, 12)}`;
    const walletId = newId('acc');
    const accountNum = `FC-${Math.floor(1000 + Math.random() * 9000)}-${Math.floor(1000 + Math.random() * 9000)}-USD`;
    const sessionId = newId('ses');
    const rawRefresh = crypto.randomBytes(32).toString('hex');
    const refreshExpires = new Date(Date.now() + config.jwtRefreshTtlDays * 86400_000).toISOString();

    await db.withTransaction(async (tx) => {
      await tx.execute(
        `INSERT INTO users (id, tenant_id, email, full_name, phone, password_hash, role, kyc_status, mfa_enabled, mfa_secret_hash, status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'customer','SIMULATED_VERIFIED',1,$7,'ACTIVE',$8,$9)`,
        [
          userId,
          tenantId,
          email,
          body.fullName.trim(),
          body.phone ?? null,
          hashPassword(body.password),
          sha256Hex('123456'),
          now,
          now,
        ]
      );
      await tx.execute(
        `INSERT INTO customer_profiles
          (user_id, tenant_id, preferred_currency, country_code, daily_transfer_limit_cents, single_transfer_limit_cents, email_alerts_enabled, sms_alerts_enabled, kyc_tier, updated_at)
         VALUES ($1,$2,'USD','US',500000,250000,1,1,'TIER_1_SIMULATED',$3)`,
        [userId, tenantId, now]
      );
      await tx.execute(
        `INSERT INTO accounts (id, user_id, tenant_id, account_number, label, account_type, currency, posted_balance_cents, held_balance_cents, allow_negative, status, version, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'Primary Simulated Wallet (USD)','ASSET_WALLET','USD',0,0,0,'ACTIVE',1,$5,$6)`,
        [walletId, userId, tenantId, accountNum, now, now]
      );
      await tx.execute(
        `INSERT INTO sessions (id, user_id, refresh_token_hash, user_agent, ip_address, expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [sessionId, userId, sha256Hex(rawRefresh), req.header('user-agent') || 'unknown', req.ip || 'local', refreshExpires, now]
      );
      await recordAudit(
        {
          tenantId,
          actorUserId: userId,
          actorRole: 'customer',
          action: 'USER_REGISTERED',
          resourceType: 'user',
          resourceId: userId,
          outcome: 'SUCCESS',
          correlationId: req.requestId,
        },
        tx
      );
      await recordSandboxNotification(
        {
          userId,
          channel: 'EMAIL',
          recipient: email,
          subject: 'Welcome to FinCore Simulated Sandbox',
          body: `Your simulated USD wallet (${accountNum}) is ready. Sandbox MFA code for step-up tests: 123456.`,
          correlationId: req.requestId,
        },
        tx
      );
    });

    const accessToken = issueAccessToken({ id: userId, role: 'customer', tenant_id: tenantId, sessionId });
    sendSuccess(req, res, {
      user: { id: userId, tenantId, email, fullName: body.fullName.trim(), role: 'customer', mfaEnabled: true },
      wallet: { id: walletId, accountNumber: accountNum, currency: 'USD', availableBalanceCents: 0 },
      accessToken,
      refreshToken: rawRefresh,
      stepupValid: false,
    }, 201);
  })
);

authRouter.post(
  '/login',
  rateLimit('auth_login', 30),
  asyncHandler(async (req, res) => {
    const body = loginSchema.parse(req.body);
    const email = body.email.toLowerCase().trim();
    const user = await db.queryOne<{
      id: string;
      tenant_id: string;
      email: string;
      full_name: string;
      password_hash: string;
      role: string;
      status: string;
      mfa_enabled: number;
    }>('SELECT id, tenant_id, email, full_name, password_hash, role, status, mfa_enabled FROM users WHERE email = $1', [
      email,
    ]);

    if (!user || user.status !== 'ACTIVE' || !verifyPassword(body.password, user.password_hash)) {
      await recordAudit({
        tenantId: user?.tenant_id ?? 'unknown',
        actorUserId: user?.id ?? null,
        actorRole: user?.role ?? null,
        action: 'AUTH_LOGIN',
        resourceType: 'session',
        outcome: 'DENIED',
        correlationId: req.requestId,
        details: { email },
      });
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid email or password');
    }

    const sessionId = newId('ses');
    const rawRefresh = crypto.randomBytes(32).toString('hex');
    const now = new Date().toISOString();
    const refreshExpires = new Date(Date.now() + config.jwtRefreshTtlDays * 86400_000).toISOString();

    await db.execute(
      `INSERT INTO sessions (id, user_id, refresh_token_hash, user_agent, ip_address, expires_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [sessionId, user.id, sha256Hex(rawRefresh), req.header('user-agent') || 'unknown', req.ip || 'local', refreshExpires, now]
    );
    await recordAudit({
      tenantId: user.tenant_id,
      actorUserId: user.id,
      actorRole: user.role,
      action: 'AUTH_LOGIN',
      resourceType: 'session',
      resourceId: sessionId,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
    });

    const accessToken = issueAccessToken({ ...user, sessionId });
    sendSuccess(req, res, {
      user: {
        id: user.id,
        tenantId: user.tenant_id,
        email: user.email,
        fullName: user.full_name,
        role: user.role,
        mfaEnabled: Boolean(user.mfa_enabled),
      },
      accessToken,
      refreshToken: rawRefresh,
      stepupValid: false,
      simulatedMfaHint: 'Use simulated 6-digit OTP 123456 at POST /api/v1/auth/mfa/verify for step-up actions.',
    });
  })
);

authRouter.post(
  '/refresh',
  asyncHandler(async (req, res) => {
    const body = refreshSchema.parse(req.body);
    const oldHash = sha256Hex(body.refreshToken);
    const session = await db.queryOne<{
      id: string;
      user_id: string;
      revoked_at: string | null;
      expires_at: string;
      stepup_expires_at: string | null;
    }>(
      'SELECT id, user_id, revoked_at, expires_at, stepup_expires_at FROM sessions WHERE refresh_token_hash = $1',
      [oldHash]
    );
    if (!session || session.revoked_at || new Date(session.expires_at).getTime() < Date.now()) {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid, revoked, or expired refresh token');
    }

    const user = await db.queryOne<{
      id: string;
      tenant_id: string;
      role: string;
      status: string;
    }>('SELECT id, tenant_id, role, status FROM users WHERE id = $1', [session.user_id]);
    if (!user || user.status !== 'ACTIVE') {
      throw new AppError(401, 'UNAUTHORIZED', 'User unavailable');
    }

    // Rotate refresh token hash
    const nextRefresh = crypto.randomBytes(32).toString('hex');
    const nextExpires = new Date(Date.now() + config.jwtRefreshTtlDays * 86400_000).toISOString();
    await db.execute(
      'UPDATE sessions SET refresh_token_hash = $1, expires_at = $2 WHERE id = $3',
      [sha256Hex(nextRefresh), nextExpires, session.id]
    );

    const accessToken = issueAccessToken({ ...user, sessionId: session.id });
    sendSuccess(req, res, { accessToken, refreshToken: nextRefresh });
  })
);

authRouter.post(
  '/logout',
  requireAuth,
  asyncHandler(async (req, res) => {
    const now = new Date().toISOString();
    await db.execute('UPDATE sessions SET revoked_at = $1 WHERE id = $2', [
      now,
      req.user!.sessionId,
    ]);
    await recordAudit({
      tenantId: req.user!.tenantId,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'AUTH_LOGOUT',
      resourceType: 'session',
      resourceId: req.user!.sessionId,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
    });
    sendSuccess(req, res, { revoked: true });
  })
);

authRouter.post(
  '/mfa/verify',
  requireAuth,
  rateLimit('auth_mfa', 10),
  asyncHandler(async (req, res) => {
    const body = mfaVerifySchema.parse(req.body);
    const user = await db.queryOne<{ mfa_secret_hash: string }>(
      'SELECT mfa_secret_hash FROM users WHERE id = $1',
      [req.user!.userId]
    );
    if (!user || sha256Hex(body.code) !== user.mfa_secret_hash) {
      await recordAudit({
        tenantId: req.user!.tenantId,
        actorUserId: req.user!.userId,
        actorRole: req.user!.role,
        action: 'MFA_STEPUP_VERIFY',
        resourceType: 'session',
        resourceId: req.user!.sessionId,
        outcome: 'DENIED',
        correlationId: req.requestId,
      });
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid simulated MFA code');
    }

    const now = new Date();
    const expires = new Date(now.getTime() + config.mfaStepupTtlSeconds * 1000).toISOString();
    await db.execute(
      'UPDATE sessions SET mfa_verified_at = $1, stepup_expires_at = $2 WHERE id = $3',
      [now.toISOString(), expires, req.user!.sessionId]
    );
    await recordAudit({
      tenantId: req.user!.tenantId,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'MFA_STEPUP_VERIFY',
      resourceType: 'session',
      resourceId: req.user!.sessionId,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
      details: { stepupExpiresAt: expires },
    });
    sendSuccess(req, res, { stepupValid: true, stepupExpiresAt: expires, simulated: true });
  })
);

authRouter.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = await db.queryOne<{
      id: string;
      tenant_id: string;
      email: string;
      full_name: string;
      phone: string | null;
      role: string;
      kyc_status: string;
      mfa_enabled: number;
      status: string;
      created_at: string;
    }>(
      'SELECT id, tenant_id, email, full_name, phone, role, kyc_status, mfa_enabled, status, created_at FROM users WHERE id = $1',
      [req.user!.userId]
    );
    sendSuccess(req, res, {
      ...user,
      mfa_enabled: Boolean(user?.mfa_enabled),
      stepupValid: req.user!.stepupValid,
    });
  })
);

// Session listing & revocation management (Assessment 04)
authRouter.get(
  '/sessions',
  requireAuth,
  asyncHandler(async (req, res) => {
    const sessions = await db.query(
      `SELECT id, user_agent, ip_address, mfa_verified_at, stepup_expires_at, revoked_at, expires_at, created_at
       FROM sessions
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 20`,
      [req.user!.userId]
    );
    sendSuccess(req, res, {
      currentSessionId: req.user!.sessionId,
      sessions,
    });
  })
);

authRouter.delete(
  '/sessions/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const target = await db.queryOne<{ id: string; user_id: string; revoked_at: string | null }>(
      'SELECT id, user_id, revoked_at FROM sessions WHERE id = $1',
      [req.params.id]
    );
    if (!target) throw new AppError(404, 'NOT_FOUND', 'Session not found');
    if (target.user_id !== req.user!.userId && req.user!.role !== 'platform_admin') {
      throw new AppError(403, 'FORBIDDEN', 'Cannot revoke another user session');
    }
    await db.execute('UPDATE sessions SET revoked_at = $1 WHERE id = $2', [
      new Date().toISOString(),
      target.id,
    ]);
    await recordAudit({
      tenantId: req.user!.tenantId,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      action: 'SESSION_REVOKED',
      resourceType: 'session',
      resourceId: target.id,
      outcome: 'SUCCESS',
      correlationId: req.requestId,
    });
    sendSuccess(req, res, { id: target.id, revoked: true });
  })
);
