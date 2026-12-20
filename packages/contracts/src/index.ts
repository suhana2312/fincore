// FinCore shared domain types, enums, error codes, and money utilities.

export type UserRole =
  | 'customer'
  | 'support_agent'
  | 'operations_analyst'
  | 'finance_admin'
  | 'platform_admin';

export const ALL_ROLES: readonly UserRole[] = [
  'customer',
  'support_agent',
  'operations_analyst',
  'finance_admin',
  'platform_admin',
] as const;

export const OPS_ROLES: readonly UserRole[] = [
  'support_agent',
  'operations_analyst',
  'finance_admin',
  'platform_admin',
] as const;

export const FINANCE_ROLES: readonly UserRole[] = [
  'finance_admin',
  'platform_admin',
] as const;

export const RISK_ROLES: readonly UserRole[] = [
  'operations_analyst',
  'finance_admin',
  'platform_admin',
] as const;

export type Currency = 'USD' | 'EUR' | 'GBP' | 'INR';

export type AccountType =
  | 'ASSET_WALLET'
  | 'ASSET_PROVIDER_CLEARING'
  | 'LIABILITY_SETTLEMENT'
  | 'REVENUE_FEE'
  | 'EXPENSE_PROMO'
  | 'SYSTEM_FUNDING';

export type AccountStatus = 'ACTIVE' | 'FROZEN' | 'CLOSED';

export type TransactionType =
  | 'DEPOSIT'
  | 'TRANSFER'
  | 'PAYMENT_INTENT'
  | 'FEE'
  | 'REFUND'
  | 'REVERSAL'
  | 'SETTLEMENT'
  | 'PROMO_CREDIT';

export type TransactionStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'SETTLED'
  | 'FAILED'
  | 'REVERSED'
  | 'CANCELLED';

export type LedgerEntryDirection = 'DEBIT' | 'CREDIT';

export type PaymentIntentStatus =
  | 'REQUIRES_CONFIRMATION'
  | 'PROCESSING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'REFUNDED'
  | 'PARTIALLY_REFUNDED';

export type HoldStatus = 'ACTIVE' | 'CAPTURED' | 'RELEASED' | 'EXPIRED';

export type DisputeStatus =
  | 'OPEN'
  | 'UNDER_REVIEW'
  | 'EVIDENCE_REQUIRED'
  | 'RESOLVED_FAVOR_CUSTOMER'
  | 'RESOLVED_FAVOR_MERCHANT'
  | 'CLOSED';

export type ReconciliationStatus = 'MATCHED' | 'MISSING_INTERNAL' | 'MISSING_PROVIDER' | 'AMOUNT_MISMATCH' | 'RESOLVED';

export type RiskSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'STEPUP_REQUIRED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INSUFFICIENT_FUNDS'
  | 'CURRENCY_MISMATCH'
  | 'INVALID_STATE_TRANSITION'
  | 'ACCOUNT_FROZEN'
  | 'LEDGER_IMBALANCE'
  | 'WEBHOOK_SIGNATURE_INVALID'
  | 'WEBHOOK_REPLAY_DETECTED'
  | 'DUPLICATE_EVENT'
  | 'RATE_LIMITED'
  | 'PROVIDER_ERROR'
  | 'PROVIDER_TIMEOUT'
  | 'AI_DISABLED'
  | 'AI_GUARDRAIL_BLOCKED'
  | 'AI_BUDGET_EXCEEDED'
  | 'APPROVAL_REQUIRED'
  | 'INTERNAL_ERROR';

export interface ApiErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
    requestId: string;
    timestamp: string;
  };
}

export interface ApiSuccessBody<T> {
  data: T;
  meta: {
    requestId: string;
    timestamp: string;
    pagination?: {
      page: number;
      limit: number;
      total: number;
      totalPages: number;
    };
    simulated?: boolean;
  };
}

export function formatMoney(amountCents: number, currency: Currency = 'USD'): string {
  const symbol: Record<Currency, string> = {
    USD: '$',
    EUR: '€',
    GBP: '£',
    INR: '₹',
  };
  const sign = amountCents < 0 ? '-' : '';
  const abs = Math.abs(amountCents);
  const major = Math.floor(abs / 100);
  const minor = String(abs % 100).padStart(2, '0');
  return `${sign}${symbol[currency]}${major.toLocaleString('en-US')}.${minor}`;
}

export const ALLOWED_TRANSACTION_TRANSITIONS: Record<TransactionStatus, readonly TransactionStatus[]> = {
  PENDING: ['PROCESSING', 'SETTLED', 'FAILED', 'CANCELLED'],
  PROCESSING: ['SETTLED', 'FAILED', 'REVERSED'],
  SETTLED: ['REVERSED'],
  FAILED: [],
  REVERSED: [],
  CANCELLED: [],
};

export const ALLOWED_DISPUTE_TRANSITIONS: Record<DisputeStatus, readonly DisputeStatus[]> = {
  OPEN: ['UNDER_REVIEW', 'EVIDENCE_REQUIRED', 'CLOSED'],
  UNDER_REVIEW: ['EVIDENCE_REQUIRED', 'RESOLVED_FAVOR_CUSTOMER', 'RESOLVED_FAVOR_MERCHANT', 'CLOSED'],
  EVIDENCE_REQUIRED: ['UNDER_REVIEW', 'RESOLVED_FAVOR_CUSTOMER', 'RESOLVED_FAVOR_MERCHANT', 'CLOSED'],
  RESOLVED_FAVOR_CUSTOMER: ['CLOSED'],
  RESOLVED_FAVOR_MERCHANT: ['CLOSED'],
  CLOSED: [],
};
