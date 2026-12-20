import type { UserRole } from './index';

export interface McpToolDefinition {
  name: string;
  version: string;
  description: string;
  category: 'read_only' | 'write_action';
  requiresHumanApproval: boolean;
  allowedRoles: readonly UserRole[];
  timeoutMs: number;
  idempotent: boolean;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  errorCodes: readonly string[];
  compensatingAction?: string;
}

export const FINCORE_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'get_wallet_balances',
    version: '1.0.0',
    description: 'Read simulated wallet balances and available funds for the authenticated user or authorized ops target.',
    category: 'read_only',
    requiresHumanApproval: false,
    allowedRoles: ['customer', 'support_agent', 'operations_analyst', 'finance_admin', 'platform_admin'],
    timeoutMs: 2500,
    idempotent: true,
    inputSchema: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: 'Optional target userId (ops roles only; ignored/denied for other customers).' },
        currency: { type: 'string', enum: ['USD', 'EUR', 'GBP', 'INR'] },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        wallets: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              currency: { type: 'string' },
              postedBalanceCents: { type: 'integer' },
              heldBalanceCents: { type: 'integer' },
              availableBalanceCents: { type: 'integer' },
              status: { type: 'string' },
            },
            required: ['id', 'currency', 'availableBalanceCents', 'status'],
          },
        },
        simulated: { type: 'boolean' },
      },
      required: ['wallets', 'simulated'],
    },
    errorCodes: ['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND'],
  },
  {
    name: 'search_transactions',
    version: '1.0.0',
    description: 'Search authorized double-entry transactions with optional type, status, currency, and limit filters.',
    category: 'read_only',
    requiresHumanApproval: false,
    allowedRoles: ['customer', 'support_agent', 'operations_analyst', 'finance_admin', 'platform_admin'],
    timeoutMs: 3000,
    idempotent: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 100 },
        status: { type: 'string', enum: ['PENDING', 'PROCESSING', 'SETTLED', 'FAILED', 'REVERSED', 'CANCELLED'] },
        type: { type: 'string', enum: ['DEPOSIT', 'TRANSFER', 'PAYMENT_INTENT', 'FEE', 'REFUND', 'REVERSAL', 'SETTLEMENT', 'PROMO_CREDIT'] },
        limit: { type: 'integer', minimum: 1, maximum: 25 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        transactions: { type: 'array' },
        total: { type: 'integer' },
      },
      required: ['transactions', 'total'],
    },
    errorCodes: ['UNAUTHORIZED', 'FORBIDDEN', 'VALIDATION_ERROR'],
  },
  {
    name: 'search_knowledge_base',
    version: '1.0.0',
    description: 'Retrieve tenant- and role-filtered FinCore policy, dispute, fee, and ledger documentation chunks with source citations.',
    category: 'read_only',
    requiresHumanApproval: false,
    allowedRoles: ['customer', 'support_agent', 'operations_analyst', 'finance_admin', 'platform_admin'],
    timeoutMs: 3000,
    idempotent: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 2, maxLength: 300 },
        topK: { type: 'integer', minimum: 1, maximum: 8 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        chunks: { type: 'array' },
      },
      required: ['chunks'],
    },
    errorCodes: ['UNAUTHORIZED', 'VALIDATION_ERROR'],
  },
  {
    name: 'check_ledger_integrity',
    version: '1.0.0',
    description: 'Verify the double-entry ledger invariant (sum of debits equals sum of credits per currency and per transaction).',
    category: 'read_only',
    requiresHumanApproval: false,
    allowedRoles: ['operations_analyst', 'finance_admin', 'platform_admin'],
    timeoutMs: 3500,
    idempotent: true,
    inputSchema: {
      type: 'object',
      properties: {
        currency: { type: 'string', enum: ['USD', 'EUR', 'GBP', 'INR'] },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        balanced: { type: 'boolean' },
        imbalancedTransactions: { type: 'integer' },
        currencies: { type: 'array' },
      },
      required: ['balanced', 'imbalancedTransactions'],
    },
    errorCodes: ['UNAUTHORIZED', 'FORBIDDEN'],
  },
  {
    name: 'propose_transfer_draft',
    version: '1.0.0',
    description: 'Create a bounded transfer proposal awaiting explicit human approval before any ledger debit occurs.',
    category: 'write_action',
    requiresHumanApproval: true,
    allowedRoles: ['customer', 'finance_admin', 'platform_admin'],
    timeoutMs: 3500,
    idempotent: true,
    inputSchema: {
      type: 'object',
      properties: {
        fromWalletId: { type: 'string', minLength: 1 },
        toWalletId: { type: 'string', minLength: 1 },
        amountCents: { type: 'integer', minimum: 1, maximum: 10000000 },
        currency: { type: 'string', enum: ['USD', 'EUR', 'GBP', 'INR'] },
        memo: { type: 'string', maxLength: 140 },
        idempotencyKey: { type: 'string', minLength: 8, maxLength: 100 },
      },
      required: ['fromWalletId', 'toWalletId', 'amountCents', 'currency', 'idempotencyKey'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        approvalId: { type: 'string' },
        status: { type: 'string', enum: ['PENDING_APPROVAL'] },
        feeEstimateCents: { type: 'integer' },
      },
      required: ['approvalId', 'status'],
    },
    errorCodes: ['UNAUTHORIZED', 'FORBIDDEN', 'VALIDATION_ERROR', 'INSUFFICIENT_FUNDS', 'APPROVAL_REQUIRED'],
    compensatingAction: 'Reject approval proposal before execution, or execute reverse_transaction after settlement.',
  },
  {
    name: 'open_dispute_draft',
    version: '1.0.0',
    description: 'Prepare a simulated transaction dispute case awaiting explicit user confirmation before submission.',
    category: 'write_action',
    requiresHumanApproval: true,
    allowedRoles: ['customer', 'support_agent', 'operations_analyst', 'finance_admin', 'platform_admin'],
    timeoutMs: 3500,
    idempotent: true,
    inputSchema: {
      type: 'object',
      properties: {
        transactionId: { type: 'string', minLength: 1 },
        reason: { type: 'string', enum: ['UNAUTHORIZED', 'DUPLICATE_CHARGE', 'AMOUNT_ERROR', 'SERVICE_NOT_RECEIVED', 'OTHER'] },
        description: { type: 'string', minLength: 10, maxLength: 500 },
        idempotencyKey: { type: 'string', minLength: 8, maxLength: 100 },
      },
      required: ['transactionId', 'reason', 'description', 'idempotencyKey'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        approvalId: { type: 'string' },
        status: { type: 'string', enum: ['PENDING_APPROVAL'] },
      },
      required: ['approvalId', 'status'],
    },
    errorCodes: ['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'VALIDATION_ERROR'],
    compensatingAction: 'Reject approval proposal or transition dispute to CLOSED with audit reason.',
  },
];
