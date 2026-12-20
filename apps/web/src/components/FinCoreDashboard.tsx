'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  CreditCard,
  Download,
  FileText,
  KeyRound,
  LogOut,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserCircle2,
  Users,
  Wallet as WalletIcon,
} from 'lucide-react';
import {
  API_URL,
  ENV_LABEL,
  apiFetch,
  estimateFeeCents,
  formatCents,
  type LedgerEntry,
  type Transaction,
  type UserSession,
  type Wallet,
} from '@/lib/api';
import { AiAssistantPanel } from '@/components/AiAssistantPanel';

const DEMO_ACCOUNTS = [
  { label: 'Customer (Alice)', email: 'alice@fincore.sim', password: 'FinCore!User2026', role: 'customer' },
  { label: 'Merchant (Bob)', email: 'bob@fincore.sim', password: 'FinCore!User2026', role: 'customer' },
  { label: 'Support Agent', email: 'support@fincore.sim', password: 'FinCore!Ops2026', role: 'support_agent' },
  { label: 'Ops Analyst', email: 'analyst@fincore.sim', password: 'FinCore!Ops2026', role: 'operations_analyst' },
  { label: 'Finance Admin', email: 'finance@fincore.sim', password: 'FinCore!Admin2026', role: 'finance_admin' },
  { label: 'Platform Admin', email: 'admin@fincore.sim', password: 'FinCore!Admin2026', role: 'platform_admin' },
];

const OPS_ROLES = ['support_agent', 'operations_analyst', 'finance_admin', 'platform_admin'];
const FINANCE_ROLES = ['finance_admin', 'platform_admin'];

