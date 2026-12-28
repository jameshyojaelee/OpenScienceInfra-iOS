import { listenOsiEvent } from '@osi/mobile-kit';
import { isOsiDesktopHost } from './platform';
import type { LaunchOptions } from './routing';
import type { PrivacyTier } from './runs';

export type AgentProviderKind =
  | 'ollama-local'
  | 'claude-code-acp'
  | 'codex-acp'
  | 'gemini-cli-acp'
  | 'antigravity-acp'
  | 'opencode-acp';

export interface DiscoveredProvider {
  kind: AgentProviderKind;
  displayName: string;
  available: boolean;
  localOfflineAttested: boolean;
  command: string | null;
  models: string[];
  unavailableReason: string | null;
}

export interface ThreadRecord {
  threadId: string;
  parentThreadId: string | null;
  projectId: string;
  title: string;
  mode: 'drawer' | 'mission_control' | string;
  provider: AgentProviderKind;
  model: string | null;
  acpSessionId: string | null;
  privacyTier: PrivacyTier;
  isolationKind: 'vault_shared' | 'vault_run' | 'git_worktree' | string;
  isolationPath: string | null;
  environmentId: string;
  status: 'idle' | 'working' | 'needs_approval' | 'slurm_running' | 'locked_offline' | 'error' | string;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadMessageRecord {
  seq: number;
  threadId: string;
  role: 'user' | 'assistant' | 'tool' | 'system' | 'widget' | 'approval' | string;
  content: Record<string, unknown>;
  createdAt: string;
}

export interface PendingApprovalRecord {
  approvalId: string;
  threadId: string;
  kind: 'osi_act_plan' | 'thumbnail_egress' | 'design_confirm' | 'acp_permission' | 'slurm_submit' | string;
  summary: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'approved' | 'denied' | 'expired' | string;
  decidedAt: string | null;
  createdAt: string;
}

export interface ThreadDetail {
  thread: ThreadRecord;
  messages: ThreadMessageRecord[];
  pendingApprovals: PendingApprovalRecord[];
}

export interface PlanStep {
  content: string;
  status: string;
  priority?: string | null;
}

export type AgentStreamEvent =
  | { type: 'message_delta'; thread_id: string; delta: string }
  | { type: 'thought_delta'; thread_id: string; delta: string }
  | { type: 'plan_updated'; thread_id: string; entries: PlanStep[] }
  | { type: 'tool_call_started'; thread_id: string; tool_call_id: string; title: string; kind: string; input: unknown }
  | { type: 'tool_call_updated'; thread_id: string; tool_call_id: string; status: string; output?: unknown }
  | { type: 'approval_requested'; thread_id: string; approval_id: string; kind: string; summary: string; payload: Record<string, unknown> }
  | { type: 'approval_resolved'; thread_id: string; approval_id: string; approved: boolean }
  | { type: 'widget_payload'; thread_id: string; resource_uri: string; widget_kind: string; tool_result: Record<string, unknown> }
  | { type: 'turn_finished'; thread_id: string; stop_reason: string; final_text: string }
  | { type: 'turn_error'; thread_id: string; code: string; message: string }
  | { type: 'offline_locked'; killed_sessions: number; locked_threads: string[] };

export type IsolationKind = 'vault_shared' | 'vault_run' | 'git_worktree';

export interface CreateThreadInput {
  projectId?: string | null;
  title?: string;
  mode?: 'drawer' | 'mission_control';
  provider: AgentProviderKind;
  model?: string | null;
  parentThreadId?: string | null;
  isolationKind?: IsolationKind;
  environmentId?: string;
}

export interface SpawnIsolatedThreadInput {
  projectId?: string | null;
  title?: string;
  provider: AgentProviderKind;
  model?: string | null;
  parentThreadId?: string | null;
  isolationKind: IsolationKind;
  environmentId?: string;
  rawRefs?: string[];
  repoPath?: string | null;
  baseRef?: string | null;
}

export interface CodeDiffFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  patch: string;
}

export interface CodeDiffBundle {
  baseRef: string;
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
  files: CodeDiffFile[];
}

export interface MeasurementDelta {
  key: string;
  label: string;
  unit: string;
  baseline: number | null;
  candidate: number | null;
  delta: number | null;
  foldChange: number | null;
  statusBefore: string | null;
  statusAfter: string | null;
}

export interface CalibrationDiff {
  beforeStatus: string;
  afterStatus: string;
  beforeUmPerPx: number | null;
  afterUmPerPx: number | null;
  calibrationLost: boolean;
}

