import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Bot,
  Cpu,
  Lock,
  Maximize2,
  Paperclip,
  Plus,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AgentClient,
  AgentProviderKind,
  AgentStreamEvent,
  DiscoveredProvider,
  PendingApprovalRecord,
  PlanStep,
  ThreadDetail,
  ThreadRecord,
} from '../lib/agent';
import type { LaunchOptions } from '../lib/routing';
import { CLINICAL_EXTENSIONS, type PrivacyTier } from '../lib/runs';
import { ApprovalCard } from './ApprovalCard';
import { McpAppFrame } from './McpAppFrame';

interface LiveToolCall {
  id: string;
  title: string;
  kind: string;
  status: string;
}

interface LiveWidget {
  id: string;
  resourceUri: string;
  widgetKind: string;
  toolResult: Record<string, unknown>;
}

export interface LabPartnerDrawerProps {
  open: boolean;
  client: AgentClient;
  activeProject: string | null;
  privacyTier: PrivacyTier;
  suggestedAttachments?: readonly string[];
  onOpenStudio?: (slug: string, options: LaunchOptions) => void;
  onExpandToMissionControl?: (threadId: string | null) => void;
  onPendingApprovalCountChange?: (count: number) => void;
  onClose: () => void;
}

function isClinicalPath(path: string): boolean {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  return CLINICAL_EXTENSIONS.includes(ext);
}

