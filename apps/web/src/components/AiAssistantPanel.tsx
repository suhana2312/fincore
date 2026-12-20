'use client';

import { useRef, useState } from 'react';
import { Bot, CheckCircle2, Send, ShieldAlert, Sparkles, StopCircle, ThumbsDown, ThumbsUp, XCircle } from 'lucide-react';
import { API_URL, apiFetch, type UserSession } from '@/lib/api';

interface Citation {
  id: string;
  title: string;
  type: string;
  score?: number;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  status?: string;
  citations?: Citation[];
  stateTransitions?: string[];
  promptVersion?: string;
  requestId?: string;
  confidence?: number;
  feedback?: number;
  approvalRequired?: {
    approvalId: string;
    toolName: string;
    summary: string;
  };
}

interface ApprovalItem {
  id: string;
  tool_name: string;
  summary: string;
  status: string;
  created_at: string;
}

export function AiAssistantPanel({
  session,
  onMutated,
  onSessionRefresh,
}: {
  session: UserSession;
  onMutated: () => void;
  onSessionRefresh?: (tokens: { accessToken: string; refreshToken: string }) => void;
}) {
  const [tab, setTab] = useState<'chat' | 'approvals' | 'tools'>('chat');
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      text: 'Welcome to FinCore Assistant (bounded, grounded sandbox copilot). Ask about your simulated wallet balances, transfer fees & rounding rules, double-entry ledger invariants, or draft a transfer proposal requiring your explicit approval.',
      promptVersion: 'v1.1.0',
      status: 'COMPLETED',
    },
  ]);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [tools, setTools] = useState<Array<{ name: string; category: string; description: string; requiresHumanApproval: boolean }>>([]);
  const abortRef = useRef<AbortController | null>(null);

  const loadApprovals = async () => {
    try {
      const res = await apiFetch<{ approvals: ApprovalItem[] }>('/ai/approvals', { token: session.accessToken });
      setApprovals(res.data.approvals);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load approvals');
    }
  };

  const loadTools = async () => {
    try {
      const res = await apiFetch<{ tools: typeof tools }>('/ai/tools', { token: session.accessToken });
      setTools(res.data.tools);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load MCP tools');
    }
  };

  const tryRefreshToken = async (): Promise<string | null> => {
    try {
      const r = await fetch(`${API_URL}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: session.refreshToken }),
      });
      if (!r.ok) return null;
      const json = await r.json();
      if (json?.data?.accessToken && json?.data?.refreshToken) {
        onSessionRefresh?.({
          accessToken: json.data.accessToken,
          refreshToken: json.data.refreshToken,
        });
        return json.data.accessToken as string;
      }
      return null;
    } catch {
      return null;
    }
  };

  const applyDonePayload = (assistantId: string, payload: Record<string, unknown>) => {
    setMessages((prev) =>
      prev.map((m) =>
        m.id === assistantId
          ? {
              ...m,
              text: String(payload.answer || ''),
              status: String(payload.status || 'COMPLETED'),
              citations: payload.citations as Citation[] | undefined,
              stateTransitions: payload.stateTransitions as string[] | undefined,
              promptVersion: payload.promptVersion as string | undefined,
              requestId: payload.requestId as string | undefined,
              confidence: payload.confidence as number | undefined,
              approvalRequired: payload.approvalRequired as ChatMessage['approvalRequired'],
            }
          : m
      )
    );
    if (payload.approvalRequired) {
      void loadApprovals();
    }
  };

  const handleSend = async (promptOverride?: string) => {
    const text = (promptOverride ?? input).trim();
    if (!text || loading) return;
    setError(null);
    if (!promptOverride) setInput('');
    const userMsg: ChatMessage = { id: `u_${Date.now()}`, role: 'user', text };
    const assistantId = `a_${Date.now()}`;
    setMessages((prev) => [...prev, userMsg, { id: assistantId, role: 'assistant', text: '', status: 'STREAMING' }]);
    setLoading(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      let token = session.accessToken;
      let res = await fetch(`${API_URL}/ai/chat/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ message: text }),
        signal: controller.signal,
      });

      // Attempt one silent token refresh on 401 before giving up
      if (res.status === 401) {
        const refreshed = await tryRefreshToken();
        if (refreshed) {
          token = refreshed;
          res = await fetch(`${API_URL}/ai/chat/stream`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ message: text }),
            signal: controller.signal,
          });
        }
      }

      if (res.status === 401) {
        throw new Error('Your session expired (HTTP 401). Please sign out and sign in again to continue using AI Copilot.');
      }

      // Fallback cleanly to non-streaming /ai/chat if SSE stream is unavailable
      if (!res.ok || !res.body) {
        const fallback = await fetch(`${API_URL}/ai/chat`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ message: text }),
          signal: controller.signal,
        });
        if (!fallback.ok) {
          throw new Error(`AI service unavailable (HTTP ${fallback.status}). Core banking workflows remain unaffected.`);
        }
        const json = await fallback.json();
        applyDonePayload(assistantId, json.data);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() || '';
        for (const block of blocks) {
          const eventLine = block.split('\n').find((l) => l.startsWith('event: '));
          const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          const eventName = eventLine?.replace('event: ', '').trim();
          const payload = JSON.parse(dataLine.replace('data: ', ''));
          if (eventName === 'token') {
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, text: m.text + payload.text } : m))
            );
          } else if (eventName === 'done') {
            applyDonePayload(assistantId, payload);
          }
        }
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, text: m.text + ' [Cancelled by user]', status: 'CANCELLED' } : m))
        );
      } else {
        setError(err instanceof Error ? err.message : 'AI assistant error');
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? { ...m, text: 'AI assistant is temporarily unavailable. All wallet, transfer, and statement features continue working normally.', status: 'DEGRADED' }
              : m
          )
        );
      }
    } finally {
      setLoading(false);
      abortRef.current = null;
    }
  };

  const handleFeedback = async (msg: ChatMessage, rating: 1 | -1) => {
    if (!msg.requestId) return;
    try {
      await apiFetch(`/ai/requests/${msg.requestId}/feedback`, {
        method: 'POST',
        token: session.accessToken,
        body: JSON.stringify({ rating }),
      });
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, feedback: rating } : m)));
    } catch {
      // non-fatal
    }
  };

  const handleApprovalDecision = async (approvalId: string, decision: 'APPROVE' | 'REJECT') => {
    try {
      await apiFetch(`/ai/approvals/${approvalId}/decide`, {
        method: 'POST',
        token: session.accessToken,
        body: JSON.stringify({ decision, note: `Decided in UI by ${session.user.email}` }),
      });
      await loadApprovals();
      onMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to process approval');
    }
  };

  return (
    <div className="flex h-full flex-col rounded-xl border border-fincore-border bg-fincore-panel">
      <div className="flex items-center justify-between border-b border-fincore-border px-4 py-3">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-emerald-400" />
          <h2 className="text-sm font-semibold text-white">FinCore AI Copilot</h2>
          <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
            BOUNDED
          </span>
        </div>
        <div className="flex gap-1 text-xs">
          <button
            type="button"
            onClick={() => setTab('chat')}
            className={`rounded px-2 py-1 ${tab === 'chat' ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-white'}`}
          >
            Chat
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('approvals');
              void loadApprovals();
            }}
            className={`rounded px-2 py-1 ${tab === 'approvals' ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-white'}`}
          >
            Approvals
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('tools');
              void loadTools();
            }}
            className={`rounded px-2 py-1 ${tab === 'tools' ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-white'}`}
          >
            MCP
          </button>
        </div>
      </div>

      {error && (
        <div className="mx-3 mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          {error}
        </div>
      )}

      {tab === 'chat' && (
        <>
          <div className="flex-1 space-y-3 overflow-y-auto p-4 text-xs" style={{ maxHeight: '460px' }}>
            {messages.map((m) => (
              <div
                key={m.id}
                className={`rounded-lg p-3 ${
                  m.role === 'user'
                    ? 'ml-6 bg-cyan-950/60 text-cyan-50 border border-cyan-500/20'
                    : m.status === 'BLOCKED'
                    ? 'bg-rose-950/50 text-rose-100 border border-rose-500/30'
                    : 'bg-slate-900/80 text-slate-200 border border-slate-700/60'
                }`}
              >
                <div className="mb-1 flex items-center justify-between text-[10px] text-slate-400">
                  <span className="flex items-center gap-1 font-medium uppercase tracking-wide">
                    {m.role === 'assistant' && (m.status === 'BLOCKED' ? <ShieldAlert className="h-3 w-3 text-rose-400" /> : <Bot className="h-3 w-3 text-emerald-400" />)}
                    {m.role === 'user' ? 'You' : `Assistant ${m.promptVersion || ''}`}
                  </span>
                  {m.status && <span>{m.status}</span>}
                </div>
                <p className="whitespace-pre-wrap leading-relaxed">{m.text || '...'}</p>

                {m.citations && m.citations.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {m.citations.map((c) => (
                      <span
                        key={c.id}
                        className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-300"
                      >
                        ref:{c.id}
                      </span>
                    ))}
                  </div>
                )}

                {m.stateTransitions && m.stateTransitions.length > 0 && (
                  <div className="mt-1.5 text-[10px] text-slate-500">
                    State: {m.stateTransitions.join(' → ')}
                  </div>
                )}

                {m.approvalRequired && (
                  <div className="mt-2 rounded border border-amber-500/40 bg-amber-500/10 p-2">
                    <p className="text-[11px] font-medium text-amber-200">
                      Human Approval Required: {m.approvalRequired.summary}
                    </p>
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        onClick={() => void handleApprovalDecision(m.approvalRequired!.approvalId, 'APPROVE')}
                        className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
                      >
                        <CheckCircle2 className="h-3 w-3" /> Approve & Execute
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleApprovalDecision(m.approvalRequired!.approvalId, 'REJECT')}
                        className="inline-flex items-center gap-1 rounded bg-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-600"
                      >
                        <XCircle className="h-3 w-3" /> Reject
                      </button>
                    </div>
                  </div>
                )}

                {m.role === 'assistant' && m.requestId && (
                  <div className="mt-2 flex items-center gap-2 text-[10px] text-slate-500">
                    <span>Helpful?</span>
                    <button
                      type="button"
                      aria-label="Helpful"
                      onClick={() => void handleFeedback(m, 1)}
                      className={`hover:text-emerald-400 ${m.feedback === 1 ? 'text-emerald-400' : ''}`}
                    >
                      <ThumbsUp className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      aria-label="Not helpful"
                      onClick={() => void handleFeedback(m, -1)}
                      className={`hover:text-rose-400 ${m.feedback === -1 ? 'text-rose-400' : ''}`}
                    >
                      <ThumbsDown className="h-3 w-3" />
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className="border-t border-fincore-border px-3 py-2">
            <div className="mb-2 flex flex-wrap gap-1">
              {['What is my wallet balance?', 'Transfer fees & rounding?', 'Draft transfer $20 to Bob'].map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => void handleSend(q)}
                  className="rounded-full border border-slate-700 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-300 hover:border-emerald-500/50 hover:text-emerald-300"
                >
                  {q}
                </button>
              ))}
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleSend();
              }}
              className="flex gap-2"
            >
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Ask about balances, ledger rules, or draft transfer..."
                className="flex-1 rounded-lg border border-fincore-border bg-slate-950 px-3 py-2 text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
              />
              {loading ? (
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-2 text-xs font-medium text-white hover:bg-rose-500"
                >
                  <StopCircle className="h-3.5 w-3.5" />
                </button>
              ) : (
                <button
                  type="submit"
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-500"
                >
                  <Send className="h-3.5 w-3.5" />
                </button>
              )}
            </form>
          </div>
        </>
      )}

      {tab === 'approvals' && (
        <div className="space-y-2 overflow-y-auto p-4 text-xs" style={{ maxHeight: '500px' }}>
          {approvals.length === 0 ? (
            <p className="text-slate-400">No pending or historical AI action proposals.</p>
          ) : (
            approvals.map((a) => (
              <div key={a.id} className="rounded-lg border border-fincore-border bg-slate-900/70 p-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-[11px] text-cyan-300">{a.tool_name}</span>
                  <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px]">{a.status}</span>
                </div>
                <p className="mt-1 text-slate-200">{a.summary}</p>
                {a.status === 'PENDING_APPROVAL' && (
                  <div className="mt-2 flex gap-2">
                    <button
                      type="button"
                      onClick={() => void handleApprovalDecision(a.id, 'APPROVE')}
                      className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white"
                    >
                      Approve & Execute
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleApprovalDecision(a.id, 'REJECT')}
                      className="rounded bg-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-200"
                    >
                      Reject
                    </button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'tools' && (
        <div className="space-y-2 overflow-y-auto p-4 text-xs" style={{ maxHeight: '500px' }}>
          <p className="text-[11px] text-slate-400">Authorized MCP-compatible tools for role <strong className="text-white">{session.user.role}</strong>:</p>
          {tools.map((t) => (
            <div key={t.name} className="rounded-lg border border-fincore-border bg-slate-900/70 p-3">
              <div className="flex items-center justify-between">
                <span className="font-mono font-medium text-emerald-300">{t.name}</span>
                <span className={`rounded px-1.5 py-0.5 text-[10px] ${t.category === 'write_action' ? 'bg-amber-500/20 text-amber-300' : 'bg-cyan-500/20 text-cyan-300'}`}>
                  {t.category}{t.requiresHumanApproval ? ' · approval' : ''}
                </span>
              </div>
              <p className="mt-1 text-slate-400">{t.description}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
