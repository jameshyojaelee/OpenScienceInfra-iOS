import {
  listenOsiEvent,
  osiPlatform,
  type HandoffPayload,
  type HapticStyle,
  type OsiSystemInfo,
  type PickedFile,
} from '@osi/mobile-kit';
import type { ConnectReport } from '../components/ConnectAiWizard';
import { MOCK_HANDOFFS, MOCK_VAULT_FILES } from './mockData';
import { baseName, createBatchRunId, extensionCandidates, routeFileToStudio, type LaunchOptions } from './routing';
import type { PrivacyTier } from './runs';
import { STUDIOS } from './studios';

export type PlatformMode = 'native' | 'preview';

export interface ClientStatusInfo {
  target: string;
  configPath: string;
  exists: boolean;
  isSymlink: boolean;
  symlinkInAncestors: boolean;
  configured: boolean;
  permissionsOctal: string | null;
  permissionsSecure: boolean;
  issues: string[];
}

export interface ProjectInfo {
  id: string;
  root: string;
  privacyTier: PrivacyTier;
  hasRecipe: boolean;
  runCount: number;
  ledgerEntries: number;
}

export interface ProjectListResponse {
  vaultRoot: string;
  hasFlatV1: boolean;
  projects: ProjectInfo[];
}

export interface VaultRunRecord {
  runId: string;
  kind: 'osi-run' | 'osi-refs' | string;
  app: string;
  tool: string;
  status: string;
  studyState: string;
  privacyTier: PrivacyTier;
  createdAtIso: string;
  relativePath: string;
  payload: Record<string, unknown>;
}

export interface LedgerEntryRecord {
  seq: number;
  timestampIso: string;
  runId: string;
  app: string;
  tool: string;
  argsSha256: string;
  inputSha256s: string[];
  outputSha256s: string[];
  studyState: string;
  status: 'ok' | 'flagged' | 'refused' | 'error';
  prevHash: string;
  entryHash: string;
}

export interface MethodsSummaryRecord {
  attempts: number;
  executedAnalyses: number;
  flagged: number;
  refused: number;
  errors: number;
}

export interface LedgerEntriesResponse {
  vaultRoot: string;
  project?: string | null;
  verified: boolean;
  totalEntries: number;
  headHash?: string | null;
  summary: MethodsSummaryRecord;
  entries: LedgerEntryRecord[];
}

export interface HubBrokerRunRequest {
  project?: string | null;
  app: string;
  tool: string;
  args: Record<string, unknown>;
  design?: Record<string, unknown> | null;
  inferential?: boolean;
  requireCalibration?: boolean;
  dryRun?: boolean;
  targetPath?: string | null;
}

export interface HubBrokerActRequest {
  project?: string | null;
  app: string;
  tool: string;
  args: Record<string, unknown>;
  targetPath?: string | null;
}

export interface HubBrokerApproveRequest {
  project?: string | null;
  planId: string;
  app: string;
  tool: string;
  args: Record<string, unknown>;
  argsSha256: string;
  targetPath?: string | null;
}

export interface HubCompileRecipeRequest {
  project?: string | null;
  recipeYaml: string;
  target: 'cli' | 'python' | 'slurm';
}

export interface CompiledRecipeResponse {
  files: Record<string, string>;
  omitted: string[];
  warnings: string[];
}

/** Payload of the host's `osi:open-file` event (`OpenFileEventPayload` in src-tauri/src/lib.rs). */
export interface OpenFileEvent {
  path: string;
  extension: string;
  targetStudio?: string | null;
}

/** Payload of desktop `osi:hub-navigation` emitted when an isolated studio window requests `osiapp://hub/{open,return}`. */
export interface HubNavigationEvent {
  kind: 'return' | 'open';
  fromStudio: string;
  url: string;
}

/**
 * The subset of the shared `plugin:osi-platform|*` surface the Hub uses, with a
 * browser-preview implementation so `npm run dev:hub` and Playwright work outside Tauri.
 */
