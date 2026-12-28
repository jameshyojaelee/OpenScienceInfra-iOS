import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  Cpu,
  FlaskConical,
  GitBranch,
  Layers,
  Lock,
  Send,
  Server,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AgentClient,
  AgentProviderKind,
  AgentStreamEvent,
  BlindedPullReceipt,
  DiscoveredProvider,
  HpcEnvironment,
  PendingApprovalRecord,
  PlanStep,
  ThreadDetail,
  ThreadRecord,
} from '../lib/agent';
import type { LaunchOptions } from '../lib/routing';
import type { HubRun, PrivacyTier } from '../lib/runs';
import { ApprovalCard } from './ApprovalCard';
import { CompanionInbox } from './CompanionInbox';
import { DualDiffViewer } from './DualDiffViewer';
import { HpcClusterPanel } from './HpcClusterPanel';
import { McpAppFrame } from './McpAppFrame';

type InspectorTab = 'diff' | 'approvals' | 'hpc' | 'widgets' | 'companion';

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

export interface MissionControlViewProps {
  client: AgentClient;
  activeProject: string | null;
  privacyTier: PrivacyTier;
  initialThreadId?: string | null;
  runs: readonly HubRun[];
  suggestedAttachments?: readonly string[];
  onOpenStudio?: (slug: string, options: LaunchOptions) => void;
  onPendingApprovalCountChange?: (count: number) => void;
  onOutputsPulled?: (receipt: BlindedPullReceipt) => void;
  onClose?: () => void;
}

function statusPillTone(status: string): string {
  switch (status) {
    case 'working':
      return 'border-sky-300/40 bg-sky-300/15 text-sky-200';
    case 'needs_approval':
      return 'border-amber-300/45 bg-amber-300/15 text-amber-200';
    case 'slurm_running':
      return 'border-violet-300/45 bg-violet-300/15 text-violet-200';
    case 'locked_offline':
      return 'border-rose-400/45 bg-rose-400/15 text-rose-200';
    case 'error':
      return 'border-rose-400/40 bg-rose-400/10 text-rose-200';
    default:
      return 'border-white/[0.1] bg-white/[0.04] text-muted';
  }
}

function isolationBadgeLabel(kind: string): string {
  if (kind === 'vault_run') return 'VaultRun';
  if (kind === 'git_worktree') return 'Worktree';
  return 'Shared';
}