export interface ParameterDelta {
  name: string;
  before: unknown;
  after: unknown;
}

export interface ArtifactDigestDelta {
  path: string;
  change: 'added' | 'changed' | 'removed' | string;
  beforeSha256: string | null;
  afterSha256: string | null;
}

export interface ScienceDiffBundle {
  baselineRunId: string | null;
  candidateRunId: string | null;
  studyStateBefore: string | null;
  studyStateAfter: string | null;
  calibration: CalibrationDiff | null;
  measurements: MeasurementDelta[];
  parameters: ParameterDelta[];
  artifacts: ArtifactDigestDelta[];
}

export interface DualDiffBundle {
  code: CodeDiffBundle | null;
  science: ScienceDiffBundle | null;
}

export interface DualDiffInput {
  threadId?: string | null;
  projectId?: string | null;
  baseRef?: string | null;
  baselineRunId?: string | null;
  candidateRunId?: string | null;
}

export interface HpcEnvironment {
  id: string;
  name: string;
  sshAlias: string;
  remoteScratchRoot: string;
  defaultPartition: string | null;
  defaultAccount: string | null;
  remoteOsiBin: string;
  remoteAcpCmd: string | null;
}

export interface RemoteJobRecord {
  remoteJobId: string;
  environmentId: string;
  threadId: string | null;
  projectId: string;
  slurmJobId: string;
  status: string;
  remoteWorkDir: string;
  resourcesSummary: Record<string, unknown>;
  lastLogTail: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubmitSlurmRecipeInput {
  environmentId: string;
  threadId: string;
  projectId?: string | null;
  recipeYaml: string;
}

export interface BlindedPullReceipt {
  runId: string;
  projectId: string;
  remoteJobId: string;
  localDir: string;
  contactSheetPath: string;
  fileCount: number;
  blinded: boolean;
  calibrated: boolean;
}

export interface PairedDevice {
  deviceId: string;
  deviceName: string;
  publicKeyHex: string;
  pairedAt: string;
}

export interface CompanionStatus {
  enabled: boolean;
  blockedByStrictOffline: boolean;
  hostFingerprint: string;
  hostPublicKeyHex: string;
  pairedDevices: PairedDevice[];
  hasPendingPairing: boolean;
}

export interface PairingChallenge {
  pairingUri: string;
  pairingCode: string;
  hostFingerprint: string;
  expiresAt: string;
}

export interface CompletePairingInput {
  pairingCode: string;
  deviceName: string;
  devicePublicKeyHex: string;
}

export interface SignedRemoteApproval {
  deviceId: string;
  approvalId: string;
  approved: boolean;
  payloadSha256: string;
  nonce: string;
  signatureHex: string;
}

export interface AgentClient {
  readonly mode: 'desktop' | 'preview';
  discoverProviders(): Promise<DiscoveredProvider[]>;
  listThreads(projectId?: string | null, limit?: number): Promise<ThreadRecord[]>;
  createThread(input: CreateThreadInput): Promise<ThreadRecord>;
  getThread(threadId: string): Promise<ThreadDetail>;
  deleteThread(threadId: string): Promise<void>;
  forkThreadToOllama(sourceThreadId: string, model?: string | null): Promise<ThreadRecord>;
  sendPrompt(threadId: string, prompt: string, attachedPaths?: string[]): Promise<{ threadId: string; status: string }>;
  cancelTurn(threadId: string): Promise<void>;
  listApprovals(threadId?: string | null, onlyPending?: boolean): Promise<PendingApprovalRecord[]>;
  resolveApproval(approvalId: string, approved: boolean, optionId?: string | null): Promise<PendingApprovalRecord>;
  submitWidgetProposal(
    threadId: string,
    widgetUri: string,
    text: string,
    structuredContent: Record<string, unknown>,
  ): Promise<ThreadMessageRecord>;
  // Layer 3 Mission Control: Dual isolation & Dual Diff
  spawnIsolatedThread(input: SpawnIsolatedThreadInput): Promise<ThreadRecord>;
  cleanupThreadIsolation(threadId: string): Promise<void>;
  getDualDiff(input: DualDiffInput): Promise<DualDiffBundle>;
  // Layer 3 Mission Control: HPC / Slurm
  hpcListEnvironments(): Promise<HpcEnvironment[]>;
  hpcSaveEnvironment(environment: HpcEnvironment): Promise<HpcEnvironment[]>;
  hpcDeleteEnvironment(environmentId: string): Promise<HpcEnvironment[]>;
  hpcSubmitSlurmRecipe(input: SubmitSlurmRecipeInput): Promise<RemoteJobRecord>;
  hpcListJobs(projectId?: string | null): Promise<RemoteJobRecord[]>;
  hpcRefreshJob(remoteJobId: string): Promise<RemoteJobRecord>;
  hpcCancelJob(remoteJobId: string): Promise<RemoteJobRecord>;
  hpcPullOutputs(remoteJobId: string): Promise<BlindedPullReceipt>;
  // Layer 3 Mission Control: Ed25519 Mobile Companion Approvals
  companionStatus(): Promise<CompanionStatus>;
  companionCreatePairing(endpointHint: string): Promise<PairingChallenge>;
  companionCompletePairing(input: CompletePairingInput): Promise<PairedDevice>;
  companionVerifyRemoteApproval(signed: SignedRemoteApproval): Promise<PendingApprovalRecord>;
  companionRevokeDevice(deviceId: string): Promise<CompanionStatus>;
  onEvent(handler: (event: AgentStreamEvent) => void): () => void;
}

const DEEP_LINK_RE = /^openscienceinfra:\/\/open\/([a-z][a-z0-9-]{1,63})(\?[A-Za-z0-9._~%=&-]*)?$/;
const OPAQUE_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;

/** Strictly validate an `openscienceinfra://open/<slug>?...` deep link emitted by a sandboxed widget. */
export function parseSafeOsiDeepLink(
  rawUrl: unknown,
): { slug: string; options: LaunchOptions } | null {
  if (typeof rawUrl !== 'string') return null;
  const match = DEEP_LINK_RE.exec(rawUrl.trim());
  if (!match) return null;
  const slug = match[1]!;
  const query = match[2] ?? '';
  const options: LaunchOptions = {};
  if (query && query !== '?') {
    const params = new URLSearchParams(query.slice(1));
    for (const [k, v] of params.entries()) {
      if (k === 'studio') {
        if (v !== slug) return null;
      } else if (k === 'runId') {
        if (!OPAQUE_ID_RE.test(v)) return null;
        options.runId = v;
      } else if (k === 'handoffId') {
        if (!OPAQUE_ID_RE.test(v)) return null;
        options.handoffId = v;
      } else if (k === 'step' || k === 'inputId') {
        if (!OPAQUE_ID_RE.test(v)) return null;
      } else {
        return null;
      }
    }
  }
  return { slug, options };
}

function getNativeInvoke():
  | ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>)
  | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window.__TAURI_INTERNALS__?.invoke ?? window.__TAURI__?.core?.invoke) as
    | ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>)
    | undefined;
}