export interface HubPlatform {
  readonly mode: PlatformMode;
  getSystemInfo(): Promise<OsiSystemInfo>;
  setStrictOffline(enabled: boolean): Promise<boolean>;
  /** Resolves `[]` when the user cancels. */
  pickFiles(extensions: string[]): Promise<PickedFile[]>;
  /** Resolves `null` when the user cancels. */
  pickFolder(): Promise<PickedFile | null>;
  listHandoffs(): Promise<HandoffPayload[]>;
  vaultList(): Promise<PickedFile[]>;
  vaultWriteBytes?(studioSlug: string, relativeName: string, bytesBase64: string): Promise<PickedFile>;
  haptic(style?: HapticStyle): void;
  onHandoffReceived(handler: () => void): () => void;
  onOpenFile(handler: (event: OpenFileEvent) => void): () => void;
  onHubNavigation?(handler: (event: HubNavigationEvent) => void): () => void;
  /** Desktop Hub (`plugin:osi-store|*` & `plugin:osi|*`) live bridges. */
  inspectClients?(): Promise<ClientStatusInfo[]>;
  connectClient?(target: string, dryRun?: boolean): Promise<ConnectReport>;
  listProjects?(): Promise<ProjectListResponse>;
  initProject?(name: string, strictOffline?: boolean): Promise<ProjectInfo>;
  listRuns?(project?: string | null, limit?: number): Promise<VaultRunRecord[]>;
  readLedgerEntries?(project?: string | null, limit?: number): Promise<LedgerEntriesResponse>;
  brokerRun?(request: HubBrokerRunRequest): Promise<Record<string, unknown>>;
  brokerActPlan?(request: HubBrokerActRequest): Promise<Record<string, unknown>>;
  brokerActApprove?(request: HubBrokerApproveRequest): Promise<Record<string, unknown>>;
  compileRecipe?(request: HubCompileRecipeRequest): Promise<CompiledRecipeResponse>;
}

function getNativeInvoke(): ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window.__TAURI_INTERNALS__?.invoke ?? window.__TAURI__?.core?.invoke) as
    | ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>)
    | undefined;
}

/** True only when a Tauri IPC `invoke` is reachable (the kit's own check is not exported). */
export function hasNativeBridge(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.__TAURI__?.core?.invoke ?? window.__TAURI_INTERNALS__?.invoke);
}

/** True when running inside the OpenScienceInfra Desktop Tauri host (macOS/Windows/Linux). */
export function isOsiDesktopHost(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.__OSI_HOST__;
  if (!host) return false;
  return (
    host.platform === 'macos' ||
    host.platform === 'windows' ||
    host.platform === 'linux' ||
    Boolean(host.capabilities?.isolatedWindow)
  );
}

/**
 * Launch any studio (installed in `~/.osi/apps/<slug>/` or bundled) inside its own isolated
 * `studio-<slug>` desktop window. Desktop Hub MUST never navigate `main` to `/studios/<slug>/`.
 */
export async function invokeOpenDesktopStudioWindow(
  slug: string,
  options: LaunchOptions = {},
): Promise<void> {
  const invoke =
    typeof window !== 'undefined'
      ? (window.__TAURI_INTERNALS__?.invoke ?? window.__TAURI__?.core?.invoke)
      : undefined;
  if (!invoke) {
    throw new Error('Desktop studio window launcher requires native Tauri IPC');
  }
  await invoke('osi_host_open_studio_window', {
    slug,
    appId: slug,
    ...(options.filePath ? { filePath: options.filePath } : {}),
    ...(options.handoffId ? { handoffId: options.handoffId } : {}),
    ...(options.runId ? { runId: options.runId } : {}),
  });
}

/** Wrap the async `listenOsiEvent` so callers get a synchronous unsubscribe. */
function subscribe<T>(eventName: string, handler: (payload: T) => void): () => void {
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void listenOsiEvent<T>(eventName, handler)
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => {});
  return () => {
    disposed = true;
    unlisten?.();
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 24_576;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(''));
}

function sanitizeImportedRelName(rawName: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = rawName.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '').trim();
  return cleaned || 'import.bin';
}

