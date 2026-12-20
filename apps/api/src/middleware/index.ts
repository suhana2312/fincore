import type { NextFunction, Request, Response } from 'express';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { type UserRole, type ErrorCode } from '@fincore/contracts';
import { config } from '../config';
import { db } from '../db/database';
import { AppError, log, metrics } from '../lib/observability';

export interface AuthUser {
  userId: string;
  sessionId: string;
  tenantId: string;
  email: string;
  fullName: string;
  role: UserRole;
  stepupValid: boolean;
}

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      user?: AuthUser;
      rawBody?: string;
    }
  }
}

export function requestContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-request-id');
  req.requestId = incoming && incoming.length <= 80 ? incoming : `req_${crypto.randomUUID().slice(0, 12)}`;
  res.setHeader('x-request-id', req.requestId);
  const start = Date.now();
  metrics.httpRequestsTotal += 1;

  res.on('finish', () => {
    if (res.statusCode >= 500) metrics.httpErrorsTotal += 1;
    log('info', 'http_request', {
      requestId: req.requestId,
      method: req.method,
      path: req.originalUrl,
      statusCode: res.statusCode,
      durationMs: Date.now() - start,
      userId: req.user?.userId,
      role: req.user?.role,
    });
  });
  next();
}

export function sendSuccess<T>(
  req: Request,
  res: Response,
  data: T,
  statusCode = 200,
  extraMeta: Record<string, unknown> = {}
): void {
  res.status(statusCode).json({
    data,
    meta: {
      requestId: req.requestId,
      timestamp: new Date().toISOString(),
      simulated: true,
      ...extraMeta,
    },
  });
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const requestId = req.requestId || 'req_unknown';
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
        requestId,
        timestamp: new Date().toISOString(),
      },
    });
    return;
  }

  // Handle Zod errors cleanly
  if (err && typeof err === 'object' && 'issues' in err && Array.isArray((err as { issues: unknown[] }).issues)) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR' as ErrorCode,
        message: 'Invalid request payload',
        details: { issues: (err as { issues: unknown[] }).issues },
        requestId,
        timestamp: new Date().toISOString(),
      },
    });
    return;
  }

  log('error', 'unhandled_error', {
    requestId,
    errorName: err instanceof Error ? err.name : 'UnknownError',
    errorMessage: err instanceof Error ? err.message : String(err),
  });

  res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR' as ErrorCode,
      message: 'An unexpected error occurred. Reference requestId when contacting support.',
      requestId,
      timestamp: new Date().toISOString(),
    },
  });
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export const requireAuth = asyncHandler(async (req: Request, _res: Response, next: NextFunction) => {
  const authHeader = req.header('authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing Bearer access token');
  }
  const token = authHeader.slice(7).trim();
  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(token, config.jwtAccessSecret) as jwt.JwtPayload;
  } catch {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired access token');
  }

  const session = await db.queryOne<{
    id: string;
    revoked_at: string | null;
    expires_at: string;
    stepup_expires_at: string | null;
  }>('SELECT id, revoked_at, expires_at, stepup_expires_at FROM sessions WHERE id = $1', [
    payload.sid,
  ]);
  // On ephemeral Vercel SQLite serverless instances, another container may have issued
  // the signed JWT; allow cryptographically valid non-expired JWTs ONLY when no row exists
  // (never bypassing revoked_at on an existing row, and strictly enforced on Postgres/local/Docker).
  const allowEphemeralJwt =
    !session && process.env.VERCEL === '1' && db.dialect === 'sqlite' && typeof payload.sid === 'string';
  if (
    !allowEphemeralJwt &&
    (!session || session.revoked_at || new Date(session.expires_at).getTime() < Date.now())
  ) {
    throw new AppError(401, 'UNAUTHORIZED', 'Session revoked or expired');
  }

  const user = await db.queryOne<{
    id: string;
    tenant_id: string;
    email: string;
    full_name: string;
    role: UserRole;
    status: string;
  }>('SELECT id, tenant_id, email, full_name, role, status FROM users WHERE id = $1', [
    payload.sub,
  ]);
  if (!user || user.status !== 'ACTIVE') {
    throw new AppError(401, 'UNAUTHORIZED', 'User account is unavailable');
  }

  const stepupValid =
    Boolean(session?.stepup_expires_at) &&
    new Date(session!.stepup_expires_at as string).getTime() > Date.now();

  req.user = {
    userId: user.id,
    sessionId: session?.id || String(payload.sid),
    tenantId: user.tenant_id,
    email: user.email,
    fullName: user.full_name,
    role: user.role,
    stepupValid,
  };
  next();
});

export function requireRoles(...allowed: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
    }
    if (!allowed.includes(req.user.role)) {
      return next(
        new AppError(403, 'FORBIDDEN', `Role '${req.user.role}' is not authorized for this action`)
      );
    }
    next();
  };
}

export function requireStepUpMfa(req: Request, _res: Response, next: NextFunction) {
  if (!req.user) {
    return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
  }
  if (!req.user.stepupValid) {
    return next(
      new AppError(
        403,
        'STEPUP_REQUIRED',
        'Sensitive action requires recent MFA confirmation (POST /api/v1/auth/mfa/verify).'
      )
    );
  }
  next();
}

// Simple fixed-window in-memory rate limiter (Redis-backed replacement documented for multi-node prod)
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

export function rateLimit(prefix: string, maxRequests: number, windowMs = 60_000) {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${prefix}:${req.user?.userId || req.ip || 'anon'}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      res.setHeader('x-ratelimit-remaining', String(maxRequests - 1));
      return next();
    }
    if (bucket.count >= maxRequests) {
      res.setHeader('x-ratelimit-remaining', '0');
      return next(
        new AppError(429, 'RATE_LIMITED', 'Rate limit exceeded. Please retry shortly.')
      );
    }
    bucket.count += 1;
    res.setHeader('x-ratelimit-remaining', String(maxRequests - bucket.count));
    next();
  };
}