export function LabPartnerDrawer({
  open,
  client,
  activeProject,
  privacyTier,
  suggestedAttachments = [],
  onOpenStudio,
  onExpandToMissionControl,
  onPendingApprovalCountChange,
  onClose,
}: LabPartnerDrawerProps) {
  const titleId = useId();
  const [providers, setProviders] = useState<DiscoveredProvider[]>([]);
  const [threads, setThreads] = useState<ThreadRecord[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<AgentProviderKind>('ollama-local');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [prompt, setPrompt] = useState('');
  const [attachedPaths, setAttachedPaths] = useState<string[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [livePlan, setLivePlan] = useState<PlanStep[]>([]);
  const [liveTools, setLiveTools] = useState<LiveToolCall[]>([]);
  const [liveWidgets, setLiveWidgets] = useState<LiveWidget[]>([]);
  const [stagedProposal, setStagedProposal] = useState<{
    widgetUri: string;
    text: string;
    structuredContent: Record<string, unknown>;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const feedEndRef = useRef<HTMLDivElement>(null);

  const strictOffline = privacyTier === 'strict_offline';
  const hasClinicalAttachment = useMemo(
    () => attachedPaths.some(isClinicalPath),
    [attachedPaths],
  );
  const effectiveLocalOnly = strictOffline || hasClinicalAttachment;

  const refreshThreads = useCallback(async () => {
    try {
      const list = await client.listThreads(activeProject, 50);
      setThreads(list);
      if (list.length > 0 && !activeThreadId) {
        setActiveThreadId(list[0]!.threadId);
      }
    } catch {
      setThreads([]);
    }
  }, [activeProject, activeThreadId, client]);

  const refreshDetail = useCallback(
    async (tid: string) => {
      try {
        const next = await client.getThread(tid);
        setDetail(next);
        onPendingApprovalCountChange?.(next.pendingApprovals.length);
      } catch {
        setDetail(null);
      }
    },
    [client, onPendingApprovalCountChange],
  );

  // Discover providers and hydrate threads when opened or when privacy/project changes.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void client
      .discoverProviders()
      .then((list) => {
        if (cancelled) return;
        setProviders(list);
        const ollama = list.find((p) => p.kind === 'ollama-local');
        if (ollama?.models[0] && !selectedModel) {
          setSelectedModel(ollama.models[0]);
        }
        const preferred = effectiveLocalOnly
          ? ollama
          : list.find((p) => p.available) ?? ollama;
        if (preferred) setSelectedProvider(preferred.kind);
      })
      .catch(() => {});
    void refreshThreads();
    return () => {
      cancelled = true;
    };
  }, [client, effectiveLocalOnly, open, refreshThreads, selectedModel]);

  useEffect(() => {
    if (open && activeThreadId) {
      void refreshDetail(activeThreadId);
    } else if (!activeThreadId) {
      setDetail(null);
    }
  }, [activeThreadId, open, refreshDetail]);

  // Subscribe to real-time `osi-agent:event` stream.
  useEffect(() => {
    return client.onEvent((ev: AgentStreamEvent) => {
      if (ev.type === 'offline_locked') {
        setStreamingText('');
        setBusy(false);
        void refreshThreads();
        if (activeThreadId) void refreshDetail(activeThreadId);
        return;
      }
      if (activeThreadId && ev.thread_id !== activeThreadId) return;

      switch (ev.type) {
        case 'message_delta':
          setStreamingText((prev) => prev + ev.delta);
          break;
        case 'plan_updated':
          setLivePlan(ev.entries);
          break;
        case 'tool_call_started':
          setLiveTools((prev) => [
            ...prev,
            { id: ev.tool_call_id, title: ev.title, kind: ev.kind, status: 'in_progress' },
          ]);
          break;
        case 'tool_call_updated':
          setLiveTools((prev) =>
            prev.map((t) => (t.id === ev.tool_call_id ? { ...t, status: ev.status } : t)),
          );
          break;
        case 'approval_requested':
          setDetail((prev) => {
            if (!prev) return prev;
            const added: PendingApprovalRecord = {
              approvalId: ev.approval_id,
              threadId: ev.thread_id,
              kind: ev.kind,
              summary: ev.summary,
              payload: ev.payload,
              status: 'pending',
              decidedAt: null,
              createdAt: new Date().toISOString(),
            };
            const nextApprovals = [
              added,
              ...prev.pendingApprovals.filter((a) => a.approvalId !== added.approvalId),
            ];
            onPendingApprovalCountChange?.(nextApprovals.length);
            return { ...prev, pendingApprovals: nextApprovals };
          });
          break;
        case 'approval_resolved':
          if (activeThreadId) void refreshDetail(activeThreadId);
          break;
        case 'widget_payload':
          setLiveWidgets((prev) => [
            ...prev,
            {
              id: `${ev.resource_uri}:${prev.length}`,
              resourceUri: ev.resource_uri,
              widgetKind: ev.widget_kind,
              toolResult: ev.tool_result,
            },
          ]);
          break;
        case 'turn_finished':
          setStreamingText('');
          setBusy(false);
          if (activeThreadId) void refreshDetail(activeThreadId);
          void refreshThreads();
          break;
        case 'turn_error':
          setStreamingText('');
          setBusy(false);
          setError(ev.message);
          if (activeThreadId) void refreshDetail(activeThreadId);
          break;
        default:
          break;
      }
    });
  }, [activeThreadId, client, onPendingApprovalCountChange, refreshDetail, refreshThreads]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView?.({ behavior: 'smooth' });
  }, [detail?.messages.length, streamingText, liveWidgets.length]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, open]);

  if (!open) return null;

  const activeThread = detail?.thread ?? threads.find((t) => t.threadId === activeThreadId) ?? null;
  const isThreadLockedOffline =
    activeThread?.status === 'locked_offline' ||
    (effectiveLocalOnly && activeThread !== null && activeThread.provider !== 'ollama-local');
  const isWorking = busy || activeThread?.status === 'working';

  const handleNewThread = async () => {
    setError(null);
    const providerToUse: AgentProviderKind = effectiveLocalOnly ? 'ollama-local' : selectedProvider;
    try {
      const created = await client.createThread({
        projectId: activeProject,
        title: `${activeProject ?? 'Study'} · Lab Partner`,
        mode: 'drawer',
        provider: providerToUse,
        model: providerToUse === 'ollama-local' ? selectedModel || 'qwen2.5:14b' : null,
      });
      setThreads((prev) => [created, ...prev]);
      setActiveThreadId(created.threadId);
      setStreamingText('');
      setLiveTools([]);
      setLivePlan([]);
      setLiveWidgets([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start a Lab Partner session.');
    }
  };

  const handleForkLocal = async () => {
    if (!activeThread) return;
    setError(null);
    try {
      const forked = await client.forkThreadToOllama(
        activeThread.threadId,
        selectedModel || 'qwen2.5:14b',
      );
      setThreads((prev) => [forked, ...prev]);
      setActiveThreadId(forked.threadId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not fork thread to local Ollama.');
    }
  };

  const handleSend = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const text = prompt.trim();
    if (!text || isWorking) return;
    setError(null);

    let tid = activeThreadId;
    if (!tid) {
      const providerToUse: AgentProviderKind = effectiveLocalOnly ? 'ollama-local' : selectedProvider;
      try {
        const created = await client.createThread({
          projectId: activeProject,
          title: text.slice(0, 48),
          mode: 'drawer',
          provider: providerToUse,
          model: providerToUse === 'ollama-local' ? selectedModel || 'qwen2.5:14b' : null,
        });
        setThreads((prev) => [created, ...prev]);
        setActiveThreadId(created.threadId);
        tid = created.threadId;
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not create thread.');
        return;
      }
    }

    setBusy(true);
    setPrompt('');
    setStreamingText('');
    setLiveTools([]);
    setLivePlan([]);
    try {
      const fullPrompt = stagedProposal
        ? `${text}\n\n[Widget proposal (${stagedProposal.widgetUri}): ${stagedProposal.text}]`
        : text;
      setStagedProposal(null);
      await client.sendPrompt(tid, fullPrompt, attachedPaths);
      await refreshDetail(tid);
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : 'Prompt could not be dispatched.');
    }
  };

  const handleResolveApproval = async (approvalId: string, approved: boolean) => {
    try {
      await client.resolveApproval(approvalId, approved);
      if (activeThreadId) await refreshDetail(activeThreadId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not submit approval decision.');
    }
  };

  const ollamaProvider = providers.find((p) => p.kind === 'ollama-local');

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="presentation">
      <button
        type="button"
        aria-label="Close Lab Partner drawer"
        tabIndex={-1}
        onClick={onClose}
        className="absolute inset-0 bg-black/55 backdrop-blur-sm"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="lab-partner-drawer"
        className="glass animate-sheet hub-safe-top hub-safe-bottom relative flex h-full w-full flex-col bg-[#0b0d12]/97 sm:max-w-xl"
      >
        {/* Header */}
        <header className="flex items-start justify-between gap-2 border-b border-white/[0.08] px-5 pb-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-sky-300" aria-hidden="true" />
              <h2 id={titleId} className="text-[16px] font-semibold text-white">
                AI Lab Partner
              </h2>
              <span
                data-testid="drawer-privacy-pill"
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10.5px] ${
                  effectiveLocalOnly
                    ? 'border-emerald-400/35 bg-emerald-400/10 text-emerald-200'
                    : 'border-white/[0.1] bg-white/[0.04] text-subtle'
                }`}
              >
                {effectiveLocalOnly && <Lock className="h-2.5 w-2.5" aria-hidden="true" />}
                {effectiveLocalOnly ? 'strict_offline · Local Only' : privacyTier}
              </span>
            </div>
            <p className="mt-0.5 truncate font-mono text-[11px] text-muted">
              Study: {activeProject ?? 'Vault Root'}
              {client.mode === 'preview' ? ' · Desktop app required for live agents' : ''}
            </p>
          </div>

          <div className="flex items-center gap-1">
            {onExpandToMissionControl && (
              <button
                type="button"
                data-testid="expand-mission-control"
                onClick={() => onExpandToMissionControl(activeThreadId)}
                title="Open in Mission Control"
                className="inline-flex h-9 w-9 items-center justify-center rounded-full text-muted hover:bg-white/[0.06] hover:text-white"
              >
                <Maximize2 className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              data-testid="close-lab-partner"
              onClick={onClose}
              aria-label="Close Lab Partner"
              className="inline-flex h-9 w-9 items-center justify-center rounded-full text-muted hover:bg-white/[0.06] hover:text-white"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* Thread & Provider bar */}
        <div className="flex flex-wrap items-center gap-2 border-b border-white/[0.06] px-5 py-2.5">
          <select
            aria-label="Active thread"
            data-testid="drawer-thread-select"
            value={activeThreadId ?? ''}
            onChange={(e) => setActiveThreadId(e.target.value || null)}
            className="min-w-0 flex-1 rounded-xl border border-white/[0.1] bg-black/40 px-2.5 py-1.5 text-[12px] text-ink"
          >
            <option value="">New session…</option>
            {threads.map((t) => (
              <option key={t.threadId} value={t.threadId}>
                {t.title} ({t.provider})
              </option>
            ))}
          </select>

          <select
            aria-label="AI provider"
            data-testid="drawer-provider-select"
            value={effectiveLocalOnly ? 'ollama-local' : selectedProvider}
            onChange={(e) => setSelectedProvider(e.target.value as AgentProviderKind)}
            className="rounded-xl border border-white/[0.1] bg-black/40 px-2.5 py-1.5 text-[12px] text-ink"
          >
            {(providers.length > 0
              ? providers
              : [
                  {
                    kind: 'ollama-local' as const,
                    displayName: 'Local Ollama',
                    available: true,
                    localOfflineAttested: true,
                    command: null,
                    models: [],
                    unavailableReason: null,
                  },
                ]
            ).map((p) => {
              const disabled = effectiveLocalOnly && !p.localOfflineAttested;
              return (
                <option key={p.kind} value={p.kind} disabled={disabled}>
                  {p.displayName}
                  {disabled ? ' (Blocked Offline)' : !p.available ? ' (Not detected)' : ''}
                </option>
              );
            })}
          </select>

          {selectedProvider === 'ollama-local' && ollamaProvider && ollamaProvider.models.length > 0 && (
            <select
              aria-label="Local Ollama model"
              data-testid="drawer-ollama-model"
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
              className="rounded-xl border border-white/[0.1] bg-black/40 px-2 py-1.5 font-mono text-[11.5px] text-ink"
            >
              {ollamaProvider.models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            data-testid="drawer-new-thread"
            onClick={() => void handleNewThread()}
            className="inline-flex h-8 items-center gap-1 rounded-xl border border-white/[0.12] bg-white/[0.04] px-2.5 text-[12px] font-medium text-ink hover:bg-white/[0.08]"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            New
          </button>
        </div>

        {/* Strict-Offline cloud lock banner */}
        {isThreadLockedOffline && (
          <div
            role="alert"
            data-testid="drawer-offline-lock-banner"
            className="mx-5 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-300/40 bg-amber-300/10 p-3 text-[12.5px] text-amber-100"
          >
            <div className="flex items-start gap-2">
              <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                Cloud ACP thread is locked under Strict Offline / clinical slide policy.
              </span>
            </div>
            <button
              type="button"
              data-testid="fork-to-ollama-btn"
              onClick={() => void handleForkLocal()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-white px-3 py-1.5 text-[12px] font-semibold text-obsidian"
            >
              <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
              Continue locally with Ollama
            </button>
          </div>
        )}

        {/* Message, Tool, Approval & Widget Feed */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
          {!detail && !streamingText && (
            <div className="rounded-2xl border border-dashed border-white/[0.08] p-5 text-[13px] text-muted">
              <p className="font-medium text-ink">Zero-CLI scientific assistant inside your Study Vault.</p>
              <p className="mt-1.5 leading-relaxed">
                Ask to inspect raw files, fit 4PL/5PL curves in SigCurve, check qPCR/gel QC in lab-skills, or verify study design. Every write or privacy release pauses for your single-use approval.
              </p>
            </div>
          )}

          {detail?.messages.map((msg) => {
            const text = typeof msg.content.text === 'string' ? msg.content.text : JSON.stringify(msg.content);
            if (msg.role === 'user') {
              return (
                <div key={msg.seq} data-testid="drawer-msg-user" className="ml-8 rounded-2xl border border-white/[0.1] bg-white/[0.06] px-3.5 py-2.5 text-[13px] text-white">
                  <p className="whitespace-pre-wrap">{text}</p>
                </div>
              );
            }
            if (msg.role === 'widget') {
              return (
                <div key={msg.seq} data-testid="drawer-msg-widget" className="rounded-xl border border-sky-300/30 bg-sky-300/[0.07] px-3 py-2 text-[12px] text-sky-100">
                  <span className="font-mono text-[10.5px] uppercase text-sky-300">Widget Proposal · Not Applied</span>
                  <p className="mt-0.5">{text}</p>
                </div>
              );
            }
            return (
              <div key={msg.seq} data-testid="drawer-msg-assistant" className="mr-4 rounded-2xl border border-white/[0.08] bg-black/35 px-3.5 py-2.5 text-[13px] text-ink">
                <div className="mb-1 flex items-center gap-1.5 font-mono text-[10.5px] text-muted">
                  <Bot className="h-3 w-3 text-sky-300" aria-hidden="true" />
                  <span>{detail.thread.provider}</span>
                </div>
                <p className="whitespace-pre-wrap leading-relaxed">{text}</p>
              </div>
            );
          })}

          {livePlan.length > 0 && (
            <div data-testid="drawer-live-plan" className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-3">
              <div className="font-mono text-[11px] font-semibold uppercase text-subtle">Plan</div>
              <ul className="mt-1.5 space-y-1 text-[12px] text-ink">
                {livePlan.map((step, i) => (
                  <li key={i} className="flex items-center gap-2">
                    <span className="font-mono text-[10.5px] text-muted">[{step.status}]</span>
                    <span>{step.content}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {liveTools.length > 0 && (
            <div data-testid="drawer-live-tools" className="space-y-1.5">
              {liveTools.map((tc) => (
                <div
                  key={tc.id}
                  className="flex items-center justify-between rounded-xl border border-white/[0.08] bg-black/30 px-3 py-2 font-mono text-[11.5px]"
                >
                  <span className="flex items-center gap-2 text-ink">
                    <Wrench className="h-3.5 w-3.5 text-sky-300" aria-hidden="true" />
                    {tc.title}
                  </span>
                  <span className="text-[10.5px] uppercase text-muted">{tc.status}</span>
                </div>
              ))}
            </div>
          )}

          {/* Inline Native Scientific Approval Cards */}
          {detail?.pendingApprovals.map((apr) => (
            <ApprovalCard
              key={apr.approvalId}
              approval={apr}
              onResolve={handleResolveApproval}
            />
          ))}

          {/* Inline Sandboxed MCP-Apps Scientific Widgets */}
          {liveWidgets.map((w) => (
            <McpAppFrame
              key={w.id}
              resourceUri={w.resourceUri}
              widgetKind={w.widgetKind}
              toolResult={w.toolResult}
              onOpenStudio={onOpenStudio}
              onWidgetProposal={(proposal) => {
                setStagedProposal(proposal);
                if (activeThreadId) {
                  void client
                    .submitWidgetProposal(
                      activeThreadId,
                      proposal.widgetUri,
                      proposal.text,
                      proposal.structuredContent,
                    )
                    .then(() => refreshDetail(activeThreadId))
                    .catch(() => {});
                }
              }}
            />
          ))}

          {streamingText && (
            <div data-testid="drawer-streaming-text" className="mr-4 rounded-2xl border border-sky-300/25 bg-black/40 px-3.5 py-2.5 text-[13px] text-ink">
              <p className="whitespace-pre-wrap leading-relaxed">{streamingText}</p>
            </div>
          )}

          {error && (
            <p role="alert" data-testid="drawer-error" className="rounded-xl border border-rose-400/35 bg-rose-400/10 p-3 text-[12.5px] text-rose-200">
              {error}
            </p>
          )}
          <div ref={feedEndRef} />
        </div>

        {/* Context attachment chips & Staged Widget Proposal */}
        <footer className="border-t border-white/[0.08] px-5 pt-3">
          {stagedProposal && (
            <div data-testid="drawer-staged-proposal" className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-sky-300/35 bg-sky-300/10 px-3 py-1.5 text-[12px] text-sky-100">
              <span className="truncate">Staged proposal: {stagedProposal.text}</span>
              <button
                type="button"
                aria-label="Clear proposal"
                onClick={() => setStagedProposal(null)}
                className="text-sky-200 hover:text-white"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {suggestedAttachments.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5">
              {suggestedAttachments.slice(0, 4).map((path) => {
                const attached = attachedPaths.includes(path);
                return (
                  <button
                    key={path}
                    type="button"
                    data-testid={`attach-chip-${path}`}
                    onClick={() =>
                      setAttachedPaths((prev) =>
                        attached ? prev.filter((p) => p !== path) : [...prev, path],
                      )
                    }
                    className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] transition ${
                      attached
                        ? 'border-sky-300/50 bg-sky-300/15 text-sky-100'
                        : 'border-white/[0.08] bg-white/[0.03] text-muted hover:text-white'
                    }`}
                  >
                    <Paperclip className="h-2.5 w-2.5" aria-hidden="true" />
                    {path.split('/').pop()}
                  </button>
                );
              })}
            </div>
          )}

          <form onSubmit={(e) => void handleSend(e)} className="flex items-end gap-2">
            <textarea
              aria-label="Ask Lab Partner"
              data-testid="drawer-prompt-input"
              rows={2}
              value={prompt}
              disabled={isThreadLockedOffline}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder={
                isThreadLockedOffline
                  ? 'Thread locked in Strict Offline — fork to local Ollama above.'
                  : 'Ask your Lab Partner (summary-only handles, zero pixels sent)…'
              }
              className="min-h-[44px] flex-1 resize-none rounded-2xl border border-white/[0.12] bg-black/45 px-3.5 py-2.5 text-[13px] text-ink placeholder:text-muted disabled:opacity-45"
            />
            {isWorking ? (
              <button
                type="button"
                data-testid="drawer-cancel-btn"
                onClick={() => activeThreadId && void client.cancelTurn(activeThreadId)}
                className="inline-flex h-11 items-center gap-1.5 rounded-2xl border border-rose-400/40 bg-rose-400/15 px-3.5 text-[12.5px] font-semibold text-rose-100"
              >
                <Square className="h-3.5 w-3.5" aria-hidden="true" />
                Stop
              </button>
            ) : (
              <button
                type="submit"
                data-testid="drawer-send-btn"
                disabled={!prompt.trim() || isThreadLockedOffline}
                className="press-scale inline-flex h-11 items-center gap-1.5 rounded-2xl bg-white px-4 text-[13px] font-semibold text-obsidian disabled:opacity-40"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                Send
              </button>
            )}
          </form>

          <p className="mt-2 flex items-center gap-1.5 font-mono text-[10.5px] text-muted">
            <ShieldCheck className="h-3 w-3 text-emerald-300" aria-hidden="true" />
            All writes &amp; privacy releases require explicit approval and log to Ledger/attempts.jsonl.
          </p>
        </footer>
      </aside>
    </div>
  );
}