async function importBrowserFilesIntoNativeVault(files: readonly File[]): Promise<PickedFile[]> {
  const out: PickedFile[] = [];
  const importId = createBatchRunId();
  for (const f of files) {
    const safeName = sanitizeImportedRelName(f.name);
    const matched = routeFileToStudio(safeName, STUDIOS);
    const studioTarget = matched?.slug ?? 'handoff';
    // Vault writes replace existing paths. Keep each selection and each file distinct,
    // even when two names become identical after sanitizing.
    const relName = `Imports/${importId}/${out.length + 1}/${safeName}`;
    const bytes = new Uint8Array(await f.arrayBuffer());
    out.push(await osiPlatform.vaultWriteBytes(studioTarget, relName, bytesToBase64(bytes)));
  }
  return out;
}

export function createNativePlatform(): HubPlatform {
  return {
    mode: 'native',
    getSystemInfo: () => osiPlatform.getSystemInfo(),
    setStrictOffline: async (enabled) => {
      const val = await osiPlatform.setStrictOffline(enabled);
      syncServiceWorkerStrictOffline(val);
      return val;
    },
    pickFiles: async (extensions) => {
      try {
        return (await osiPlatform.pickFiles(extensions, true)) ?? [];
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isOsiDesktopHost() && /not available on this platform/i.test(msg)) {
          const accept = extensions.map((e) => `.${e.replace(/^\./, '')}`).join(',');
          const picked = await browserPick({ directory: false, accept });
          return importBrowserFilesIntoNativeVault(picked);
        }
        throw err;
      }
    },
    pickFolder: async () => {
      try {
        return await osiPlatform.pickFolder('hub-import');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isOsiDesktopHost() && /not available on this platform/i.test(msg)) {
          const picked = await browserPick({ directory: true });
          const imported = await importBrowserFilesIntoNativeVault(picked);
          return imported[0] ?? null;
        }
        throw err;
      }
    },
    listHandoffs: () => osiPlatform.listHandoffs(),
    vaultList: () => osiPlatform.vaultList(),
    vaultWriteBytes: (studioSlug, relativeName, bytesBase64) =>
      osiPlatform.vaultWriteBytes(studioSlug, relativeName, bytesBase64),
    haptic: (style = 'selection') => {
      void osiPlatform.triggerHaptic(style);
    },
    onHandoffReceived: (handler) => subscribe('osi:handoff-received', () => handler()),
    onOpenFile: (handler) => subscribe<OpenFileEvent>('osi:open-file', handler),
    onHubNavigation: (handler) => subscribe<HubNavigationEvent>('osi:hub-navigation', handler),
    inspectClients: isOsiDesktopHost()
      ? async () => {
          const invoke = getNativeInvoke();
          if (!invoke) return [];
          return (await invoke('plugin:osi-store|connect_inspect_clients')) as ClientStatusInfo[];
        }
      : undefined,
    connectClient: isOsiDesktopHost()
      ? async (target, dryRun = false) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('Desktop connect requires native Tauri IPC');
          return (await invoke('plugin:osi-store|connect_run', {
            request: { targets: [target], dryRun },
          })) as ConnectReport;
        }
      : undefined,
    listProjects: isOsiDesktopHost()
      ? async () => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('list_projects requires native Tauri IPC');
          return (await invoke('plugin:osi|list_projects')) as ProjectListResponse;
        }
      : undefined,
    initProject: isOsiDesktopHost()
      ? async (name, strictOffline) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('init_project requires native Tauri IPC');
          return (await invoke('plugin:osi|init_project', {
            name,
            ...(strictOffline !== undefined ? { strictOffline } : {}),
          })) as ProjectInfo;
        }
      : undefined,
    listRuns: isOsiDesktopHost()
      ? async (project, limit = 100) => {
          const invoke = getNativeInvoke();
          if (!invoke) return [];
          return (await invoke('plugin:osi|list_runs', {
            ...(project ? { project } : {}),
            limit,
          })) as VaultRunRecord[];
        }
      : undefined,
    readLedgerEntries: isOsiDesktopHost()
      ? async (project, limit = 200) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('read_ledger_entries requires native Tauri IPC');
          return (await invoke('plugin:osi|read_ledger_entries', {
            ...(project ? { project } : {}),
            limit,
          })) as LedgerEntriesResponse;
        }
      : undefined,
    brokerRun: isOsiDesktopHost()
      ? async (request) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('hub_broker_run requires native Tauri IPC');
          return (await invoke('plugin:osi-store|hub_broker_run', {
            request,
          })) as Record<string, unknown>;
        }
      : undefined,
    brokerActPlan: isOsiDesktopHost()
      ? async (request) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('hub_broker_act_plan requires native Tauri IPC');
          return (await invoke('plugin:osi-store|hub_broker_act_plan', {
            request,
          })) as Record<string, unknown>;
        }
      : undefined,
    brokerActApprove: isOsiDesktopHost()
      ? async (request) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('hub_broker_act_approve requires native Tauri IPC');
          return (await invoke('plugin:osi-store|hub_broker_act_approve', {
            request,
          })) as Record<string, unknown>;
        }
      : undefined,
    compileRecipe: isOsiDesktopHost()
      ? async (request) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('hub_compile_recipe requires native Tauri IPC');
          return (await invoke('plugin:osi-store|hub_compile_recipe', {
            request,
          })) as CompiledRecipeResponse;
        }
      : undefined,
  };
}

