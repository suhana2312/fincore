import type { Currency, UserRole } from '@fincore/contracts';

export const API_URL =
  process.env.NEXT_PUBLIC_API_URL || '/api/v1';

export const ENV_LABEL =
  process.env.NEXT_PUBLIC_ENVIRONMENT_LABEL || 'SIMULATED SANDBOX';

export interface UserSession {
  user: {
    id: string;
    tenantId: string;
    email: string;
    fullName: string;
    role: UserRole;
    mfaEnabled: boolean;
  };
  accessToken: string;
  refreshToken: string;
  stepupValid: boolean;
}

export interface Wallet {
  id: string;
  user_id: string | null;
  tenant_id: string;
  account_number: string;
  label: string;
  account_type: string;
  currency: Currency;
  posted_balance_cents: number;
  held_balance_cents: number;
  available_balance_cents: number;
  status: string;
  version: number;
}

export interface Transaction {
  id: string;
  tenant_id: string;
  tx_type: string;
  status: string;
  currency: Currency;
  amount_cents: number;
  fee_cents: number;
  description: string;
  parent_transaction_id: string | null;
  provider_event_id: string | null;
  correlation_id: string;
  created_at: string;
  settled_at: string | null;
}

export interface LedgerEntry {
  id: string;
  account_id: string;
  account_label?: string;
  account_number?: string;
  direction: 'DEBIT' | 'CREDIT';
  amount_cents: number;
  currency: Currency;
  balance_after_cents: number;
  entry_memo: string;
  created_at: string;
}

export function formatCents(cents: number, currency: Currency = 'USD'): string {
  const symbols: Record<Currency, string> = { USD: '$', EUR: '€', GBP: '£', INR: '₹' };
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Number(cents) || 0);
  const major = Math.floor(abs / 100).toLocaleString('en-US');
  const minor = String(abs % 100).padStart(2, '0');
  return `${sign}${symbols[currency] || '$'}${major}.${minor}`;
}

export function estimateFeeCents(amountCents: number): number {
  const scaled = amountCents * 25;
  const q = Math.floor(scaled / 10000);
  const r = scaled % 10000;
  let fee = q + (r > 5000 || (r === 5000 && q % 2 !== 0) ? 1 : 0);
  if (fee < 10) fee = 10;
  if (fee > 2500) fee = 2500;
  return fee;
}

export class ApiClientError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public requestId?: string
  ) {
    super(message);
  }
}

export async function apiFetch<T>(
  path: string,
  options: RequestInit & { token?: string; idempotencyKey?: string } = {}
): Promise<{ data: T; meta: Record<string, unknown> }> {
  const { token, idempotencyKey, headers, ...rest } = options;
  const res = await fetch(`${API_URL}${path}`, {
    ...rest,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      ...(headers || {}),
    },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = json?.error || {};
    throw new ApiClientError(
      res.status,
      err.code || 'HTTP_ERROR',
      err.message || `Request failed with status ${res.status}`,
      err.requestId
    );
  }
  return json as { data: T; meta: Record<string, unknown> };
}