export default function FinCoreDashboard() {
  const qc = useQueryClient();
  const [session, setSession] = useState<UserSession | null>(null);
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [authEmail, setAuthEmail] = useState('alice@fincore.sim');
  const [authPassword, setAuthPassword] = useState('FinCore!User2026');
  const [authFullName, setAuthFullName] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);

  const [activeTab, setActiveTab] = useState<'overview' | 'transfers' | 'payments' | 'disputes' | 'profile' | 'ops'>('overview');
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Filters & forms
  const [txStatusFilter, setTxStatusFilter] = useState('');
  const [txTypeFilter, setTxTypeFilter] = useState('');
  const [txPage, setTxPage] = useState(1);

  const [transferForm, setTransferForm] = useState({ fromWalletId: 'acc_alice_usd', toWalletId: 'acc_bob_usd', amountDollars: '25.00', memo: 'Simulated invoice settlement' });
  const [depositAmount, setDepositAmount] = useState('250.00');
  const [newWalletForm, setNewWalletForm] = useState({ label: '', currency: 'USD' as 'USD' | 'EUR' | 'GBP' | 'INR' });
  const [benForm, setBenForm] = useState({ nickname: '', recipientName: '', targetAccountNumber: 'FC-2001-0001-USD' });
  const [piForm, setPiForm] = useState({ merchantName: 'Apex Hosting Sandbox', description: 'Monthly compute sandbox', amountDollars: '49.00' });
  const [disputeForm, setDisputeForm] = useState({ transactionId: '', reason: 'DUPLICATE_CHARGE', description: 'Investigating duplicate simulated charge on statement.' });
  const [profileForm, setProfileForm] = useState({ fullName: '', phone: '', preferredCurrency: 'USD', countryCode: 'US' });
  const [mfaCode, setMfaCode] = useState('123456');
  const [expandedTxId, setExpandedTxId] = useState<string | null>(null);
  const [expandedEntries, setExpandedEntries] = useState<LedgerEntry[]>([]);

  const showToast = (type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    setTimeout(() => setToast(null), 6000);
  };

  const handleLogin = async (email = authEmail, password = authPassword) => {
    setAuthError(null);
    setAuthBusy(true);
    try {
      const res = await apiFetch<UserSession>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      setSession(res.data);
      setActiveTab(OPS_ROLES.includes(res.data.user.role) ? 'ops' : 'overview');
      setProfileForm({ fullName: res.data.user.fullName, phone: '', preferredCurrency: 'USD', countryCode: 'US' });
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthBusy(true);
    try {
      const res = await apiFetch<UserSession>('/auth/register', {
        method: 'POST',
        body: JSON.stringify({ email: authEmail, password: authPassword, fullName: authFullName }),
      });
      setSession(res.data);
      setActiveTab('overview');
      setProfileForm({ fullName: res.data.user.fullName, phone: '', preferredCurrency: 'USD', countryCode: 'US' });
      showToast('ok', 'Simulated customer account & USD wallet created.');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Registration failed');
    } finally {
      setAuthBusy(false);
    }
  };

  // Properly revokes server session before clearing UI state
  const handleLogout = async () => {
    if (session) {
      try {
        await apiFetch('/auth/logout', { method: 'POST', token: session.accessToken });
      } catch {
        // Proceed clearing client session even if token already expired
      }
    }
    setSession(null);
    qc.clear();
  };

  const isOps = Boolean(session && OPS_ROLES.includes(session.user.role));
  const isFinance = Boolean(session && FINANCE_ROLES.includes(session.user.role));

  const walletsQ = useQuery({
    queryKey: ['wallets', session?.user.id],
    enabled: Boolean(session),
    queryFn: () => apiFetch<{ wallets: Wallet[] }>(isOps ? '/wallets?scope=all' : '/wallets', { token: session!.accessToken }),
  });

  const txsQ = useQuery({
    queryKey: ['transactions', session?.user.id, txStatusFilter, txTypeFilter, txPage],
    enabled: Boolean(session),
    queryFn: () => {
      const qs = new URLSearchParams({ limit: '15', page: String(txPage) });
      if (txStatusFilter) qs.set('status', txStatusFilter);
      if (txTypeFilter) qs.set('type', txTypeFilter);
      return apiFetch<{ transactions: Transaction[] }>(`/transactions?${qs.toString()}`, { token: session!.accessToken });
    },
  });

  const benQ = useQuery({
    queryKey: ['beneficiaries', session?.user.id],
    enabled: Boolean(session),
    queryFn: () => apiFetch<{ beneficiaries: Array<{ id: string; nickname: string; recipient_name: string; target_account_number: string; currency: string }> }>('/beneficiaries', { token: session!.accessToken }),
  });

  const piQ = useQuery({
    queryKey: ['payment-intents', session?.user.id],
    enabled: Boolean(session),
    queryFn: () => apiFetch<{ paymentIntents: Array<{ id: string; merchant_name: string; description: string; amount_cents: number; refunded_cents: number; fee_cents: number; currency: string; status: string }> }>('/payment-intents', { token: session!.accessToken }),
  });

  const disputesQ = useQuery({
    queryKey: ['disputes', session?.user.id],
    enabled: Boolean(session),
    queryFn: () => apiFetch<{ disputes: Array<{ id: string; transaction_id: string; amount_cents: number; currency: string; reason: string; status: string; description: string }> }>('/disputes', { token: session!.accessToken }),
  });

  const profileQ = useQuery({
    queryKey: ['profile', session?.user.id],
    enabled: Boolean(session && activeTab === 'profile'),
    queryFn: () => apiFetch<{ profile: { full_name: string; phone: string | null; email: string; kyc_tier: string; daily_transfer_limit_cents: number; single_transfer_limit_cents: number; preferred_currency: string; country_code: string } }>('/profile', { token: session!.accessToken }),
  });

  const sessionsQ = useQuery({
    queryKey: ['sessions', session?.user.id],
    enabled: Boolean(session && activeTab === 'profile'),
    queryFn: () => apiFetch<{ currentSessionId: string; sessions: Array<{ id: string; user_agent: string; ip_address: string; revoked_at: string | null; created_at: string }> }>('/auth/sessions', { token: session!.accessToken }),
  });

  const opsOverviewQ = useQuery({
    queryKey: ['ops-overview', session?.user.id],
    enabled: Boolean(session && isOps),
    queryFn: () => apiFetch<Record<string, unknown>>('/ops/overview', { token: session!.accessToken }),
  });

  const riskQ = useQuery({
    queryKey: ['risk-alerts', session?.user.id],
    enabled: Boolean(session && isOps),
    queryFn: () => apiFetch<{ disclaimer: string; alerts: Array<{ id: string; transaction_id: string | null; risk_score: number; severity: string; explanation: string; status: string }> }>('/ops/risk-alerts', { token: session!.accessToken }),
  });

  const reconQ = useQuery({
    queryKey: ['reconciliation', session?.user.id],
    enabled: Boolean(session && isOps),
    queryFn: () => apiFetch<{ records: Array<{ id: string; provider_event_id: string; currency: string; internal_cents: number; provider_cents: number; discrepancy_cents: number; status: string; note: string }> }>('/ops/reconciliation', { token: session!.accessToken }),
  });

  const incidentsQ = useQuery({
    queryKey: ['incidents', session?.user.id],
    enabled: Boolean(session && isOps),
    queryFn: () => apiFetch<{ incidents: Array<{ id: string; scenario: string; severity: string; status: string; summary: string; detection_signal: string; created_at: string }> }>('/ops/incidents', { token: session!.accessToken }),
  });

  const auditQ = useQuery({
    queryKey: ['audit-logs', session?.user.id],
    enabled: Boolean(session && isOps && activeTab === 'ops'),
    queryFn: () => apiFetch<{ auditLogs: Array<{ id: string; action: string; actor_role: string; resource_type: string; outcome: string; correlation_id: string; created_at: string }> }>('/ops/audit-logs', { token: session!.accessToken }),
  });

  const webhooksQ = useQuery({
    queryKey: ['webhooks', session?.user.id],
    enabled: Boolean(session && isOps && activeTab === 'ops'),
    queryFn: () => apiFetch<{ webhookEvents: Array<{ id: string; event_id: string; event_type: string; signature_valid: number; processing_status: string; received_at: string }> }>('/ops/webhooks', { token: session!.accessToken }),
  });

  const refreshAll = () => {
    void qc.invalidateQueries();
  };

  // Authenticated CSV download (fixes broken unauthenticated window.open bug)
  const handleDownloadCsv = async (walletId: string) => {
    try {
      const res = await fetch(`${API_URL}/statements/${walletId}?format=csv`, {
        headers: { Authorization: `Bearer ${session!.accessToken}` },
      });
      if (!res.ok) throw new Error(`CSV download failed (HTTP ${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `fincore-statement-${walletId}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast('ok', `Downloaded CSV statement for ${walletId}.`);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Statement download failed');
    }
  };

  const inspectTransaction = async (txId: string) => {
    if (expandedTxId === txId) {
      setExpandedTxId(null);
      return;
    }
    try {
      const res = await apiFetch<{ entries: LedgerEntry[] }>(`/transactions/${txId}`, { token: session!.accessToken });
      setExpandedEntries(res.data.entries);
      setExpandedTxId(txId);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to load ledger entries');
    }
  };

  const handleMfaStepUp = async () => {
    try {
      await apiFetch('/auth/mfa/verify', {
        method: 'POST',
        token: session!.accessToken,
        body: JSON.stringify({ code: mfaCode }),
      });
      setSession((prev) => (prev ? { ...prev, stepupValid: true } : prev));
      showToast('ok', 'Simulated MFA step-up confirmed for 5 minutes.');
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'MFA failed');
    }
  };

  const handleCreateWallet = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/wallets', {
        method: 'POST',
        token: session!.accessToken,
        body: JSON.stringify(newWalletForm),
      });
      setNewWalletForm({ label: '', currency: 'USD' });
      showToast('ok', 'Simulated wallet created.');
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Could not create wallet');
    }
  };

  const handleTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    const amountCents = Math.round(Number.parseFloat(transferForm.amountDollars) * 100);
    if (!Number.isFinite(amountCents) || amountCents <= 0) {
      showToast('err', 'Enter a valid positive transfer amount');
      return;
    }
    const idemKey = `ui_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      const res = await apiFetch<{ transactionId: string }>('/transfers', {
        method: 'POST',
        token: session!.accessToken,
        idempotencyKey: idemKey,
        body: JSON.stringify({
          fromWalletId: transferForm.fromWalletId,
          toWalletId: transferForm.toWalletId,
          amountCents,
          currency: 'USD',
          memo: transferForm.memo,
        }),
      });
      showToast('ok', `Simulated transfer settled (${res.data.transactionId}) · Idempotency-Key: ${idemKey}`);
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Transfer failed');
    }
  };

  const handleReverseTransaction = async (txId: string) => {
    try {
      const res = await apiFetch<{ reversalTransactionId: string }>(`/transactions/${txId}/reverse`, {
        method: 'POST',
        token: session!.accessToken,
        body: JSON.stringify({ reason: `Compensating reversal initiated by ${session!.user.email}` }),
      });
      showToast('ok', `Transaction ${txId} reversed cleanly via ${res.data.reversalTransactionId}.`);
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Reversal failed (MFA step-up required)');
    }
  };

  const handleDeposit = async () => {
    const firstUsd = (walletsQ.data?.data.wallets || []).find((w) => w.currency === 'USD' && w.user_id === session?.user.id);
    if (!firstUsd) return showToast('err', 'No personal USD wallet available');
    const amountCents = Math.round(Number.parseFloat(depositAmount) * 100);
    try {
      await apiFetch('/deposits', {
        method: 'POST',
        token: session!.accessToken,
        body: JSON.stringify({ walletId: firstUsd.id, amountCents, currency: 'USD', memo: 'UI sandbox top-up' }),
      });
      showToast('ok', `Simulated deposit of ${formatCents(amountCents, 'USD')} posted.`);
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Deposit failed');
    }
  };

  const handleAddBeneficiary = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/beneficiaries', {
        method: 'POST',
        token: session!.accessToken,
        body: JSON.stringify({ ...benForm, currency: 'USD' }),
      });
      setBenForm({ nickname: '', recipientName: '', targetAccountNumber: 'FC-2001-0001-USD' });
      showToast('ok', 'Beneficiary added.');
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to add beneficiary');
    }
  };

  const handleRemoveBeneficiary = async (id: string) => {
    try {
      await apiFetch(`/beneficiaries/${id}`, { method: 'DELETE', token: session!.accessToken });
      showToast('ok', 'Beneficiary removed.');
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to remove beneficiary');
    }
  };

  const handleCreateAndConfirmIntent = async (simulateFailure: boolean) => {
    const firstUsd = (walletsQ.data?.data.wallets || []).find((w) => w.currency === 'USD' && w.user_id === session?.user.id);
    if (!firstUsd) return showToast('err', 'Select or create a USD wallet first');
    const amountCents = Math.round(Number.parseFloat(piForm.amountDollars) * 100);
    try {
      const created = await apiFetch<{ id: string }>('/payment-intents', {
        method: 'POST',
        token: session!.accessToken,
        idempotencyKey: `pi_ui_${Date.now()}`,
        body: JSON.stringify({
          walletAccountId: firstUsd.id,
          amountCents,
          currency: 'USD',
          merchantName: piForm.merchantName,
          description: piForm.description,
        }),
      });
      const confirmed = await apiFetch<{ status: string }>(`/payment-intents/${created.data.id}/confirm`, {
        method: 'POST',
        token: session!.accessToken,
        body: JSON.stringify({ simulateFailure }),
      });
      showToast(confirmed.data.status === 'SUCCEEDED' ? 'ok' : 'err', `Payment Intent ${created.data.id}: ${confirmed.data.status}`);
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Payment intent error');
    }
  };

  const handleRefundIntent = async (piId: string) => {
    try {
      const res = await apiFetch<{ status: string }>(`/payment-intents/${piId}/refund`, {
        method: 'POST',
        token: session!.accessToken,
        body: JSON.stringify({ reason: `Approved sandbox refund by ${session!.user.email}` }),
      });
      showToast('ok', `Payment intent ${piId}: ${res.data.status}`);
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Refund failed (Finance Admin + MFA step-up required)');
    }
  };

  const handleOpenDispute = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/disputes', {
        method: 'POST',
        token: session!.accessToken,
        body: JSON.stringify(disputeForm),
      });
      setDisputeForm({ transactionId: '', reason: 'DUPLICATE_CHARGE', description: '' });
      showToast('ok', 'Simulated dispute opened.');
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to open dispute');
    }
  };

  const handleUpdateDispute = async (id: string, status: string) => {
    try {
      await apiFetch(`/disputes/${id}`, {
        method: 'PATCH',
        token: session!.accessToken,
        body: JSON.stringify({ status, resolutionNote: `Updated to ${status} by ${session!.user.email}` }),
      });
      showToast('ok', `Dispute ${id} moved to ${status}.`);
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to update dispute');
    }
  };

  const handleUpdateProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/profile', {
        method: 'PATCH',
        token: session!.accessToken,
        body: JSON.stringify({
          fullName: profileForm.fullName || undefined,
          phone: profileForm.phone || undefined,
          preferredCurrency: profileForm.preferredCurrency,
          countryCode: profileForm.countryCode.toUpperCase(),
        }),
      });
      showToast('ok', 'Customer profile updated.');
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Profile update failed');
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    try {
      await apiFetch(`/auth/sessions/${sessionId}`, { method: 'DELETE', token: session!.accessToken });
      showToast('ok', 'Session revoked.');
      if (sessionId === session!.user.id) return;
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to revoke session');
    }
  };

  const handleRunRiskScan = async () => {
    try {
      const res = await apiFetch<{ source: string; analyzedCount: number; flagged: unknown[] }>('/ops/risk/analyze', {
        method: 'POST',
        token: session!.accessToken,
      });
      showToast('ok', `Risk scan complete (${res.data.source}): ${res.data.analyzedCount} txs analyzed, ${res.data.flagged.length} flagged (decision support only).`);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Risk scan failed');
    }
  };

  const handleReviewRiskAlert = async (alertId: string, status: 'ACKNOWLEDGED' | 'CLEARED' | 'ESCALATED') => {
    try {
      await apiFetch(`/ops/risk-alerts/${alertId}`, {
        method: 'PATCH',
        token: session!.accessToken,
        body: JSON.stringify({ status, note: `Analyst action by ${session!.user.email}` }),
      });
      showToast('ok', `Risk alert ${alertId} set to ${status}.`);
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Risk alert update failed');
    }
  };

  const handleResolveRecon = async (id: string) => {
    try {
      await apiFetch(`/ops/reconciliation/${id}/resolve`, {
        method: 'PATCH',
        token: session!.accessToken,
        body: JSON.stringify({ note: `Resolved in ops console by ${session!.user.email}` }),
      });
      showToast('ok', `Reconciliation record ${id} resolved.`);
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Resolution requires Finance Admin + MFA step-up');
    }
  };

  const handleSimulateIncident = async (scenario: 'DUPLICATE_WEBHOOK' | 'FAILED_SETTLEMENT' | 'SUSPICIOUS_TRANSFER' | 'AI_OUTAGE') => {
    try {
      const res = await apiFetch<{ id: string; summary: string }>('/ops/incidents/simulate', {
        method: 'POST',
        token: session!.accessToken,
        body: JSON.stringify({ scenario }),
      });
      showToast('ok', `Incident ${res.data.id}: ${res.data.summary}`);
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Incident simulation requires Finance/Platform Admin');
    }
  };

  const handleResolveIncident = async (id: string) => {
    try {
      await apiFetch(`/ops/incidents/${id}/resolve`, {
        method: 'POST',
        token: session!.accessToken,
        body: JSON.stringify({ remediationNote: `Verified recovery and approved by ${session!.user.email}` }),
      });
      showToast('ok', `Incident ${id} resolved cleanly.`);
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Resolving incident requires Finance Admin + MFA step-up');
    }
  };

  const handleToggleAi = async (enabled: boolean) => {
    try {
      await apiFetch('/ai/config', {
        method: 'PATCH',
        token: session!.accessToken,
        body: JSON.stringify({ enabled }),
      });
      showToast('ok', `AI kill-switch set to ${enabled ? 'ENABLED' : 'DISABLED'}. Core payments unaffected.`);
      refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Failed to update AI config');
    }
  };

  // ================= UNAUTHENTICATED VIEW (Login / Register) =================
  if (!session) {
    return (
      <div className="min-h-screen bg-fincore-bg px-4 py-10">
        <div className="mx-auto max-w-4xl">
          <div
            role="note"
            className="mb-8 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-center text-xs font-medium text-amber-200"
          >
            {ENV_LABEL} — Educational digital wallet &amp; double-entry ledger simulation. No real funds or banking credentials are used.
          </div>

          <div className="grid gap-8 md:grid-cols-2">
            <div className="flex flex-col justify-center">
              <div className="inline-flex w-fit items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-300">
                <ShieldCheck className="h-3.5 w-3.5" /> Project 02 · FinCore Platform
              </div>
              <h1 className="mt-4 text-3xl font-bold tracking-tight text-white">
                Digital Wallet, Immutable Ledger &amp; Payment Processing
              </h1>
              <p className="mt-3 text-sm leading-relaxed text-slate-400">
                Atomic double-entry accounting, deterministic transfer locking, idempotency keys, HMAC-signed webhook verification, Python Decimal analytics, and bounded AI/MCP agent workflows.
              </p>
              <div className="mt-6 grid grid-cols-2 gap-3 text-xs text-slate-300">
                <div className="rounded-lg border border-fincore-border bg-fincore-panel p-3">
                  <strong className="block text-emerald-400">Immutable Ledger</strong>
                  SUM(DEBIT) == SUM(CREDIT) enforced by DB triggers
                </div>
                <div className="rounded-lg border border-fincore-border bg-fincore-panel p-3">
                  <strong className="block text-cyan-400">Human-Approved AI</strong>
                  Tenant-isolated RAG &amp; MCP tool confirmation
                </div>
              </div>
            </div>

            <div className="rounded-2xl border border-fincore-border bg-fincore-panel p-6 shadow-2xl">
              <div className="flex gap-2 border-b border-fincore-border pb-3 text-xs">
                <button
                  type="button"
                  onClick={() => { setAuthMode('login'); setAuthError(null); }}
                  className={`rounded-md px-3 py-1.5 font-semibold ${authMode === 'login' ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white'}`}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  onClick={() => { setAuthMode('register'); setAuthError(null); setAuthEmail(''); setAuthPassword(''); }}
                  className={`rounded-md px-3 py-1.5 font-semibold ${authMode === 'register' ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white'}`}
                >
                  Create Customer Account
                </button>
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (authMode === 'register') void handleRegister(e);
                  else void handleLogin();
                }}
                className="mt-4 space-y-3"
              >
                {authMode === 'register' && (
                  <div>
                    <label htmlFor="auth-name" className="mb-1 block text-xs text-slate-300">Full Name</label>
                    <input
                      id="auth-name"
                      type="text"
                      required
                      minLength={2}
                      value={authFullName}
                      onChange={(e) => setAuthFullName(e.target.value)}
                      className="w-full rounded-lg border border-fincore-border bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
                    />
                  </div>
                )}
                <div>
                  <label htmlFor="auth-email" className="mb-1 block text-xs text-slate-300">Email</label>
                  <input
                    id="auth-email"
                    type="email"
                    required
                    value={authEmail}
                    onChange={(e) => setAuthEmail(e.target.value)}
                    className="w-full rounded-lg border border-fincore-border bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="auth-password" className="mb-1 block text-xs text-slate-300">Password</label>
                  <input
                    id="auth-password"
                    type="password"
                    required
                    minLength={authMode === 'register' ? 10 : 1}
                    value={authPassword}
                    onChange={(e) => setAuthPassword(e.target.value)}
                    className="w-full rounded-lg border border-fincore-border bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
                  />
                  {authMode === 'register' && (
                    <p className="mt-1 text-[10px] text-slate-400">Minimum 10 chars with uppercase, lowercase, and digit.</p>
                  )}
                </div>
                {authError && (
                  <p role="alert" className="rounded border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">{authError}</p>
                )}
                <button
                  type="submit"
                  disabled={authBusy}
                  className="w-full rounded-lg bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  {authBusy ? 'Please wait...' : authMode === 'register' ? 'Register & Provision Wallet' : 'Sign In'}
                </button>
              </form>

              <div className="mt-5 border-t border-fincore-border pt-4">
                <p className="mb-2 text-[11px] font-medium uppercase tracking-wider text-slate-400">One-Click Demo Roles</p>
                <div className="flex flex-wrap gap-1.5">
                  {DEMO_ACCOUNTS.map((acc) => (
                    <button
                      key={acc.email}
                      type="button"
                      onClick={() => {
                        setAuthMode('login');
                        setAuthEmail(acc.email);
                        setAuthPassword(acc.password);
                        void handleLogin(acc.email, acc.password);
                      }}
                      className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-200 hover:border-emerald-500/60 hover:text-emerald-300"
                    >
                      {acc.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ================= AUTHENTICATED WORKSPACE =================
  const wallets = walletsQ.data?.data.wallets || [];
  const txs = txsQ.data?.data.transactions || [];
  const pagination = (txsQ.data?.meta?.pagination as { page: number; totalPages: number; total: number } | undefined) || { page: 1, totalPages: 1, total: txs.length };
  const feePreview = estimateFeeCents(Math.round((Number.parseFloat(transferForm.amountDollars) || 0) * 100));

  return (
    <div className="min-h-screen bg-fincore-bg text-slate-100">
      <div role="note" className="border-b border-amber-500/20 bg-amber-500/10 px-4 py-1.5 text-center text-[11px] font-medium text-amber-200">
        {ENV_LABEL} — All balances, transfers, payments, and risk scores are simulated educational data. No real funds are processed.
      </div>

      <header className="border-b border-fincore-border bg-fincore-panel/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/20 text-emerald-400">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-bold tracking-tight text-white">FinCore</h1>
              <p className="text-[11px] text-slate-400">
                {session.user.fullName} · <span className="font-mono text-emerald-300">{session.user.role}</span> · {session.user.tenantId}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div className="flex items-center gap-1 rounded-lg border border-fincore-border bg-slate-950 px-2 py-1">
              <KeyRound className={`h-3.5 w-3.5 ${session.stepupValid ? 'text-emerald-400' : 'text-amber-400'}`} />
              <input
                value={mfaCode}
                onChange={(e) => setMfaCode(e.target.value)}
                aria-label="Simulated MFA code"
                className="w-16 bg-transparent font-mono text-xs text-white focus:outline-none"
              />
              <button
                type="button"
                onClick={() => void handleMfaStepUp()}
                className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-200 hover:bg-emerald-600"
              >
                {session.stepupValid ? 'MFA Active' : 'Step-Up MFA'}
              </button>
            </div>
            <button
              type="button"
              onClick={refreshAll}
              className="inline-flex items-center gap-1 rounded-lg border border-fincore-border px-2.5 py-1.5 text-slate-300 hover:bg-slate-800"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Refresh
            </button>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="inline-flex items-center gap-1 rounded-lg border border-fincore-border px-2.5 py-1.5 text-slate-300 hover:bg-rose-950 hover:text-rose-200"
            >
              <LogOut className="h-3.5 w-3.5" /> Sign Out
            </button>
          </div>
        </div>

        <nav aria-label="Workspace navigation" className="mx-auto flex max-w-7xl gap-1 overflow-x-auto px-4 pb-2 text-xs">
          {[
            { id: 'overview', label: 'Wallets & Ledger', icon: WalletIcon },
            { id: 'transfers', label: 'Transfers & Beneficiaries', icon: ArrowRightLeft },
            { id: 'payments', label: 'Payment Intents', icon: CreditCard },
            { id: 'disputes', label: 'Disputes', icon: FileText },
            { id: 'profile', label: 'Profile & Sessions', icon: UserCircle2 },
            ...(isOps ? [{ id: 'ops', label: 'Operations, Risk & Incidents', icon: Activity }] : []),
          ].map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveTab(t.id as typeof activeTab)}
                aria-current={activeTab === t.id ? 'page' : undefined}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
                  activeTab === t.id
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                    : 'text-slate-400 hover:bg-slate-800/70 hover:text-white'
                }`}
              >
                <Icon className="h-3.5 w-3.5" /> {t.label}
              </button>
            );
          })}
        </nav>
      </header>

      {toast && (
        <div
          role={toast.type === 'err' ? 'alert' : 'status'}
          aria-live="polite"
          className={`mx-auto mt-3 max-w-7xl rounded-lg border px-4 py-2 text-xs ${
            toast.type === 'ok'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
          }`}
        >
          {toast.text}
        </div>
      )}

      <main className="mx-auto grid max-w-7xl gap-5 px-4 py-5 lg:grid-cols-12">
        <div className="space-y-5 lg:col-span-8">
          {/* Wallets & Ledger Overview */}
          {activeTab === 'overview' && (
            <>
              {walletsQ.isLoading && <p className="text-xs text-slate-400">Loading simulated wallets...</p>}
              {walletsQ.isError && <p role="alert" className="text-xs text-rose-300">Failed to load wallets.</p>}
              <div className="grid gap-3 sm:grid-cols-2">
                {wallets.map((w) => (
                  <div key={w.id} className="rounded-xl border border-fincore-border bg-fincore-panel p-4">
                    <div className="flex items-start justify-between">
                      <div>
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-emerald-400">
                          SIMULATED · {w.account_type}
                        </span>
                        <h3 className="mt-0.5 text-sm font-semibold text-white">{w.label}</h3>
                        <p className="font-mono text-[11px] text-slate-400">{w.account_number}</p>
                      </div>
                      <span className="rounded bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-300">
                        {w.status}
                      </span>
                    </div>
                    <p className="tabular-nums mt-3 text-2xl font-bold text-white">
                      {formatCents(Number(w.available_balance_cents), w.currency)}
                    </p>
                    <div className="mt-2 flex items-center justify-between text-[11px] text-slate-400">
                      <span>Posted: {formatCents(Number(w.posted_balance_cents), w.currency)} · Held: {formatCents(Number(w.held_balance_cents), w.currency)}</span>
                      <button
                        type="button"
                        onClick={() => void handleDownloadCsv(w.id)}
                        className="inline-flex items-center gap-1 text-cyan-400 hover:underline"
                      >
                        <Download className="h-3 w-3" /> CSV
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-wrap items-center gap-2 rounded-xl border border-fincore-border bg-fincore-panel p-4 text-xs">
                  <label htmlFor="deposit-amt" className="font-medium text-slate-300">Sandbox Top-Up (USD):</label>
                  <input
                    id="deposit-amt"
                    value={depositAmount}
                    onChange={(e) => setDepositAmount(e.target.value)}
                    className="w-24 rounded-lg border border-fincore-border bg-slate-950 px-2.5 py-1.5 text-white tabular-nums"
                  />
                  <button
                    type="button"
                    onClick={() => void handleDeposit()}
                    className="rounded-lg bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500"
                  >
                    Simulate Deposit
                  </button>
                </div>

                <form onSubmit={(e) => void handleCreateWallet(e)} className="flex flex-wrap items-center gap-2 rounded-xl border border-fincore-border bg-fincore-panel p-4 text-xs">
                  <input
                    required
                    minLength={2}
                    placeholder="New wallet label"
                    value={newWalletForm.label}
                    onChange={(e) => setNewWalletForm({ ...newWalletForm, label: e.target.value })}
                    className="min-w-0 flex-1 rounded-lg border border-fincore-border bg-slate-950 px-2.5 py-1.5 text-white"
                  />
                  <select
                    aria-label="Wallet currency"
                    value={newWalletForm.currency}
                    onChange={(e) => setNewWalletForm({ ...newWalletForm, currency: e.target.value as 'USD' | 'EUR' | 'GBP' | 'INR' })}
                    className="rounded-lg border border-fincore-border bg-slate-950 px-2 py-1.5 text-white"
                  >
                    <option value="USD">USD</option>
                    <option value="EUR">EUR</option>
                    <option value="GBP">GBP</option>
                    <option value="INR">INR</option>
                  </select>
                  <button type="submit" className="inline-flex items-center gap-1 rounded-lg bg-cyan-600 px-2.5 py-1.5 font-medium text-white hover:bg-cyan-500">
                    <Plus className="h-3.5 w-3.5" /> Add
                  </button>
                </form>
              </div>

              <section className="rounded-xl border border-fincore-border bg-fincore-panel">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-fincore-border px-4 py-3">
                  <div>
                    <h2 className="text-sm font-semibold text-white">Transaction History &amp; Double-Entry Ledger</h2>
                    <p className="text-[11px] text-slate-400">Click a row to inspect immutable DEBIT / CREDIT legs.</p>
                  </div>
                  <div className="flex gap-2 text-xs">
                    <select
                      aria-label="Filter by type"
                      value={txTypeFilter}
                      onChange={(e) => { setTxTypeFilter(e.target.value); setTxPage(1); }}
                      className="rounded border border-fincore-border bg-slate-950 px-2 py-1 text-white"
                    >
                      <option value="">All types</option>
                      <option value="DEPOSIT">DEPOSIT</option>
                      <option value="TRANSFER">TRANSFER</option>
                      <option value="PAYMENT_INTENT">PAYMENT_INTENT</option>
                      <option value="REFUND">REFUND</option>
                      <option value="REVERSAL">REVERSAL</option>
                      <option value="FEE">FEE</option>
                    </select>
                    <select
                      aria-label="Filter by status"
                      value={txStatusFilter}
                      onChange={(e) => { setTxStatusFilter(e.target.value); setTxPage(1); }}
                      className="rounded border border-fincore-border bg-slate-950 px-2 py-1 text-white"
                    >
                      <option value="">All statuses</option>
                      <option value="SETTLED">SETTLED</option>
                      <option value="REVERSED">REVERSED</option>
                      <option value="FAILED">FAILED</option>
                    </select>
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-fincore-border text-[11px] uppercase text-slate-400">
                      <tr>
                        <th className="px-4 py-2">Type</th>
                        <th className="px-4 py-2">Description</th>
                        <th className="px-4 py-2">Status</th>
                        <th className="px-4 py-2 text-right">Amount</th>
                        {isFinance && <th className="px-4 py-2 text-right">Action</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {txs.length === 0 ? (
                        <tr><td colSpan={isFinance ? 5 : 4} className="px-4 py-6 text-center text-slate-400">No transactions match current filters.</td></tr>
                      ) : (
                        txs.map((tx) => (
                          <>
                            <tr
                              key={tx.id}
                              onClick={() => void inspectTransaction(tx.id)}
                              className="cursor-pointer hover:bg-slate-800/40"
                            >
                              <td className="px-4 py-2.5 font-mono text-[11px] text-cyan-300">{tx.tx_type}</td>
                              <td className="px-4 py-2.5">
                                <div className="text-slate-200">{tx.description}</div>
                                <div className="font-mono text-[10px] text-slate-500">{tx.id}</div>
                              </td>
                              <td className="px-4 py-2.5">
                                <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  tx.status === 'SETTLED' ? 'bg-emerald-500/15 text-emerald-300' :
                                  tx.status === 'REVERSED' ? 'bg-amber-500/15 text-amber-300' :
                                  'bg-slate-700 text-slate-200'
                                }`}>
                                  {tx.status}
                                </span>
                              </td>
                              <td className="tabular-nums px-4 py-2.5 text-right font-semibold text-white">
                                {formatCents(Number(tx.amount_cents), tx.currency)}
                              </td>
                              {isFinance && (
                                <td className="px-4 py-2.5 text-right" onClick={(e) => e.stopPropagation()}>
                                  {tx.status === 'SETTLED' && tx.tx_type !== 'REVERSAL' && (
                                    <button
                                      type="button"
                                      onClick={() => void handleReverseTransaction(tx.id)}
                                      className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-200 hover:bg-amber-500/20"
                                    >
                                      Reverse
                                    </button>
                                  )}
                                </td>
                              )}
                            </tr>
                            {expandedTxId === tx.id && (
                              <tr key={`${tx.id}_entries`} className="bg-slate-950/90">
                                <td colSpan={isFinance ? 5 : 4} className="px-4 py-3">
                                  <div className="text-[11px] font-semibold text-emerald-400 mb-1.5">Immutable Ledger Legs (Balanced Double-Entry)</div>
                                  <div className="space-y-1">
                                    {expandedEntries.map((e) => (
                                      <div key={e.id} className="flex items-center justify-between font-mono text-[11px]">
                                        <span className={e.direction === 'DEBIT' ? 'text-rose-300' : 'text-emerald-300'}>
                                          {e.direction.padEnd(6, ' ')} · {e.account_label || e.account_id}
                                        </span>
                                        <span className="tabular-nums text-white">{formatCents(Number(e.amount_cents), e.currency)}</span>
                                      </div>
                                    ))}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
                <div className="flex items-center justify-between border-t border-fincore-border px-4 py-2 text-[11px] text-slate-400">
                  <span>Page {pagination.page} of {pagination.totalPages} ({pagination.total} records)</span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={txPage <= 1}
                      onClick={() => setTxPage((p) => Math.max(1, p - 1))}
                      className="rounded border border-fincore-border px-2 py-0.5 disabled:opacity-40"
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      disabled={txPage >= pagination.totalPages}
                      onClick={() => setTxPage((p) => p + 1)}
                      className="rounded border border-fincore-border px-2 py-0.5 disabled:opacity-40"
                    >
                      Next
                    </button>
                  </div>
                </div>
              </section>
            </>
          )}

          {/* Transfers & Beneficiaries */}
          {activeTab === 'transfers' && (
            <div className="grid gap-5 md:grid-cols-2">
              <form onSubmit={(e) => void handleTransfer(e)} className="space-y-3 rounded-xl border border-fincore-border bg-fincore-panel p-5 text-xs">
                <h2 className="text-sm font-semibold text-white">Atomic Wallet Transfer</h2>
                <p className="text-[11px] text-slate-400">Protected by ACID transaction, optimistic versioning, daily limits, and auto-generated Idempotency-Key. Transfers &gt; $1,000 require MFA step-up.</p>
                <div>
                  <label htmlFor="tr-from" className="mb-1 block text-slate-300">From Wallet</label>
                  <select
                    id="tr-from"
                    value={transferForm.fromWalletId}
                    onChange={(e) => setTransferForm({ ...transferForm, fromWalletId: e.target.value })}
                    className="w-full rounded-lg border border-fincore-border bg-slate-950 px-3 py-2 text-white"
                  >
                    {wallets.filter((w) => w.currency === 'USD').map((w) => (
                      <option key={w.id} value={w.id}>{w.label} ({formatCents(Number(w.available_balance_cents), w.currency)})</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="tr-to" className="mb-1 block text-slate-300">To Wallet ID</label>
                  <input
                    id="tr-to"
                    value={transferForm.toWalletId}
                    onChange={(e) => setTransferForm({ ...transferForm, toWalletId: e.target.value })}
                    className="w-full rounded-lg border border-fincore-border bg-slate-950 px-3 py-2 font-mono text-white"
                  />
                </div>
                <div>
                  <label htmlFor="tr-amt" className="mb-1 block text-slate-300">Amount (USD)</label>
                  <input
                    id="tr-amt"
                    type="number"
                    step="0.01"
                    min="0.01"
                    value={transferForm.amountDollars}
                    onChange={(e) => setTransferForm({ ...transferForm, amountDollars: e.target.value })}
                    className="w-full rounded-lg border border-fincore-border bg-slate-950 px-3 py-2 text-white tabular-nums"
                  />
                  <p className="mt-1 text-[10px] text-slate-400">Estimated fee (0.25%, ROUND_HALF_EVEN): {formatCents(feePreview, 'USD')}</p>
                </div>
                <div>
                  <label htmlFor="tr-memo" className="mb-1 block text-slate-300">Memo</label>
                  <input
                    id="tr-memo"
                    value={transferForm.memo}
                    onChange={(e) => setTransferForm({ ...transferForm, memo: e.target.value })}
                    className="w-full rounded-lg border border-fincore-border bg-slate-950 px-3 py-2 text-white"
                  />
                </div>
                <button type="submit" className="w-full rounded-lg bg-emerald-600 py-2 font-semibold text-white hover:bg-emerald-500">
                  Execute Simulated Transfer
                </button>
              </form>

              <div className="space-y-4 rounded-xl border border-fincore-border bg-fincore-panel p-5 text-xs">
                <div className="flex items-center gap-2">
                  <Users className="h-4 w-4 text-cyan-400" />
                  <h2 className="text-sm font-semibold text-white">Saved Beneficiaries</h2>
                </div>
                <div className="space-y-2">
                  {(benQ.data?.data.beneficiaries || []).length === 0 && (
                    <p className="text-slate-400">No beneficiaries saved yet.</p>
                  )}
                  {(benQ.data?.data.beneficiaries || []).map((b) => (
                    <div key={b.id} className="flex items-center justify-between rounded-lg border border-fincore-border bg-slate-950 p-2.5">
                      <div>
                        <div className="font-medium text-white">{b.nickname}</div>
                        <div className="text-[11px] text-slate-400">{b.recipient_name} · <span className="font-mono">{b.target_account_number}</span></div>
                      </div>
                      <button
                        type="button"
                        aria-label={`Remove beneficiary ${b.nickname}`}
                        onClick={() => void handleRemoveBeneficiary(b.id)}
                        className="rounded p-1 text-slate-400 hover:bg-rose-950 hover:text-rose-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
                <form onSubmit={(e) => void handleAddBeneficiary(e)} className="space-y-2 border-t border-fincore-border pt-3">
                  <input required placeholder="Nickname" value={benForm.nickname} onChange={(e) => setBenForm({ ...benForm, nickname: e.target.value })} className="w-full rounded border border-fincore-border bg-slate-950 px-2.5 py-1.5 text-white" />
                  <input required placeholder="Recipient Name" value={benForm.recipientName} onChange={(e) => setBenForm({ ...benForm, recipientName: e.target.value })} className="w-full rounded border border-fincore-border bg-slate-950 px-2.5 py-1.5 text-white" />
                  <input required placeholder="Account Number" value={benForm.targetAccountNumber} onChange={(e) => setBenForm({ ...benForm, targetAccountNumber: e.target.value })} className="w-full rounded border border-fincore-border bg-slate-950 px-2.5 py-1.5 font-mono text-white" />
                  <button type="submit" className="w-full rounded bg-cyan-600 py-1.5 font-medium text-white hover:bg-cyan-500">Add Beneficiary</button>
                </form>
              </div>
            </div>
          )}

          {/* Payment Intents */}
          {activeTab === 'payments' && (
            <div className="space-y-4 rounded-xl border border-fincore-border bg-fincore-panel p-5 text-xs">
              <h2 className="text-sm font-semibold text-white">Simulated Payment Intents (Test Mode)</h2>
              <div className="grid gap-3 sm:grid-cols-3">
                <input aria-label="Merchant name" value={piForm.merchantName} onChange={(e) => setPiForm({ ...piForm, merchantName: e.target.value })} placeholder="Merchant" className="rounded border border-fincore-border bg-slate-950 px-3 py-2 text-white" />
                <input aria-label="Payment description" value={piForm.description} onChange={(e) => setPiForm({ ...piForm, description: e.target.value })} placeholder="Description" className="rounded border border-fincore-border bg-slate-950 px-3 py-2 text-white" />
                <input aria-label="Payment amount" value={piForm.amountDollars} onChange={(e) => setPiForm({ ...piForm, amountDollars: e.target.value })} placeholder="Amount" className="rounded border border-fincore-border bg-slate-950 px-3 py-2 text-white tabular-nums" />
              </div>
              <div className="flex gap-2">
                <button type="button" onClick={() => void handleCreateAndConfirmIntent(false)} className="rounded-lg bg-emerald-600 px-3 py-2 font-medium text-white hover:bg-emerald-500">
                  Create &amp; Confirm Payment
                </button>
                <button type="button" onClick={() => void handleCreateAndConfirmIntent(true)} className="rounded-lg bg-slate-700 px-3 py-2 font-medium text-slate-200 hover:bg-slate-600">
                  Simulate Decline
                </button>
              </div>
              <div className="space-y-2 pt-2">
                {(piQ.data?.data.paymentIntents || []).map((pi) => (
                  <div key={pi.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-fincore-border bg-slate-950 p-3">
                    <div>
                      <div className="font-semibold text-white">{pi.merchant_name}</div>
                      <div className="text-[11px] text-slate-400">{pi.description} · fee {formatCents(Number(pi.fee_cents), 'USD')} · refunded {formatCents(Number(pi.refunded_cents || 0), 'USD')}</div>
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="text-right">
                        <div className="tabular-nums font-semibold text-white">{formatCents(Number(pi.amount_cents), 'USD')}</div>
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-emerald-300">{pi.status}</span>
                      </div>
                      {isFinance && ['SUCCEEDED', 'PARTIALLY_REFUNDED'].includes(pi.status) && (
                        <button
                          type="button"
                          onClick={() => void handleRefundIntent(pi.id)}
                          className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-200 hover:bg-amber-500/20"
                        >
                          Refund
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Disputes */}
          {activeTab === 'disputes' && (
            <div className="grid gap-5 md:grid-cols-2">
              <form onSubmit={(e) => void handleOpenDispute(e)} className="space-y-3 rounded-xl border border-fincore-border bg-fincore-panel p-5 text-xs">
                <h2 className="text-sm font-semibold text-white">Open Simulated Dispute</h2>
                <input required placeholder="Transaction ID (e.g. tx_seed_007)" value={disputeForm.transactionId} onChange={(e) => setDisputeForm({ ...disputeForm, transactionId: e.target.value })} className="w-full rounded border border-fincore-border bg-slate-950 px-3 py-2 font-mono text-white" />
                <select aria-label="Dispute reason" value={disputeForm.reason} onChange={(e) => setDisputeForm({ ...disputeForm, reason: e.target.value })} className="w-full rounded border border-fincore-border bg-slate-950 px-3 py-2 text-white">
                  <option value="DUPLICATE_CHARGE">DUPLICATE_CHARGE</option>
                  <option value="UNAUTHORIZED">UNAUTHORIZED</option>
                  <option value="AMOUNT_ERROR">AMOUNT_ERROR</option>
                  <option value="SERVICE_NOT_RECEIVED">SERVICE_NOT_RECEIVED</option>
                </select>
                <textarea required minLength={10} rows={3} placeholder="Explain the issue..." value={disputeForm.description} onChange={(e) => setDisputeForm({ ...disputeForm, description: e.target.value })} className="w-full rounded border border-fincore-border bg-slate-950 px-3 py-2 text-white" />
                <button type="submit" className="w-full rounded-lg bg-amber-600 py-2 font-semibold text-white hover:bg-amber-500">Submit Dispute</button>
              </form>
              <div className="space-y-2 rounded-xl border border-fincore-border bg-fincore-panel p-5 text-xs">
                <h2 className="text-sm font-semibold text-white">Active Disputes</h2>
                {(disputesQ.data?.data.disputes || []).map((d) => (
                  <div key={d.id} className="rounded-lg border border-fincore-border bg-slate-950 p-3">
                    <div className="flex justify-between">
                      <span className="font-mono text-cyan-300">{d.transaction_id}</span>
                      <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-200">{d.status}</span>
                    </div>
                    <p className="mt-1 text-slate-300">{d.reason}: {d.description}</p>
                    {isOps && !['CLOSED'].includes(d.status) && (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {d.status === 'OPEN' && (
                          <button type="button" onClick={() => void handleUpdateDispute(d.id, 'UNDER_REVIEW')} className="rounded bg-slate-700 px-2 py-0.5 text-[10px]">Review</button>
                        )}
                        {['UNDER_REVIEW', 'EVIDENCE_REQUIRED'].includes(d.status) && (
                          <>
                            <button type="button" onClick={() => void handleUpdateDispute(d.id, 'RESOLVED_FAVOR_CUSTOMER')} className="rounded bg-emerald-700 px-2 py-0.5 text-[10px]">Favor Customer</button>
                            <button type="button" onClick={() => void handleUpdateDispute(d.id, 'RESOLVED_FAVOR_MERCHANT')} className="rounded bg-slate-700 px-2 py-0.5 text-[10px]">Favor Merchant</button>
                          </>
                        )}
                        <button type="button" onClick={() => void handleUpdateDispute(d.id, 'CLOSED')} className="rounded bg-slate-800 px-2 py-0.5 text-[10px]">Close</button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Profile & Active Sessions */}
          {activeTab === 'profile' && (
            <div className="grid gap-5 md:grid-cols-2 text-xs">
              <form onSubmit={(e) => void handleUpdateProfile(e)} className="space-y-3 rounded-xl border border-fincore-border bg-fincore-panel p-5">
                <h2 className="text-sm font-semibold text-white">Customer Profile &amp; Limits</h2>
                {profileQ.data?.data.profile && (
                  <div className="rounded-lg border border-fincore-border bg-slate-950 p-3 text-[11px] text-slate-300">
                    <div>Tier: <span className="font-mono text-emerald-300">{profileQ.data.data.profile.kyc_tier}</span></div>
                    <div>Daily Limit: <strong className="tabular-nums">{formatCents(Number(profileQ.data.data.profile.daily_transfer_limit_cents || 500000), 'USD')}</strong></div>
                    <div>Single Limit: <strong className="tabular-nums">{formatCents(Number(profileQ.data.data.profile.single_transfer_limit_cents || 250000), 'USD')}</strong></div>
                  </div>
                )}
                <input placeholder="Full Name" value={profileForm.fullName} onChange={(e) => setProfileForm({ ...profileForm, fullName: e.target.value })} className="w-full rounded border border-fincore-border bg-slate-950 px-3 py-2 text-white" />
                <input placeholder="Phone (+1-555-...)" value={profileForm.phone} onChange={(e) => setProfileForm({ ...profileForm, phone: e.target.value })} className="w-full rounded border border-fincore-border bg-slate-950 px-3 py-2 text-white" />
                <div className="grid grid-cols-2 gap-2">
                  <select aria-label="Preferred currency" value={profileForm.preferredCurrency} onChange={(e) => setProfileForm({ ...profileForm, preferredCurrency: e.target.value })} className="rounded border border-fincore-border bg-slate-950 px-3 py-2 text-white">
                    <option value="USD">USD</option>
                    <option value="EUR">EUR</option>
                    <option value="GBP">GBP</option>
                    <option value="INR">INR</option>
                  </select>
                  <input maxLength={2} placeholder="Country (US)" value={profileForm.countryCode} onChange={(e) => setProfileForm({ ...profileForm, countryCode: e.target.value })} className="rounded border border-fincore-border bg-slate-950 px-3 py-2 uppercase text-white" />
                </div>
                <button type="submit" className="w-full rounded-lg bg-emerald-600 py-2 font-semibold text-white">Save Profile</button>
              </form>

              <div className="space-y-2 rounded-xl border border-fincore-border bg-fincore-panel p-5">
                <h2 className="text-sm font-semibold text-white">Active Sessions (Revocation)</h2>
                {(sessionsQ.data?.data.sessions || []).map((s) => (
                  <div key={s.id} className="flex items-center justify-between rounded-lg border border-fincore-border bg-slate-950 p-2.5">
                    <div>
                      <div className="font-mono text-[11px] text-cyan-300">{s.id} {s.id === sessionsQ.data?.data.currentSessionId ? '(current)' : ''}</div>
                      <div className="text-[10px] text-slate-400">{s.revoked_at ? `Revoked ${s.revoked_at.slice(0, 16)}` : 'Active'}</div>
                    </div>
                    {!s.revoked_at && (
                      <button type="button" onClick={() => void handleRevokeSession(s.id)} className="rounded bg-rose-900/60 px-2 py-0.5 text-[10px] text-rose-200 hover:bg-rose-800">
                        Revoke
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Operations, Risk, Reconciliation, Incidents, Webhooks & Audit */}
          {activeTab === 'ops' && isOps && (
            <div className="space-y-5">
              <div className="grid gap-3 sm:grid-cols-4 text-xs">
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3">
                  <div className="text-emerald-300">Ledger Invariant</div>
                  <div className="mt-1 flex items-center gap-1 text-base font-bold text-white">
                    <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                    {opsOverviewQ.data?.data.ledgerBalanced ? 'BALANCED' : 'ALERT'}
                  </div>
                </div>
                <div className="rounded-xl border border-fincore-border bg-fincore-panel p-3">
                  <div className="text-slate-400">Open Disputes</div>
                  <div className="tabular-nums mt-1 text-xl font-bold text-white">{String(opsOverviewQ.data?.data.openDisputes ?? 0)}</div>
                </div>
                <div className="rounded-xl border border-fincore-border bg-fincore-panel p-3">
                  <div className="text-slate-400">Open Risk Alerts</div>
                  <div className="tabular-nums mt-1 text-xl font-bold text-amber-300">{String(opsOverviewQ.data?.data.openRiskAlerts ?? 0)}</div>
                </div>
                <div className="rounded-xl border border-fincore-border bg-fincore-panel p-3">
                  <div className="text-slate-400">Recon Mismatches</div>
                  <div className="tabular-nums mt-1 text-xl font-bold text-rose-300">{String(opsOverviewQ.data?.data.reconciliationDiscrepancies ?? 0)}</div>
                </div>
              </div>

              {/* Incident Simulation Console (Assessment 15) */}
              <div className="rounded-xl border border-fincore-border bg-fincore-panel p-4 text-xs">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="flex items-center gap-1.5 text-sm font-semibold text-white">
                    <ShieldAlert className="h-4 w-4 text-rose-400" /> Incident Simulation &amp; Recovery Console
                  </h2>
                  {isFinance && (
                    <div className="flex flex-wrap gap-1.5">
                      {(['DUPLICATE_WEBHOOK', 'FAILED_SETTLEMENT', 'SUSPICIOUS_TRANSFER', 'AI_OUTAGE'] as const).map((sc) => (
                        <button
                          key={sc}
                          type="button"
                          onClick={() => void handleSimulateIncident(sc)}
                          className="rounded border border-rose-500/40 bg-rose-500/10 px-2 py-1 text-[10px] text-rose-200 hover:bg-rose-500/20"
                        >
                          Simulate {sc.replace('_', ' ')}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="space-y-2">
                  {(incidentsQ.data?.data.incidents || []).length === 0 ? (
                    <p className="text-slate-400">No simulated incidents triggered yet.</p>
                  ) : (
                    (incidentsQ.data?.data.incidents || []).map((inc) => (
                      <div key={inc.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-fincore-border bg-slate-950 p-3">
                        <div>
                          <div className="font-mono text-[11px] text-rose-300">{inc.scenario} · {inc.severity} · {inc.status}</div>
                          <div className="text-slate-200">{inc.summary}</div>
                          <div className="font-mono text-[10px] text-slate-500">Signal: {inc.detection_signal}</div>
                        </div>
                        {isFinance && inc.status !== 'RESOLVED' && (
                          <button type="button" onClick={() => void handleResolveIncident(inc.id)} className="rounded bg-emerald-600 px-2.5 py-1 text-[10px] font-medium text-white">
                            Approve Recovery
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-fincore-border bg-fincore-panel p-4 text-xs">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="flex items-center gap-1.5 text-sm font-semibold text-white">
                      <AlertTriangle className="h-4 w-4 text-amber-400" /> Risk Decision-Support Alerts
                    </h2>
                    <p className="text-[11px] text-amber-200/80">{riskQ.data?.data.disclaimer || 'Risk scores are decision support, NOT proof of fraud.'}</p>
                  </div>
                  <div className="flex gap-2">
                    <button type="button" onClick={() => void handleRunRiskScan()} className="rounded bg-cyan-600 px-2.5 py-1 text-[11px] font-medium text-white">
                      Run Live Risk Scan
                    </button>
                    {isFinance && (
                      <button
                        type="button"
                        onClick={() => void handleToggleAi(!Boolean(opsOverviewQ.data?.data.aiEnabled))}
                        className="rounded border border-slate-600 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800"
                      >
                        AI: {opsOverviewQ.data?.data.aiEnabled ? 'Disable' : 'Enable'}
                      </button>
                    )}
                  </div>
                </div>
                <div className="space-y-2">
                  {(riskQ.data?.data.alerts || []).map((a) => (
                    <div key={a.id} className="rounded-lg border border-fincore-border bg-slate-950 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono text-amber-300">{a.transaction_id || 'batch'} · Score {a.risk_score} ({a.severity})</span>
                        <div className="flex items-center gap-1">
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px]">{a.status}</span>
                          {['operations_analyst', 'finance_admin', 'platform_admin'].includes(session.user.role) && a.status === 'OPEN' && (
                            <>
                              <button type="button" onClick={() => void handleReviewRiskAlert(a.id, 'ACKNOWLEDGED')} className="rounded bg-slate-700 px-1.5 py-0.5 text-[10px]">Ack</button>
                              <button type="button" onClick={() => void handleReviewRiskAlert(a.id, 'CLEARED')} className="rounded bg-emerald-700 px-1.5 py-0.5 text-[10px]">Clear</button>
                              <button type="button" onClick={() => void handleReviewRiskAlert(a.id, 'ESCALATED')} className="rounded bg-rose-700 px-1.5 py-0.5 text-[10px]">Escalate</button>
                            </>
                          )}
                        </div>
                      </div>
                      <p className="mt-1 text-slate-300">{a.explanation}</p>
                    </div>
                  ))}
                </div>
              </div>

              <div className="rounded-xl border border-fincore-border bg-fincore-panel p-4 text-xs">
                <h2 className="mb-2 text-sm font-semibold text-white">Provider Settlement Reconciliation</h2>
                <div className="space-y-2">
                  {(reconQ.data?.data.records || []).map((r) => (
                    <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-fincore-border bg-slate-950 p-3">
                      <div>
                        <div className="font-mono text-white">{r.provider_event_id}</div>
                        <div className="text-[11px] text-slate-400">{r.note}</div>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className={`rounded px-2 py-0.5 text-[10px] font-medium ${r.status === 'MATCHED' || r.status === 'RESOLVED' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'}`}>
                          {r.status} ({formatCents(Number(r.discrepancy_cents), 'USD')})
                        </span>
                        {isFinance && !['MATCHED', 'RESOLVED'].includes(r.status) && (
                          <button type="button" onClick={() => void handleResolveRecon(r.id)} className="rounded bg-emerald-700 px-2 py-0.5 text-[10px] text-white">Resolve</button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="grid gap-4 md:grid-cols-2 text-xs">
                <div className="rounded-xl border border-fincore-border bg-fincore-panel p-4">
                  <h2 className="mb-2 text-sm font-semibold text-white">Recent Immutable Audit Logs</h2>
                  <div className="max-h-56 space-y-1.5 overflow-y-auto font-mono text-[10px]">
                    {(auditQ.data?.data.auditLogs || []).slice(0, 20).map((a) => (
                      <div key={a.id} className="rounded border border-slate-800 bg-slate-950 px-2 py-1.5">
                        <span className={a.outcome === 'SUCCESS' ? 'text-emerald-300' : 'text-rose-300'}>{a.outcome}</span> · {a.action} · {a.actor_role || 'system'}
                      </div>
                    ))}
                  </div>
                </div>
                <div className="rounded-xl border border-fincore-border bg-fincore-panel p-4">
                  <h2 className="mb-2 text-sm font-semibold text-white">Webhook Events &amp; Replay Defense</h2>
                  <div className="max-h-56 space-y-1.5 overflow-y-auto font-mono text-[10px]">
                    {(webhooksQ.data?.data.webhookEvents || []).length === 0 ? (
                      <p className="text-slate-400">No webhook events received yet.</p>
                    ) : (
                      (webhooksQ.data?.data.webhookEvents || []).slice(0, 20).map((w) => (
                        <div key={w.id} className="rounded border border-slate-800 bg-slate-950 px-2 py-1.5">
                          <span className={w.processing_status === 'PROCESSED' ? 'text-emerald-300' : 'text-amber-300'}>{w.processing_status}</span> · {w.event_type} · {w.event_id}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        <aside className="lg:col-span-4">
          <AiAssistantPanel
            session={session}
            onMutated={refreshAll}
            onSessionRefresh={(tokens) =>
              setSession((prev) => (prev ? { ...prev, ...tokens } : prev))
            }
          />
        </aside>
      </main>
    </div>
  );
}