export function MissionControlView({
  client,
  activeProject,
  privacyTier,
  initialThreadId = null,
  runs,
  suggestedAttachments = [],
  onOpenStudio,
  onPendingApprovalCountChange,
  onOutputsPulled,
  onClose,
}: MissionControlViewProps) {
  const strictOffline = privacyTier === 'strict_offline';
  const [providers, setProviders] = useState<DiscoveredProvider[]>([]);
  const [environments, setEnvironments] = useState<HpcEnvironment[]>([]);
  const [threads, setThreads] = useState<ThreadRecord[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(initialThreadId);
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [allPendingApprovals, setAllPendingApprovals] = useState<PendingApprovalRecord[]>([]);
  const [selectedProvider, setSelectedProvider] = useState<AgentProviderKind>('ollama-local');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [selectedEnvId, setSelectedEnvId] = useState<string>('local');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('diff');

  // Worktree spawn dialog inline state
  const [worktreeFormOpen, setWorktreeFormOpen] = useState(false);
  const [worktreeTitle, setWorktreeTitle] = useState('');
  const [worktreeRepoPath, setWorktreeRepoPath] = useState('');
  const [worktreeBaseRef, setWorktreeBaseRef] = useState('HEAD');

  // Active thread live streaming state
  const [prompt, setPrompt] = useState('');
  const [streamingText, setStreamingText] = useState('');
  const [livePlan, setLivePlan] = useState<PlanStep[]>([]);
  const [liveTools, setLiveTools] = useState<LiveToolCall[]>([]);
  const [liveWidgets, setLiveWidgets] = useState<LiveWidget[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const feedEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (initialThreadId) {
      setActiveThreadId(initialThreadId);
    }
  }, [initialThreadId]);

  const refreshThreadsAndApprovals = useCallback(async () => {
    try {
      const [list, approvals, envs] = await Promise.all([
        client.listThreads(activeProject, 100),
        client.listApprovals(null, true),
        client.hpcListEnvironments().catch(() => [] as HpcEnvironment[]),
      ]);
      setThreads(list);
      setAllPendingApprovals(approvals);
      setEnvironments(envs);
      onPendingApprovalCountChange?.(approvals.length);
      if (list.length > 0 && !activeThreadId) {
        setActiveThreadId(list[0]!.threadId);
      }
    } catch {
      /* ignore preview fallback */
    }
  }, [activeProject, activeThreadId, client, onPendingApprovalCountChange]);

  const refreshDetail = useCallback(
    async (tid: string) => {
      try {
        const next = await client.getThread(tid);
        setDetail(next);
      } catch {
        setDetail(null);
      }
    },
    [client],
  );

  useEffect(() => {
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
        const preferred = strictOffline ? ollama : list.find((p) => p.available) ?? ollama;
        if (preferred) setSelectedProvider(preferred.kind);
      })
      .catch(() => {});
    void refreshThreadsAndApprovals();
    return () => {
      cancelled = true;
    };
  }, [client, refreshThreadsAndApprovals, selectedModel, strictOffline]);

  useEffect(() => {
    if (activeThreadId) {
      void refreshDetail(activeThreadId);
    } else {
      setDetail(null);
    }
  }, [activeThreadId, refreshDetail]);

  // Subscribe to real-time agent stream events across all parallel threads.
  useEffect(() => {
    return client.onEvent((ev: AgentStreamEvent) => {
      if (ev.type === 'offline_locked') {
        setStreamingText('');
        setBusy(false);
        void refreshThreadsAndApprovals();
        if (activeThreadId) void refreshDetail(activeThreadId);
        return;
      }
      if (ev.type === 'approval_requested') {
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
        setAllPendingApprovals((prev) => {
          const next = [added, ...prev.filter((a) => a.approvalId !== added.approvalId)];
          onPendingApprovalCountChange?.(next.length);
          return next;
        });
        if (ev.thread_id === activeThreadId) {
          void refreshDetail(activeThreadId);
        }
        void refreshThreadsAndApprovals();
        return;
      }
      if (ev.type === 'approval_resolved') {
        void refreshThreadsAndApprovals();
        if (activeThreadId) void refreshDetail(activeThreadId);
        return;
      }

      if (activeThreadId && ev.thread_id !== activeThreadId) {
        if (ev.type === 'turn_finished' || ev.type === 'turn_error') {
          void refreshThreadsAndApprovals();
        }
        return;
      }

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
          void refreshThreadsAndApprovals();
          break;
        case 'turn_error':
          setStreamingText('');
          setBusy(false);
          setError(ev.message);
          if (activeThreadId) void refreshDetail(activeThreadId);
          void refreshThreadsAndApprovals();
          break;
        default:
          break;
      }
    });
  }, [activeThreadId, client, onPendingApprovalCountChange, refreshDetail, refreshThreadsAndApprovals]);

  useEffect(() => {
    feedEndRef.current?.scrollIntoView?.({ behavior: 'smooth' });
  }, [detail?.messages.length, streamingText]);

  const activeThread = detail?.thread ?? threads.find((t) => t.threadId === activeThreadId) ?? null;
  const isThreadLockedOffline =
    activeThread?.status === 'locked_offline' ||
    (strictOffline &&
      activeThread !== null &&
      (activeThread.provider !== 'ollama-local' || activeThread.environmentId !== 'local'));
  const isWorking = busy || activeThread?.status === 'working';

  // Organize threads into root + child tree order.
  const orderedThreads = useMemo(() => {
    const byId = new Map(threads.map((t) => [t.threadId, t]));
    const children = new Map<string, ThreadRecord[]>();
    const roots: ThreadRecord[] = [];
    for (const t of threads) {
      if (t.parentThreadId && byId.has(t.parentThreadId)) {
        const list = children.get(t.parentThreadId) ?? [];
        list.push(t);
        children.set(t.parentThreadId, list);
      } else {
        roots.push(t);
      }
    }
    const flat: Array<{ thread: ThreadRecord; depth: number }> = [];
    const visit = (node: ThreadRecord, depth: number) => {
      flat.push({ thread: node, depth });
      for (const child of children.get(node.threadId) ?? []) {
        visit(child, Math.min(depth + 1, 3));
      }
    };
    for (const root of roots) visit(root, 0);
    return flat;
  }, [threads]);

  const handleSpawnVaultRun = async () => {
    setError(null);
    const providerToUse: AgentProviderKind = strictOffline ? 'ollama-local' : selectedProvider;
    const envToUse = strictOffline ? 'local' : selectedEnvId;
    try {
      const created = await client.spawnIsolatedThread({
        projectId: activeProject,
        title: `${activeProject ?? 'Study'} · Assay Run`,
        provider: providerToUse,
        model: providerToUse === 'ollama-local' ? selectedModel || 'qwen2.5:14b' : null,
        parentThreadId: activeThreadId,
        isolationKind: 'vault_run',
        environmentId: envToUse,
        rawRefs: [...suggestedAttachments],
      });
      setThreads((prev) => [created, ...prev]);
      setActiveThreadId(created.threadId);
      setStreamingText('');
      setLiveTools([]);
      setLivePlan([]);
      setLiveWidgets([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not spawn VaultRun thread.');
    }
  };

  const handleSpawnWorktree = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const providerToUse: AgentProviderKind = strictOffline ? 'ollama-local' : selectedProvider;
    const envToUse = strictOffline ? 'local' : selectedEnvId;
    try {
      const created = await client.spawnIsolatedThread({
        projectId: activeProject,
        title: worktreeTitle.trim() || `${activeProject ?? 'Study'} · Pipeline Worktree`,
        provider: providerToUse,
        model: providerToUse === 'ollama-local' ? selectedModel || 'qwen2.5:14b' : null,
        parentThreadId: activeThreadId,
        isolationKind: 'git_worktree',
        environmentId: envToUse,
        repoPath: worktreeRepoPath.trim() || null,
        baseRef: worktreeBaseRef.trim() || 'HEAD',
      });
      setThreads((prev) => [created, ...prev]);
      setActiveThreadId(created.threadId);
      setWorktreeFormOpen(false);
      setWorktreeTitle('');
      setInspectorTab('diff');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not spawn Git Worktree thread.');
    }
  };

  const handleCleanupIsolation = async (tid: string) => {
    setError(null);
    try {
      await client.cleanupThreadIsolation(tid);
      await refreshThreadsAndApprovals();
      if (tid === activeThreadId) await refreshDetail(tid);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not clean up worktree isolation.');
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
      const providerToUse: AgentProviderKind = strictOffline ? 'ollama-local' : selectedProvider;
      try {
        const created = await client.createThread({
          projectId: activeProject,
          title: text.slice(0, 48),
          mode: 'mission_control',
          provider: providerToUse,
          model: providerToUse === 'ollama-local' ? selectedModel || 'qwen2.5:14b' : null,
          environmentId: strictOffline ? 'local' : selectedEnvId,
        });
        setThreads((prev) => [created, ...prev]);
        setActiveThreadId(created.threadId);
        tid = created.threadId;
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not start Mission Control thread.');
        return;
      }
    }

    setBusy(true);
    setPrompt('');
    setStreamingText('');
    setLiveTools([]);
    setLivePlan([]);
    try {
      await client.sendPrompt(tid, text, []);
      await refreshDetail(tid);
      await refreshThreadsAndApprovals();
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : 'Failed to send prompt.');
    }
  };

  const handleResolveApproval = async (approvalId: string, approved: boolean) => {
    setError(null);
    try {
      await client.resolveApproval(approvalId, approved);
      await refreshThreadsAndApprovals();
      if (activeThreadId) await refreshDetail(activeThreadId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resolve approval.');
    }
  };

  return (
    <section
      data-testid="mission-control-view"
      aria-label="Mission Control Scientific Agent Workbench"
      className="space-y-4"
    >
      {/* Top Workbench Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Layers className="h-5 w-5 text-sky-300" aria-hidden="true" />
            <h1 className="text-[22px] font-bold tracking-[-0.03em] text-white">
              Mission Control
            </h1>
            <span
              data-testid="mc-privacy-badge"
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] ${
                strictOffline
                  ? 'border-emerald-400/40 bg-emerald-400/15 text-emerald-200'
                  : 'border-white/[0.12] bg-white/[0.04] text-subtle'
              }`}
            >
              {strictOffline && <Lock className="h-3 w-3" aria-hidden="true" />}
              {strictOffline ? 'strict_offline · Air-Gapped' : privacyTier}
            </span>
          </div>
          <p className="mt-0.5 font-mono text-[11.5px] text-muted">
            Study Vault: {activeProject ?? 'Vault Root'} · Parallel Assay VaultRuns, Git Worktrees, Dual Diffs &amp; Slurm HPC
          </p>
        </div>
        {onClose && (
          <button
            type="button"
            data-testid="mc-close-btn"
            onClick={onClose}
            className="inline-flex h-9 items-center gap-1.5 rounded-full border border-white/[0.12] bg-white/[0.04] px-3.5 text-[12.5px] font-medium text-subtle hover:text-white"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            Back to Studios
          </button>
        )}
      </div>

      {/* 3-Pane Mission Control Grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* LEFT RAIL: Parallel Thread Tree & Spawn Controls */}
        <aside
          data-testid="mc-thread-rail"
          className="glass flex flex-col gap-3 rounded-2xl p-4 lg:col-span-3"
        >
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-mono text-[11px] font-semibold uppercase text-subtle">
                Parallel Threads ({threads.length})
              </span>
            </div>

            {/* Provider & Target Host selectors for new spawns */}
            <div className="grid grid-cols-1 gap-1.5">
              <select
                aria-label="Mission Control provider"
                data-testid="mc-provider-select"
                value={strictOffline ? 'ollama-local' : selectedProvider}
                onChange={(e) => setSelectedProvider(e.target.value as AgentProviderKind)}
                className="rounded-xl border border-white/[0.1] bg-black/45 px-2.5 py-1.5 text-[12px] text-ink"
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
                  const disabled = strictOffline && !p.localOfflineAttested;
                  return (
                    <option key={p.kind} value={p.kind} disabled={disabled}>
                      {p.displayName}
                      {disabled ? ' (Blocked Offline)' : ''}
                    </option>
                  );
                })}
              </select>

              <select
                aria-label="Target execution host"
                data-testid="mc-env-select"
                value={strictOffline ? 'local' : selectedEnvId}
                onChange={(e) => setSelectedEnvId(e.target.value)}
                className="rounded-xl border border-white/[0.1] bg-black/45 px-2.5 py-1.5 font-mono text-[11.5px] text-ink"
              >
                <option value="local">Host: Local Desktop</option>
                {environments.map((env) => (
                  <option key={env.id} value={env.id} disabled={strictOffline}>
                    HPC: {env.name} ({env.sshAlias})
                  </option>
                ))}
              </select>
            </div>

            {/* Dual Isolation Spawn Buttons */}
            <div className="grid grid-cols-1 gap-1.5 pt-1">
              <button
                type="button"
                data-testid="mc-spawn-vault-run"
                onClick={() => void handleSpawnVaultRun()}
                className="press-scale inline-flex h-9 items-center justify-center gap-1.5 rounded-xl border border-sky-300/35 bg-sky-300/12 px-2.5 text-[12px] font-semibold text-sky-100 hover:bg-sky-300/20"
              >
                <FlaskConical className="h-3.5 w-3.5" aria-hidden="true" />
                + Assay Thread (VaultRun)
              </button>
              <button
                type="button"
                data-testid="mc-spawn-worktree-toggle"
                onClick={() => setWorktreeFormOpen((v) => !v)}
                className="press-scale inline-flex h-9 items-center justify-center gap-1.5 rounded-xl border border-violet-300/35 bg-violet-300/12 px-2.5 text-[12px] font-semibold text-violet-100 hover:bg-violet-300/20"
              >
                <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
                + Code Thread (Worktree)
              </button>
            </div>

            {worktreeFormOpen && (
              <form
                data-testid="mc-worktree-form"
                onSubmit={(e) => void handleSpawnWorktree(e)}
                className="space-y-1.5 rounded-xl border border-violet-300/30 bg-black/50 p-2.5 text-[11.5px]"
              >
                <input
                  placeholder="Thread title (e.g. DESeq2 sensitivity)"
                  data-testid="mc-worktree-title"
                  value={worktreeTitle}
                  onChange={(e) => setWorktreeTitle(e.target.value)}
                  className="w-full rounded-lg border border-white/[0.1] bg-black/55 px-2 py-1 text-ink"
                />
                <input
                  placeholder="Git repo path (optional, defaults to workspace)"
                  data-testid="mc-worktree-repo"
                  value={worktreeRepoPath}
                  onChange={(e) => setWorktreeRepoPath(e.target.value)}
                  className="w-full rounded-lg border border-white/[0.1] bg-black/55 px-2 py-1 font-mono text-[11px] text-ink"
                />
                <input
                  placeholder="Base ref (HEAD)"
                  data-testid="mc-worktree-baseref"
                  value={worktreeBaseRef}
                  onChange={(e) => setWorktreeBaseRef(e.target.value)}
                  className="w-full rounded-lg border border-white/[0.1] bg-black/55 px-2 py-1 font-mono text-[11px] text-ink"
                />
                <button
                  type="submit"
                  data-testid="mc-spawn-worktree-submit"
                  className="h-8 w-full rounded-lg bg-white font-semibold text-obsidian"
                >
                  Create Isolated Worktree
                </button>
              </form>
            )}
          </div>

          {/* Thread Tree List */}
          <div className="max-h-[520px] space-y-1.5 overflow-y-auto pr-0.5">
            {orderedThreads.length === 0 ? (
              <p className="rounded-xl border border-dashed border-white/[0.08] p-3 text-[12px] text-muted">
                No parallel threads yet. Spawn an isolated Assay VaultRun or Git Worktree above.
              </p>
            ) : (
              orderedThreads.map(({ thread, depth }) => {
                const selected = thread.threadId === activeThreadId;
                return (
                  <button
                    key={thread.threadId}
                    type="button"
                    data-testid={`mc-thread-item-${thread.threadId}`}
                    onClick={() => {
                      setActiveThreadId(thread.threadId);
                      setStreamingText('');
                      setLiveTools([]);
                      setLivePlan([]);
                      setLiveWidgets([]);
                    }}
                    style={{ marginLeft: depth * 12 }}
                    className={`w-full rounded-xl border p-2.5 text-left transition ${
                      selected
                        ? 'border-sky-300/45 bg-sky-300/[0.1]'
                        : 'border-white/[0.07] bg-black/30 hover:border-white/[0.15]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate text-[12.5px] font-semibold text-white">
                        {thread.title}
                      </span>
                      <span
                        className={`shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[9.5px] uppercase ${statusPillTone(
                          thread.status,
                        )}`}
                      >
                        {thread.status}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1 font-mono text-[10px] text-muted">
                      <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-subtle">
                        {isolationBadgeLabel(thread.isolationKind)}
                      </span>
                      <span>{thread.provider}</span>
                      {thread.environmentId !== 'local' && (
                        <span className="text-sky-300">@{thread.environmentId}</span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* CENTER CANVAS: Active Thread Stream & Composer */}
        <div
          data-testid="mc-center-canvas"
          className="glass flex min-h-[600px] flex-col rounded-2xl lg:col-span-5"
        >
          {/* Active Thread Metadata Header */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] px-4 py-3">
            <div className="min-w-0">
              <p className="truncate text-[14.5px] font-semibold text-white">
                {activeThread?.title ?? 'Select or Spawn a Thread'}
              </p>
              {activeThread && (
                <p className="truncate font-mono text-[11px] text-muted">
                  {isolationBadgeLabel(activeThread.isolationKind)}
                  {activeThread.isolationPath ? ` · ${activeThread.isolationPath}` : ''} ·{' '}
                  {activeThread.environmentId}
                </p>
              )}
            </div>
            {activeThread?.isolationKind === 'git_worktree' && activeThread.isolationPath && (
              <button
                type="button"
                data-testid="mc-cleanup-isolation"
                onClick={() => void handleCleanupIsolation(activeThread.threadId)}
                className="inline-flex h-8 items-center gap-1 rounded-xl border border-rose-400/35 bg-rose-400/10 px-2.5 text-[11.5px] text-rose-200 hover:bg-rose-400/20"
              >
                <Trash2 className="h-3 w-3" aria-hidden="true" />
                Clean Worktree
              </button>
            )}
          </div>

          {isThreadLockedOffline && (
            <div
              role="alert"
              data-testid="mc-offline-lock-banner"
              className="mx-4 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-300/40 bg-amber-300/10 p-3 text-[12px] text-amber-100"
            >
              <span className="flex items-center gap-1.5">
                <Lock className="h-4 w-4 shrink-0" aria-hidden="true" />
                Remote/cloud thread locked by Strict Offline Mode.
              </span>
              <button
                type="button"
                data-testid="mc-fork-ollama-btn"
                onClick={() => void handleForkLocal()}
                className="inline-flex items-center gap-1 rounded-xl bg-white px-2.5 py-1 text-[11.5px] font-semibold text-obsidian"
              >
                <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
                Fork to Local Ollama
              </button>
            </div>
          )}

          {/* Conversation & Approvals Feed */}
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
            {!detail && !streamingText && (
              <div className="rounded-2xl border border-dashed border-white/[0.08] p-5 text-[13px] text-muted">
                <p className="font-medium text-ink">
                  Run parallel assay analyses and bioinformatics pipelines safely.
                </p>
                <p className="mt-1.5 leading-relaxed">
                  <strong>VaultRun</strong> threads isolate run outputs without duplicating raw multi-GB imaging/cytometry files.{' '}
                  <strong>Worktree</strong> threads isolate Git branches for Python/R/Nextflow edits with unified Code + Science Diffs.
                </p>
              </div>
            )}

            {detail?.messages.map((msg) => {
              const text =
                typeof msg.content.text === 'string' ? msg.content.text : JSON.stringify(msg.content);
              if (msg.role === 'user') {
                return (
                  <div
                    key={msg.seq}
                    data-testid="mc-msg-user"
                    className="ml-8 rounded-2xl border border-white/[0.1] bg-white/[0.06] px-3.5 py-2.5 text-[13px] text-white"
                  >
                    <p className="whitespace-pre-wrap">{text}</p>
                  </div>
                );
              }
              return (
                <div
                  key={msg.seq}
                  data-testid="mc-msg-assistant"
                  className="mr-4 rounded-2xl border border-white/[0.08] bg-black/35 px-3.5 py-2.5 text-[13px] text-ink"
                >
                  <div className="mb-1 flex items-center gap-1.5 font-mono text-[10.5px] text-muted">
                    <Bot className="h-3 w-3 text-sky-300" aria-hidden="true" />
                    <span>{detail.thread.provider}</span>
                  </div>
                  <p className="whitespace-pre-wrap leading-relaxed">{text}</p>
                </div>
              );
            })}

            {livePlan.length > 0 && (
              <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-3">
                <p className="font-mono text-[10.5px] uppercase text-subtle">Plan</p>
                <ul className="mt-1 space-y-1 text-[12px] text-ink">
                  {livePlan.map((step, i) => (
                    <li key={i}>
                      <span className="font-mono text-[10.5px] text-muted">[{step.status}]</span>{' '}
                      {step.content}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {liveTools.length > 0 && (
              <div className="space-y-1.5">
                {liveTools.map((tc) => (
                  <div
                    key={tc.id}
                    className="flex items-center justify-between rounded-xl border border-white/[0.08] bg-black/30 px-3 py-2 font-mono text-[11px]"
                  >
                    <span className="flex items-center gap-1.5 text-ink">
                      <Wrench className="h-3 w-3 text-sky-300" aria-hidden="true" />
                      {tc.title}
                    </span>
                    <span className="uppercase text-muted">{tc.status}</span>
                  </div>
                ))}
              </div>
            )}

            {detail?.pendingApprovals.map((apr) => (
              <ApprovalCard
                key={apr.approvalId}
                approval={apr}
                onResolve={handleResolveApproval}
              />
            ))}

            {streamingText && (
              <div className="mr-4 rounded-2xl border border-sky-300/25 bg-black/40 px-3.5 py-2.5 text-[13px] text-ink">
                <p className="whitespace-pre-wrap">{streamingText}</p>
              </div>
            )}

            {error && (
              <p
                role="alert"
                data-testid="mc-error"
                className="rounded-xl border border-rose-400/35 bg-rose-400/10 p-2.5 text-[12px] text-rose-200"
              >
                {error}
              </p>
            )}
            <div ref={feedEndRef} />
          </div>

          {/* Prompt Composer */}
          <form
            onSubmit={(e) => void handleSend(e)}
            className="flex items-end gap-2 border-t border-white/[0.08] p-3.5"
          >
            <textarea
              aria-label="Mission Control prompt"
              data-testid="mc-prompt-input"
              rows={2}
              disabled={isThreadLockedOffline}
              value={prompt}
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
                  : 'Dispatch instructions to this isolated thread…'
              }
              className="min-h-[44px] flex-1 resize-none rounded-2xl border border-white/[0.12] bg-black/45 px-3 py-2 text-[13px] text-ink placeholder:text-muted disabled:opacity-45"
            />
            {isWorking ? (
              <button
                type="button"
                data-testid="mc-cancel-btn"
                onClick={() => activeThreadId && void client.cancelTurn(activeThreadId)}
                className="inline-flex h-11 items-center gap-1 rounded-2xl border border-rose-400/40 bg-rose-400/15 px-3 text-[12px] font-semibold text-rose-100"
              >
                <Square className="h-3.5 w-3.5" aria-hidden="true" />
                Stop
              </button>
            ) : (
              <button
                type="submit"
                data-testid="mc-send-btn"
                disabled={!prompt.trim() || isThreadLockedOffline}
                className="press-scale inline-flex h-11 items-center gap-1 rounded-2xl bg-white px-4 text-[12.5px] font-semibold text-obsidian disabled:opacity-40"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                Send
              </button>
            )}
          </form>
        </div>

        {/* RIGHT INSPECTOR: Dual Diff, Unified Approvals, HPC/Slurm, Sandboxed Widgets, Companion */}
        <aside
          data-testid="mc-inspector"
          className="glass flex flex-col rounded-2xl p-4 lg:col-span-4"
        >
          <div
            role="tablist"
            aria-label="Mission Control inspector tabs"
            className="mb-3 flex flex-wrap items-center gap-1 border-b border-white/[0.08] pb-2.5"
          >
            <button
              type="button"
              role="tab"
              data-testid="mc-tab-diff"
              aria-selected={inspectorTab === 'diff'}
              onClick={() => setInspectorTab('diff')}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium ${
                inspectorTab === 'diff' ? 'bg-white text-obsidian font-semibold' : 'text-muted hover:text-white'
              }`}
            >
              <GitBranch className="h-3 w-3" aria-hidden="true" />
              Dual Diff
            </button>
            <button
              type="button"
              role="tab"
              data-testid="mc-tab-approvals"
              aria-selected={inspectorTab === 'approvals'}
              onClick={() => setInspectorTab('approvals')}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium ${
                inspectorTab === 'approvals' ? 'bg-white text-obsidian font-semibold' : 'text-muted hover:text-white'
              }`}
            >
              <ShieldAlert className="h-3 w-3" aria-hidden="true" />
              Approvals
              {allPendingApprovals.length > 0 && (
                <span
                  data-testid="mc-approvals-count"
                  className="ml-0.5 rounded-full bg-amber-300 px-1.5 font-mono text-[10px] font-bold text-obsidian"
                >
                  {allPendingApprovals.length}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              data-testid="mc-tab-hpc"
              aria-selected={inspectorTab === 'hpc'}
              onClick={() => setInspectorTab('hpc')}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium ${
                inspectorTab === 'hpc' ? 'bg-white text-obsidian font-semibold' : 'text-muted hover:text-white'
              }`}
            >
              <Server className="h-3 w-3" aria-hidden="true" />
              HPC / Slurm
            </button>
            <button
              type="button"
              role="tab"
              data-testid="mc-tab-widgets"
              aria-selected={inspectorTab === 'widgets'}
              onClick={() => setInspectorTab('widgets')}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium ${
                inspectorTab === 'widgets' ? 'bg-white text-obsidian font-semibold' : 'text-muted hover:text-white'
              }`}
            >
              <Sparkles className="h-3 w-3" aria-hidden="true" />
              Widgets
            </button>
            <button
              type="button"
              role="tab"
              data-testid="mc-tab-companion"
              aria-selected={inspectorTab === 'companion'}
              onClick={() => setInspectorTab('companion')}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium ${
                inspectorTab === 'companion' ? 'bg-white text-obsidian font-semibold' : 'text-muted hover:text-white'
              }`}
            >
              <Smartphone className="h-3 w-3" aria-hidden="true" />
              Companion
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {inspectorTab === 'diff' && (
              <DualDiffViewer
                client={client}
                activeThread={activeThread}
                activeProject={activeProject}
                runs={runs}
              />
            )}

            {inspectorTab === 'approvals' && (
              <div data-testid="mc-unified-approvals" className="space-y-3">
                {allPendingApprovals.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-white/[0.1] p-4 text-[12.5px] text-muted">
                    No pending approvals across parallel threads. Write actions, thumbnail releases, design confirmations, and Slurm submissions appear here.
                  </p>
                ) : (
                  allPendingApprovals.map((apr) => (
                    <ApprovalCard
                      key={apr.approvalId}
                      approval={apr}
                      onResolve={handleResolveApproval}
                    />
                  ))
                )}
              </div>
            )}

            {inspectorTab === 'hpc' && (
              <HpcClusterPanel
                client={client}
                activeThreadId={activeThreadId}
                activeProject={activeProject}
                strictOffline={strictOffline}
                onOutputsPulled={onOutputsPulled}
              />
            )}

            {inspectorTab === 'widgets' && (
              <div data-testid="mc-widgets-pane" className="space-y-3">
                {liveWidgets.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-white/[0.1] p-4 text-[12.5px] text-muted">
                    Interactive scientific MCP-Apps widgets (curves, flow gates, plasmids, chromatograms, histology QC) appear here inside sandboxed iframes.
                  </p>
                ) : (
                  liveWidgets.map((w) => (
                    <McpAppFrame
                      key={w.id}
                      resourceUri={w.resourceUri}
                      widgetKind={w.widgetKind}
                      toolResult={w.toolResult}
                      onOpenStudio={onOpenStudio}
                      onWidgetProposal={(proposal) => {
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
                  ))
                )}
              </div>
            )}

            {inspectorTab === 'companion' && (
              <CompanionInbox
                client={client}
                strictOffline={strictOffline}
                pendingApprovals={allPendingApprovals}
                onResolveApproval={handleResolveApproval}
              />
            )}
          </div>
        </aside>
      </div>
    </section>
  );
}
