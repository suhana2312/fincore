import { Router } from 'express';
import { z } from 'zod';
import { FINCORE_MCP_TOOLS, OPS_ROLES } from '@fincore/contracts';
import { db } from '../db/database';
import { AppError } from '../lib/observability';
import { asyncHandler, rateLimit, requireAuth, requireRoles, sendSuccess } from '../middleware';
import {
  aiRuntimeState,
  decideAiApproval,
  executeMcpTool,
  loadActivePrompt,
  retrieveAuthorizedChunks,
  runAgentWorkflow,
} from '../services/ai';

export const aiRouter = Router();

const chatSchema = z.object({
  message: z.string().min(1).max(1500),
});

aiRouter.get(
  '/tools',
  requireAuth,
  asyncHandler(async (req, res) => {
    const visible = FINCORE_MCP_TOOLS.filter((t) => t.allowedRoles.includes(req.user!.role));
    sendSuccess(req, res, {
      protocol: 'mcp-compatible-v1',
      tools: visible,
    });
  })
);

aiRouter.post(
  '/mcp/call',
  requireAuth,
  rateLimit('mcp_call', 30),
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        toolName: z.string().min(1),
        arguments: z.record(z.unknown()).default({}),
      })
      .parse(req.body);
    const result = await executeMcpTool({
      toolName: body.toolName,
      args: body.arguments,
      userId: req.user!.userId,
      tenantId: req.user!.tenantId,
      role: req.user!.role,
      correlationId: req.requestId,
    });
    sendSuccess(req, res, { toolName: body.toolName, result });
  })
);

aiRouter.post(
  '/chat',
  requireAuth,
  rateLimit('ai_chat', 30),
  asyncHandler(async (req, res) => {
    const body = chatSchema.parse(req.body);
    const result = await runAgentWorkflow({
      userId: req.user!.userId,
      tenantId: req.user!.tenantId,
      role: req.user!.role,
      message: body.message,
      correlationId: req.requestId,
    });
    sendSuccess(req, res, result);
  })
);

// Progressive SSE streaming response for Assessment 01 AI Extension
aiRouter.post(
  '/chat/stream',
  requireAuth,
  rateLimit('ai_chat_stream', 30),
  asyncHandler(async (req, res) => {
    const body = chatSchema.parse(req.body);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const result = await runAgentWorkflow({
      userId: req.user!.userId,
      tenantId: req.user!.tenantId,
      role: req.user!.role,
      message: body.message,
      correlationId: req.requestId,
    });

    res.write(`event: metadata\ndata: ${JSON.stringify({ requestId: result.requestId, workflowId: result.workflowId, stateTransitions: result.stateTransitions, status: result.status })}\n\n`);

    const chunks = result.answer.match(/.{1,48}(\s|$)/g) || [result.answer];
    for (const part of chunks) {
      res.write(`event: token\ndata: ${JSON.stringify({ text: part })}\n\n`);
    }

    res.write(`event: done\ndata: ${JSON.stringify(result)}\n\n`);
    res.end();
  })
);

aiRouter.post(
  '/requests/:id/feedback',
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = z.object({ rating: z.union([z.literal(-1), z.literal(1)]), note: z.string().max(400).optional() }).parse(req.body);
    const row = await db.queryOne<{ id: string; user_id: string }>('SELECT id, user_id FROM ai_requests WHERE id = $1', [req.params.id]);
    if (!row) throw new AppError(404, 'NOT_FOUND', 'AI request not found');
    if (row.user_id !== req.user!.userId && !OPS_ROLES.includes(req.user!.role)) {
      throw new AppError(403, 'FORBIDDEN', 'Cannot submit feedback on another user request');
    }
    await db.execute('UPDATE ai_requests SET feedback_rating = $1, feedback_note = $2 WHERE id = $3', [body.rating, body.note ?? null, row.id]);
    sendSuccess(req, res, { id: row.id, rating: body.rating });
  })
);

aiRouter.get(
  '/approvals',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isOps = OPS_ROLES.includes(req.user!.role);
    const rows = isOps
      ? await db.query('SELECT * FROM ai_approvals ORDER BY created_at DESC LIMIT 50')
      : await db.query('SELECT * FROM ai_approvals WHERE requested_by_user_id = $1 ORDER BY created_at DESC LIMIT 50', [
          req.user!.userId,
        ]);
    sendSuccess(req, res, { approvals: rows });
  })
);

aiRouter.post(
  '/approvals/:id/decide',
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = z.object({ decision: z.enum(['APPROVE', 'REJECT']), note: z.string().max(300).optional() }).parse(req.body);
    const outcome = await decideAiApproval({
      approvalId: req.params.id,
      decision: body.decision,
      note: body.note,
      actorUserId: req.user!.userId,
      actorRole: req.user!.role,
      actorTenantId: req.user!.tenantId,
      correlationId: req.requestId,
    });
    sendSuccess(req, res, outcome);
  })
);

aiRouter.get(
  '/knowledge/search',
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) throw new AppError(400, 'VALIDATION_ERROR', 'Query parameter q must be at least 2 characters');
    const chunks = await retrieveAuthorizedChunks({ query: q, role: req.user!.role, tenantId: req.user!.tenantId, topK: 5 });
    sendSuccess(req, res, { chunks });
  })
);

aiRouter.get(
  '/history',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isOps = OPS_ROLES.includes(req.user!.role);
    const rows = isOps
      ? await db.query('SELECT id, correlation_id, user_id, role, provider, model, prompt_version, intent, status, latency_ms, input_tokens, output_tokens, feedback_rating, created_at FROM ai_requests ORDER BY created_at DESC LIMIT 50')
      : await db.query('SELECT id, correlation_id, provider, model, prompt_version, intent, status, latency_ms, cited_sources_json, feedback_rating, created_at FROM ai_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 25', [req.user!.userId]);
    sendSuccess(req, res, { requests: rows });
  })
);

aiRouter.get(
  '/config',
  requireAuth,
  asyncHandler(async (req, res) => {
    const activePrompt = loadActivePrompt();
    sendSuccess(req, res, {
      ...aiRuntimeState,
      activePromptOwner: activePrompt.owner,
      activePromptRationale: activePrompt.changeRationale,
    });
  })
);

// Feature-flag toggle / prompt version rollback (Assessment 10, 14, 15)
aiRouter.patch(
  '/config',
  requireAuth,
  requireRoles('platform_admin', 'finance_admin'),
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        enabled: z.boolean().optional(),
        activePromptVersion: z.enum(['v1.0.0', 'v1.1.0']).optional(),
      })
      .parse(req.body);
    if (body.enabled !== undefined) aiRuntimeState.enabled = body.enabled;
    if (body.activePromptVersion) aiRuntimeState.activePromptVersion = body.activePromptVersion;
    sendSuccess(req, res, aiRuntimeState);
  })
);