export function createDesktopAgentClient(): AgentClient {
  const invoke = async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    const fn = getNativeInvoke();
    if (!fn) throw new Error('Desktop Lab Partner requires native Tauri IPC');
    return (await fn(cmd, args)) as T;
  };

  return {
    mode: 'desktop',
    discoverProviders: () => invoke<DiscoveredProvider[]>('plugin:osi-agent|agent_discover_providers'),
    listThreads: (projectId, limit = 100) =>
      invoke<ThreadRecord[]>('plugin:osi-agent|agent_list_threads', {
        ...(projectId ? { projectId } : {}),
        limit,
      }),
    createThread: (input) =>
      invoke<ThreadRecord>('plugin:osi-agent|agent_create_thread', {
        request: {
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(input.title ? { title: input.title } : {}),
          ...(input.mode ? { mode: input.mode } : {}),
          provider: input.provider,
          ...(input.model ? { model: input.model } : {}),
          ...(input.parentThreadId ? { parentThreadId: input.parentThreadId } : {}),
          ...(input.isolationKind ? { isolationKind: input.isolationKind } : {}),
          ...(input.environmentId ? { environmentId: input.environmentId } : {}),
        },
      }),
    getThread: (threadId) =>
      invoke<ThreadDetail>('plugin:osi-agent|agent_get_thread', { threadId }),
    deleteThread: (threadId) =>
      invoke<void>('plugin:osi-agent|agent_delete_thread', { threadId }),
    forkThreadToOllama: (sourceThreadId, model) =>
      invoke<ThreadRecord>('plugin:osi-agent|agent_fork_thread_to_ollama', {
        sourceThreadId,
        ...(model ? { model } : {}),
      }),
    sendPrompt: (threadId, prompt, attachedPaths = []) =>
      invoke<{ threadId: string; status: string }>('plugin:osi-agent|agent_send_prompt', {
        request: { threadId, prompt, attachedPaths },
      }),
    cancelTurn: (threadId) =>
      invoke<void>('plugin:osi-agent|agent_cancel_turn', { threadId }),
    listApprovals: (threadId, onlyPending = true) =>
      invoke<PendingApprovalRecord[]>('plugin:osi-agent|agent_list_approvals', {
        ...(threadId ? { threadId } : {}),
        onlyPending,
      }),
    resolveApproval: (approvalId, approved, optionId) =>
      invoke<PendingApprovalRecord>('plugin:osi-agent|agent_resolve_approval', {
        request: {
          approvalId,
          approved,
          ...(optionId ? { optionId } : {}),
        },
      }),
    submitWidgetProposal: (threadId, widgetUri, text, structuredContent) =>
      invoke<ThreadMessageRecord>('plugin:osi-agent|agent_submit_widget_proposal', {
        request: { threadId, widgetUri, text, structuredContent },
      }),
    spawnIsolatedThread: (input) =>
      invoke<ThreadRecord>('plugin:osi-agent|agent_spawn_isolated_thread', {
        request: {
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(input.title ? { title: input.title } : {}),
          provider: input.provider,
          ...(input.model ? { model: input.model } : {}),
          ...(input.parentThreadId ? { parentThreadId: input.parentThreadId } : {}),
          isolationKind: input.isolationKind,
          ...(input.environmentId ? { environmentId: input.environmentId } : {}),
          rawRefs: input.rawRefs ?? [],
          ...(input.repoPath ? { repoPath: input.repoPath } : {}),
          ...(input.baseRef ? { baseRef: input.baseRef } : {}),
        },
      }),
    cleanupThreadIsolation: (threadId) =>
      invoke<void>('plugin:osi-agent|agent_cleanup_thread_isolation', { threadId }),
    getDualDiff: (input) =>
      invoke<DualDiffBundle>('plugin:osi-agent|agent_get_dual_diff', {
        request: {
          ...(input.threadId ? { threadId: input.threadId } : {}),
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(input.baseRef ? { baseRef: input.baseRef } : {}),
          ...(input.baselineRunId ? { baselineRunId: input.baselineRunId } : {}),
          ...(input.candidateRunId ? { candidateRunId: input.candidateRunId } : {}),
        },
      }),
    hpcListEnvironments: () =>
      invoke<HpcEnvironment[]>('plugin:osi-agent|hpc_list_environments'),
    hpcSaveEnvironment: (environment) =>
      invoke<HpcEnvironment[]>('plugin:osi-agent|hpc_save_environment', { environment }),
    hpcDeleteEnvironment: (environmentId) =>
      invoke<HpcEnvironment[]>('plugin:osi-agent|hpc_delete_environment', { environmentId }),
    hpcSubmitSlurmRecipe: (input) =>
      invoke<RemoteJobRecord>('plugin:osi-agent|hpc_submit_slurm_recipe', {
        request: {
          environmentId: input.environmentId,
          threadId: input.threadId,
          ...(input.projectId ? { projectId: input.projectId } : {}),
          recipeYaml: input.recipeYaml,
        },
      }),
    hpcListJobs: (projectId) =>
      invoke<RemoteJobRecord[]>('plugin:osi-agent|hpc_list_jobs', {
        ...(projectId ? { projectId } : {}),
      }),
    hpcRefreshJob: (remoteJobId) =>
      invoke<RemoteJobRecord>('plugin:osi-agent|hpc_refresh_job', { remoteJobId }),
    hpcCancelJob: (remoteJobId) =>
      invoke<RemoteJobRecord>('plugin:osi-agent|hpc_cancel_job', { remoteJobId }),
    hpcPullOutputs: (remoteJobId) =>
      invoke<BlindedPullReceipt>('plugin:osi-agent|hpc_pull_outputs', { remoteJobId }),
    companionStatus: () => invoke<CompanionStatus>('plugin:osi-agent|companion_status'),
    companionCreatePairing: (endpointHint) =>
      invoke<PairingChallenge>('plugin:osi-agent|companion_create_pairing', { endpointHint }),
    companionCompletePairing: (input) =>
      invoke<PairedDevice>('plugin:osi-agent|companion_complete_pairing', { request: input }),
    companionVerifyRemoteApproval: (signed) =>
      invoke<PendingApprovalRecord>('plugin:osi-agent|companion_verify_remote_approval', { signed }),
    companionRevokeDevice: (deviceId) =>
      invoke<CompanionStatus>('plugin:osi-agent|companion_revoke_device', { deviceId }),
    onEvent: (handler) => {
      let disposed = false;
      let unlisten: (() => void) | null = null;
      void listenOsiEvent<AgentStreamEvent>('osi-agent:event', handler)
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});
      return () => {
        disposed = true;
        unlisten?.();
      };
    },
  };
}

