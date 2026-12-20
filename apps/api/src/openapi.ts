import { FINCORE_MCP_TOOLS } from '@fincore/contracts';

export function buildOpenApiSpec(serverUrl = 'http://localhost:4000') {
  return {
    openapi: '3.1.0',
    info: {
      title: 'FinCore — Digital Wallet, Double-Entry Ledger & Payment Processing API',
      version: '1.0.0',
      description:
        'Simulated FinTech & Digital Banking platform delivering double-entry immutable ledger, atomic transfers with idempotency keys, HMAC-signed webhooks, MFA step-up authorization, risk analytics, and bounded AI/agentic MCP tooling. No real funds or banking credentials are used.',
    },
    servers: [{ url: serverUrl }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
      schemas: {
        ErrorEnvelope: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
                requestId: { type: 'string' },
                timestamp: { type: 'string' },
              },
              required: ['code', 'message', 'requestId', 'timestamp'],
            },
          },
        },
        TransferRequest: {
          type: 'object',
          required: ['fromWalletId', 'toWalletId', 'amountCents', 'currency'],
          properties: {
            fromWalletId: { type: 'string' },
            toWalletId: { type: 'string' },
            amountCents: { type: 'integer', minimum: 1, maximum: 10000000 },
            currency: { type: 'string', enum: ['USD', 'EUR', 'GBP', 'INR'] },
            memo: { type: 'string', maxLength: 140 },
          },
        },
        McpToolCatalog: {
          type: 'array',
          items: { type: 'object' },
          example: FINCORE_MCP_TOOLS.map((t) => ({ name: t.name, category: t.category, requiresHumanApproval: t.requiresHumanApproval })),
        },
      },
    },
    paths: {
      '/health': { get: { summary: 'Liveness probe', responses: { '200': { description: 'OK' } } } },
      '/ready': { get: { summary: 'Readiness probe (DB connectivity)', responses: { '200': { description: 'Ready' }, '503': { description: 'Not ready' } } } },
      '/metrics': { get: { summary: 'Prometheus-format metrics', responses: { '200': { description: 'Metrics text' } } } },
      '/api/v1/auth/register': { post: { tags: ['Auth'], summary: 'Register customer and provision simulated USD wallet', responses: { '201': { description: 'Created' } } } },
      '/api/v1/auth/login': { post: { tags: ['Auth'], summary: 'Login and obtain JWT + refresh token', responses: { '200': { description: 'OK' }, '401': { description: 'Unauthorized' } } } },
      '/api/v1/auth/refresh': { post: { tags: ['Auth'], summary: 'Rotate refresh token and issue new access token', responses: { '200': { description: 'OK' } } } },
      '/api/v1/auth/mfa/verify': { post: { tags: ['Auth'], summary: 'Simulated MFA OTP verification for sensitive-action step-up', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Step-up active' } } } },
      '/api/v1/auth/logout': { post: { tags: ['Auth'], summary: 'Revoke active session and logout', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Revoked' } } } },
      '/api/v1/auth/sessions': { get: { tags: ['Auth'], summary: 'List user sessions', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/auth/sessions/{id}': { delete: { tags: ['Auth'], summary: 'Revoke specific session', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Revoked' } } } },
      '/api/v1/profile': {
        get: { tags: ['Profile'], summary: 'Get customer profile and transfer limits', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } },
        patch: { tags: ['Profile'], summary: 'Update profile preferences (strictly rejects role/limit mass assignment)', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Updated' } } },
      },
      '/api/v1/wallets': {
        get: { tags: ['Accounts'], summary: 'List wallets', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } },
        post: { tags: ['Accounts'], summary: 'Create wallet', security: [{ bearerAuth: [] }], responses: { '201': { description: 'Created' } } },
      },
      '/api/v1/beneficiaries': {
        get: { tags: ['Accounts'], summary: 'List beneficiaries', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } },
        post: { tags: ['Accounts'], summary: 'Add beneficiary', security: [{ bearerAuth: [] }], responses: { '201': { description: 'Created' } } },
      },
      '/api/v1/statements/{walletId}': { get: { tags: ['Statements'], summary: 'Wallet statement (JSON or ?format=csv)', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/deposits': { post: { tags: ['Ledger'], summary: 'Simulated sandbox deposit', security: [{ bearerAuth: [] }], responses: { '201': { description: 'Settled' } } } },
      '/api/v1/transfers': {
        get: { tags: ['Ledger'], summary: 'List explicit transfers table rows', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } },
        post: {
          tags: ['Ledger'],
          summary: 'Atomic double-entry transfer (Idempotency-Key supported; >$1000 requires MFA step-up)',
          security: [{ bearerAuth: [] }],
          parameters: [{ name: 'Idempotency-Key', in: 'header', schema: { type: 'string' } }],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/TransferRequest' } } } },
          responses: { '201': { description: 'Settled or replayed' }, '409': { description: 'Insufficient funds or idempotency conflict' } },
        },
      },
      '/api/v1/transactions': { get: { tags: ['Ledger'], summary: 'Paginated transaction history', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/transactions/{id}': { get: { tags: ['Ledger'], summary: 'Transaction with balanced ledger_entries legs', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/transactions/{id}/reverse': { post: { tags: ['Ledger'], summary: 'Compensating reversal (Finance Admin + MFA step-up)', security: [{ bearerAuth: [] }], responses: { '201': { description: 'Reversed' } } } },
      '/api/v1/payment-intents': {
        get: { tags: ['Payments'], summary: 'List payment intents', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } },
        post: { tags: ['Payments'], summary: 'Create payment intent', security: [{ bearerAuth: [] }], responses: { '201': { description: 'Created' } } },
      },
      '/api/v1/payment-intents/{id}/confirm': { post: { tags: ['Payments'], summary: 'Confirm simulated payment intent', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Confirmed' } } } },
      '/api/v1/payment-intents/{id}/refund': { post: { tags: ['Payments'], summary: 'Full or partial refund (Finance Admin + MFA step-up)', security: [{ bearerAuth: [] }], responses: { '201': { description: 'Refunded' } } } },
      '/api/v1/disputes': {
        get: { tags: ['Disputes'], summary: 'List disputes', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } },
        post: { tags: ['Disputes'], summary: 'Open dispute on settled transaction', security: [{ bearerAuth: [] }], responses: { '201': { description: 'Opened' } } },
      },
      '/api/v1/webhooks/provider': {
        post: {
          tags: ['Webhooks'],
          summary: 'HMAC-SHA256 verified webhook receiver with replay window and event_id deduplication',
          parameters: [
            { name: 'x-fincore-timestamp', in: 'header', required: true, schema: { type: 'string' } },
            { name: 'x-fincore-signature', in: 'header', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Processed or duplicate ignored' }, '401': { description: 'Invalid signature or replay' } },
        },
      },
      '/api/v1/ops/overview': { get: { tags: ['Ops'], summary: 'Operations metrics & integrity summary', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/ops/ledger/integrity': { get: { tags: ['Ops'], summary: 'Verify SUM(DEBIT) == SUM(CREDIT) invariant', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/ops/risk-alerts': { get: { tags: ['Ops'], summary: 'Risk decision-support alerts', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/ops/reconciliation': { get: { tags: ['Ops'], summary: 'Reconciliation records and settlements', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/ops/reconciliation/{id}/resolve': { patch: { tags: ['Ops'], summary: 'Resolve reconciliation discrepancy (Finance Admin + MFA step-up)', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Resolved' } } } },
      '/api/v1/ops/jobs/{id}/retry': { post: { tags: ['Ops'], summary: 'Retry FAILED or DEAD_LETTER background job', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Queued' } } } },
      '/api/v1/ops/incidents': { get: { tags: ['Incidents'], summary: 'List simulated/active incidents', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/ops/incidents/simulate': { post: { tags: ['Incidents'], summary: 'Execute controlled incident simulation', security: [{ bearerAuth: [] }], responses: { '201': { description: 'Created' } } } },
      '/api/v1/ops/incidents/{id}/resolve': { post: { tags: ['Incidents'], summary: 'Resolve incident with Finance Admin + MFA step-up approval', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Resolved' } } } },
      '/api/v1/refunds': { get: { tags: ['Ledger'], summary: 'List explicit refunds and reversals', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/ops/audit-logs': { get: { tags: ['Ops'], summary: 'Immutable audit trail', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/ai/chat': { post: { tags: ['AI & Agent'], summary: 'Bounded grounded agent workflow', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/ai/chat/stream': { post: { tags: ['AI & Agent'], summary: 'SSE streaming grounded assistant', security: [{ bearerAuth: [] }], responses: { '200': { description: 'SSE stream' } } } },
      '/api/v1/ai/tools': { get: { tags: ['AI & Agent'], summary: 'MCP-compatible tool JSON schema catalog', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/ai/mcp/call': { post: { tags: ['AI & Agent'], summary: 'Invoke authorized read-only MCP tool', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' }, '409': { description: 'Human approval required' } } } },
      '/api/v1/ai/approvals': { get: { tags: ['AI & Agent'], summary: 'List human-in-the-loop proposals', security: [{ bearerAuth: [] }], responses: { '200': { description: 'OK' } } } },
      '/api/v1/ai/approvals/{id}/decide': { post: { tags: ['AI & Agent'], summary: 'Approve or reject agent write proposal', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Executed or rejected' } } } },
    },
    'x-mcp-tools': FINCORE_MCP_TOOLS,
  };
}