const OFFLINE_STORAGE_KEY = 'osi:strict-offline';
const LEGACY_PREVIEW_OFFLINE_KEY = 'osi.hub.strictOffline';

function syncServiceWorkerStrictOffline(enabled: boolean): void {
  try {
    if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
      navigator.serviceWorker.controller.postMessage({
        type: 'OSI_SET_STRICT_OFFLINE',
        enabled,
      });
    }
  } catch {
    /* ignore SW message errors */
  }
}

function readPreviewOffline(): boolean {
  try {
    const primary = window.localStorage.getItem(OFFLINE_STORAGE_KEY);
    if (primary !== null) return primary === '1';
    return window.localStorage.getItem(LEGACY_PREVIEW_OFFLINE_KEY) === '1';
  } catch {
    return false;
  }
}

/** Opens a hidden `<input type="file">`; resolves `[]` on cancel. */
function browserPick(options: { directory: boolean; accept?: string }): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    if (options.accept) input.accept = options.accept;
    if (options.directory) input.setAttribute('webkitdirectory', '');
    input.style.display = 'none';
    let settled = false;
    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => finish(Array.from(input.files ?? [])));
    input.addEventListener('cancel', () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

function toPreviewFile(name: string, sizeBytes: number): PickedFile {
  const candidates = extensionCandidates(name);
  return {
    path: `preview://${name}`,
    name,
    extension: candidates[candidates.length - 1] ?? '',
    sizeBytes,
  };
}

export function createPreviewPlatform(): HubPlatform {
  return {
    mode: 'preview',
    getSystemInfo: async () => ({
      deviceClass: 'desktop',
      osVersion: 'browser-preview',
      memoryTierMb: 4096,
      safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      vaultRoot: 'OSI-Vault',
      strictOffline: readPreviewOffline(),
      applePencilSupported: false,
    }),
    setStrictOffline: async (enabled) => {
      try {
        window.localStorage.setItem(OFFLINE_STORAGE_KEY, enabled ? '1' : '0');
        window.localStorage.setItem(LEGACY_PREVIEW_OFFLINE_KEY, enabled ? '1' : '0');
      } catch {
        /* storage unavailable: keep in-memory state only */
      }
      syncServiceWorkerStrictOffline(enabled);
      return enabled;
    },
    pickFiles: async (extensions) => {
      const accept = extensions.map((e) => `.${e}`).join(',');
      const files = await browserPick({ directory: false, accept });
      return files.map((f) => toPreviewFile(f.name, f.size));
    },
    pickFolder: async () => {
      const files = await browserPick({ directory: true });
      if (files.length === 0) return null;
      const rel = (files[0] as File & { webkitRelativePath?: string }).webkitRelativePath ?? '';
      const folder = rel.split('/')[0] || baseName(files[0]?.name ?? 'Folder');
      const total = files.reduce((sum, f) => sum + f.size, 0);
      return toPreviewFile(folder, total);
    },
    listHandoffs: async () => MOCK_HANDOFFS.map((h) => ({ ...h })),
    vaultList: async () => MOCK_VAULT_FILES.map((f) => ({ ...f })),
    vaultWriteBytes: async (studioSlug, relativeName, bytesBase64) =>
      toPreviewFile(`${studioSlug}/${relativeName}`, bytesBase64.length),
    haptic: () => {},
    onHandoffReceived: (handler) => subscribe('osi:handoff-received', () => handler()),
    onOpenFile: (handler) => subscribe<OpenFileEvent>('osi:open-file', handler),
    onHubNavigation: (handler) => subscribe<HubNavigationEvent>('osi:hub-navigation', handler),
    inspectClients: isOsiDesktopHost()
      ? async () => {
          const invoke = getNativeInvoke();
          if (!invoke) return [];
          return (await invoke('plugin:osi-store|connect_inspect_clients')) as ClientStatusInfo[];
        }
      : undefined,
    connectClient: isOsiDesktopHost()
      ? async (target, dryRun = false) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('Desktop connect requires native Tauri IPC');
          return (await invoke('plugin:osi-store|connect_run', {
            request: { targets: [target], dryRun },
          })) as ConnectReport;
        }
      : undefined,
    listProjects: isOsiDesktopHost()
      ? async () => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('list_projects requires native Tauri IPC');
          return (await invoke('plugin:osi|list_projects')) as ProjectListResponse;
        }
      : undefined,
    initProject: isOsiDesktopHost()
      ? async (name, strictOffline) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('init_project requires native Tauri IPC');
          return (await invoke('plugin:osi|init_project', {
            name,
            ...(strictOffline !== undefined ? { strictOffline } : {}),
          })) as ProjectInfo;
        }
      : undefined,
    listRuns: isOsiDesktopHost()
      ? async (project, limit = 100) => {
          const invoke = getNativeInvoke();
          if (!invoke) return [];
          return (await invoke('plugin:osi|list_runs', {
            ...(project ? { project } : {}),
            limit,
          })) as VaultRunRecord[];
        }
      : undefined,
    readLedgerEntries: isOsiDesktopHost()
      ? async (project, limit = 200) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('read_ledger_entries requires native Tauri IPC');
          return (await invoke('plugin:osi|read_ledger_entries', {
            ...(project ? { project } : {}),
            limit,
          })) as LedgerEntriesResponse;
        }
      : undefined,
    brokerRun: isOsiDesktopHost()
      ? async (request) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('hub_broker_run requires native Tauri IPC');
          return (await invoke('plugin:osi-store|hub_broker_run', {
            request,
          })) as Record<string, unknown>;
        }
      : undefined,
    brokerActPlan: isOsiDesktopHost()
      ? async (request) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('hub_broker_act_plan requires native Tauri IPC');
          return (await invoke('plugin:osi-store|hub_broker_act_plan', {
            request,
          })) as Record<string, unknown>;
        }
      : undefined,
    brokerActApprove: isOsiDesktopHost()
      ? async (request) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('hub_broker_act_approve requires native Tauri IPC');
          return (await invoke('plugin:osi-store|hub_broker_act_approve', {
            request,
          })) as Record<string, unknown>;
        }
      : undefined,
    compileRecipe: isOsiDesktopHost()
      ? async (request) => {
          const invoke = getNativeInvoke();
          if (!invoke) throw new Error('hub_compile_recipe requires native Tauri IPC');
          return (await invoke('plugin:osi-store|hub_compile_recipe', {
            request,
          })) as CompiledRecipeResponse;
        }
      : undefined,
  };
}

export function createHubPlatform(): HubPlatform {
  return hasNativeBridge() ? createNativePlatform() : createPreviewPlatform();
}