export function createPreviewAgentClient(): AgentClient {
  const providers: DiscoveredProvider[] = [
    {
      kind: 'ollama-local',
      displayName: 'Local Ollama (Strict Offline Ready)',
      available: false,
      localOfflineAttested: true,
      command: 'http://127.0.0.1:11434',
      models: [],
      unavailableReason: 'Built-in Lab Partner requires the OpenScienceInfra Desktop app.',
    },
    {
      kind: 'claude-code-acp',
      displayName: 'Claude Code (ACP)',
      available: false,
      localOfflineAttested: false,
      command: null,
      models: [],
      unavailableReason: 'Available in OpenScienceInfra Desktop.',
    },
    {
      kind: 'codex-acp',
      displayName: 'Codex (ACP)',
      available: false,
      localOfflineAttested: false,
      command: null,
      models: [],
      unavailableReason: 'Available in OpenScienceInfra Desktop.',
    },
    {
      kind: 'gemini-cli-acp',
      displayName: 'Gemini CLI (ACP)',
      available: false,
      localOfflineAttested: false,
      command: null,
      models: [],
      unavailableReason: 'Available in OpenScienceInfra Desktop.',
    },
  ];
  return {
    mode: 'preview',
    discoverProviders: async () => providers,
    listThreads: async () => [],
    createThread: async () => {
      throw new Error('OpenScienceInfra Desktop is required to run built-in Lab Partner threads.');
    },
    getThread: async () => {
      throw new Error('Thread unavailable in browser preview.');
    },
    deleteThread: async () => {},
    forkThreadToOllama: async () => {
      throw new Error('OpenScienceInfra Desktop is required to fork to local Ollama.');
    },
    sendPrompt: async () => {
      throw new Error('OpenScienceInfra Desktop is required to run Lab Partner prompts.');
    },
    cancelTurn: async () => {},
    listApprovals: async () => [],
    resolveApproval: async () => {
      throw new Error('No live approvals in browser preview.');
    },
    submitWidgetProposal: async () => {
      throw new Error('No live thread in browser preview.');
    },
    spawnIsolatedThread: async () => {
      throw new Error('OpenScienceInfra Desktop is required to spawn isolated Mission Control threads.');
    },
    cleanupThreadIsolation: async () => {},
    getDualDiff: async () => ({ code: null, science: null }),
    hpcListEnvironments: async () => [],
    hpcSaveEnvironment: async () => {
      throw new Error('OpenScienceInfra Desktop is required to link SSH/Slurm HPC clusters.');
    },
    hpcDeleteEnvironment: async () => [],
    hpcSubmitSlurmRecipe: async () => {
      throw new Error('OpenScienceInfra Desktop is required to submit Slurm recipes.');
    },
    hpcListJobs: async () => [],
    hpcRefreshJob: async () => {
      throw new Error('Remote Slurm jobs require OpenScienceInfra Desktop.');
    },
    hpcCancelJob: async () => {
      throw new Error('Remote Slurm jobs require OpenScienceInfra Desktop.');
    },
    hpcPullOutputs: async () => {
      throw new Error('Blinded HPC output pull requires OpenScienceInfra Desktop.');
    },
    companionStatus: async () => ({
      enabled: false,
      blockedByStrictOffline: false,
      hostFingerprint: 'preview-host',
      hostPublicKeyHex: '',
      pairedDevices: [],
      hasPendingPairing: false,
    }),
    companionCreatePairing: async () => {
      throw new Error('OpenScienceInfra Desktop is required to pair a Mobile Companion.');
    },
    companionCompletePairing: async () => {
      throw new Error('OpenScienceInfra Desktop is required to pair a Mobile Companion.');
    },
    companionVerifyRemoteApproval: async () => {
      throw new Error('OpenScienceInfra Desktop is required for Companion approvals.');
    },
    companionRevokeDevice: async () => ({
      enabled: false,
      blockedByStrictOffline: false,
      hostFingerprint: 'preview-host',
      hostPublicKeyHex: '',
      pairedDevices: [],
      hasPendingPairing: false,
    }),
    onEvent: () => () => {},
  };
}

export function createHubAgentClient(): AgentClient {
  return isOsiDesktopHost() ? createDesktopAgentClient() : createPreviewAgentClient();
}
