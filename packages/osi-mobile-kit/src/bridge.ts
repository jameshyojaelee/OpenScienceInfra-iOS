/**
 * Typed client for the Open Science Infra Host Context (`window.__OSI_HOST__` v1 & v2),
 * the shared `plugin:osi-platform|*` bridge, and the `plugin:osi-store|*` package store IPC.
 */

import type {
  CapturePreflightInput,
  CapturePreflightResult,
  QuadHomographyInput,
  QuadHomographyResult,
} from './arBenchCapture';
import type {
  CreatedIosPairingChallenge,
  CreateIosPairingChallengeInput,
  IosQrPairingAckV2,
  IosQrPairingChallengeV2,
  OsiLiveV2Payload,
  OsiSignedEnvelopeV2,
  PencilStrokeBatchInput,
  PencilStrokeBatchResult,
  SignOsiEnvelopeInput,
  VerifiedIosPairingSession,
  VerifiedOsiEnvelopeResult,
  VerifyOsiEnvelopeOptions,
} from './pencilCompanion';

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export type OsiHostPlatform = 'macos' | 'windows' | 'linux' | 'ios' | 'ipados';
export type OsiCustomProtocol = 'osiapp' | 'tauri' | 'https';

export interface OsiHostCapabilities {
  isolatedWindow: boolean;
  nativeSidecars: boolean;
  uvPython: boolean;
  r2LazyBundles: boolean;
  strictOfflineEnforced: boolean;
  customProtocol: OsiCustomProtocol;
}

export interface OsiHostContext {
  readonly schemaVersion: 1 | 2;
  readonly hostVersion: string;
  readonly runtime?: 'pwa' | 'native';
  readonly platform: OsiHostPlatform;
  readonly studioSlug: string;
  readonly vaultRoot: string;
  readonly safeAreaInsets: SafeAreaInsets;
  readonly applePencilConnected: boolean;
  readonly capabilities?: Partial<OsiHostCapabilities>;
  readonly resolveBinaryUrl?: (relativePath: string) => string;
  readonly pendingOpenFile?: string | null;
  readonly pendingHandoffId?: string | null;
  readonly pendingRunId?: string | null;
  readonly returnToHub: () => void;
  readonly openStudio: (
    slug: string,
    options?: { handoffId?: string; filePath?: string; runId?: string },
  ) => Promise<void>;
}

export type OsiPrivacyFloor = 'open_local_default' | 'summary_only' | 'strict_offline';

export interface OsiStorePermissions {
  vaultRead: string[];
  vaultWrite: string[];
  networkAllowlist: string[];
  subprocess: boolean;
  privacyFloor?: OsiPrivacyFloor;
}

/*
 * `plugin:osi-store|*` responses. Every type below mirrors one Rust serde struct field for
 * field (`crates/osi-core`, `osi-platform-core` and `osi-supervisor` in the OpenScienceInfra repo).
 * Change them together with the Rust side; `bridge.test.ts` holds payloads serialized by Rust.
 */

/** `osi_platform_core::permissions::PermissionSet`. Rust always sends every field. */
export interface PermissionSet extends OsiStorePermissions {
  privacyFloor: OsiPrivacyFloor;
}

/** `osi_core::error::OsiError` (`error.v1`). Tauri rejects with this object. */
export interface OsiStoreError {
  schemaVersion: 'error.v1';
  /** SCREAMING_SNAKE_CASE, for example `APPROVAL_REQUIRED` or `NOT_FOUND`. */
  code: string;
  /** False when the command was refused before it changed anything. */
  executed: boolean;
  message: string;
  didYouMean?: string[];
  correctedArgs?: unknown;
  strikeCount?: number;
}

/** `osi_supervisor::store::InstalledApp`. */
export interface InstalledAppSummary {
  id: string;
  version: string;
  previousVersion: string | null;
  runtime: string;
  sha256: string;
  installedAtIso: string;
  permissions: PermissionSet;
}

/** `osi_supervisor::store::BrokenApp`: an install directory the host refuses to trust. */
export interface BrokenApp {
  id: string;
  error: OsiStoreError;
}

/** `osi_supervisor::store::InstalledApps`, returned by `store_list_installed`. */
export interface InstalledApps {
  apps: InstalledAppSummary[];
  broken: BrokenApp[];
}

/** `osi_platform_core::permissions::PermissionDiff`. */
export interface PermissionDiff {
  requiresReconsent: boolean;
  addedVaultRead: string[];
  addedVaultWrite: string[];
  addedNetworkAllowlist: string[];
  removedVaultRead: string[];
  removedVaultWrite: string[];
  removedNetworkAllowlist: string[];
  subprocessEscalated: boolean;
  privacyFloorRelaxed: boolean;
  reasons: string[];
  diffSha256: string;
}

/**
 * `osi_supervisor::store::PermissionPreview`, returned by `store_preview_permission_diff`.
 * Rust flattens the diff into this object (`#[serde(flatten)]`), so `diffSha256` and `reasons`
 * are top-level fields. There is no nested `diff` and no `consentToken` in the response: build
 * the token with {@link consentTokenFor}.
 */
export interface PermissionPreview extends PermissionDiff {
  appId: string;
  /** Null on a first install. */
  fromVersion: string | null;
  toVersion: string;
  firstInstall: boolean;
  /** True when `store_install_verified` needs an {@link UpgradeConsentToken} for this change. */
  requiresConsent: boolean;
}

/** `osi_platform_core::permissions::UpgradeConsentToken`, sent to `store_install_verified`. */
export interface UpgradeConsentToken {
  appId: string;
  oldVersion: string;
  newVersion: string;
  diffSha256: string;
}

/** `osi_supervisor::installer::InstallReceipt`, returned by `store_install_verified`. */
export interface InstallReceipt {
  appId: string;
  version: string;
  targetsVersion: number;
  installDir: string;
  bundleSha256: string;
  manifestSha256: string;
  toolManifestSha256: string;
}

/** `osi_supervisor::hub::RollbackReceipt`, returned by `store_rollback_app`. */
export interface RollbackReceipt {
  appId: string;
  activeVersion: string;
}

/** `osi_supervisor::store::StudioCapability`: what one studio window may call. */
export interface StudioCapability {
  identifier: string;
  windowLabel: string;
  commands: string[];
  tools: string[];
  networkAllowlist: string[];
}

/** `osi_supervisor::store::WindowIsolationPolicy`, from `store_get_window_isolation_policy`. */
export interface WindowIsolationPolicy {
  appId: string;
  version: string;
  label: string;
  url: string;
  profileDir: string;
  /** 16 bytes. */
  dataStoreIdentifier: number[];
  withGlobalTauri: boolean;
  strictOffline: boolean;
  capability: StudioCapability;
  initializationScript: string;
}

export interface ResolveStudioBinaryUrlOptions {
  r2BaseUrl?: string;
  version?: string;
  githubFallbackUrl?: string;
}

export interface OsiSystemInfo {
  deviceClass: 'iphone' | 'ipad' | 'desktop';
  osVersion: string;
  memoryTierMb: number;
  safeAreaInsets: SafeAreaInsets;
  vaultRoot: string;
  strictOffline: boolean;
  applePencilSupported: boolean;
}

export interface PickedFile {
  path: string;
  name: string;
  extension: string;
  sizeBytes: number;
  sha256?: string;
}

export interface MultiUtiClipboardPayload {
  pdfBase64?: string;
  svgString?: string;
  pngBase64?: string;
  plainText?: string;
  customUti?: string;
  customDataBase64?: string;
  localOnly?: boolean;
}

export interface LabImageCaptureOptions {
  format?: 'dng' | 'tiff' | 'png';
  lockExposure?: boolean;
  showAlignmentGrid?: boolean;
  label?: string;
}

export interface LabImageCaptureResult {
  path: string;
  name: string;
  width: number;
  height: number;
  bitDepth: number;
  format: string;
  sha256: string;
}

export interface VideoExportCapabilities {
  available: boolean;
  backend: 'avassetwriter' | 'unavailable';
  encoders: {
    h264: boolean;
    hevc: boolean;
    gif: boolean;
    webp: boolean;
  };
}

export interface VideoExportStartRequest {
  width: number;
  height: number;
  fps: number;
  format: 'mp4' | 'hevc' | 'gif' | 'webp';
  suggestedName: string;
  totalFrames?: number;
}

export interface HandoffAttachedFile {
  path: string;
  name: string;
  mimeType: string;
  sha256: string;
  sizeBytes: number;
}

export type OsiHandoffPayloadContract =
  | 'osi.panel.svg/1'
  | 'osi.panel.svg-raster/1'
  | 'osi.panel.png/1'
  | 'osi.table/1'
  | 'osi.plate/1'
  | 'osi.roi/1'
  | 'osi.design/1';

export interface HandoffPayload {
  schemaVersion?: 'osi-handoff-v2';
  handoffId: string;
  fromStudio: string;
  toStudio: string;
  fromApp?: string;
  toApp?: string;
  mimeType: string;
  label: string;
  artifactId?: string;
  fileName: string;
  filePath: string;
  createdAtIso: string;
  metadata?: Record<string, unknown>;
  sizeBytes?: number;
  consumedAtIso?: string;
  protocol?: 'osi-handoff-v2';
  payloadContract?: OsiHandoffPayloadContract;
  rawSha256?: string;
  sha256?: string;
  cleanSha256?: string;
  provenance?: Record<string, unknown>;
  sourceUri?: string;
  sourceRev?: string;
  appVersion?: string;
  recipeSha256?: string;
  rawInputSha256s?: string[];
  attachedFiles?: HandoffAttachedFile[];
}

export type HapticStyle = 'light' | 'medium' | 'heavy' | 'selection' | 'success' | 'warning';

type RawInvoke = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
type RawListen = <T = unknown>(
  event: string,
  handler: (ev: { payload: T }) => void,
) => Promise<() => void>;

declare global {
  interface Window {
    __OSI_HOST__?: OsiHostContext;
    __TAURI__?: { core?: { invoke?: RawInvoke }; event?: { listen?: RawListen } };
    __TAURI_INTERNALS__?: { invoke?: RawInvoke };
  }
}

export function getOsiHost(): OsiHostContext | null {
  if (typeof window === 'undefined') return null;
  return window.__OSI_HOST__ ?? null;
}

export function isOsiMobileHost(): boolean {
  return getOsiHost() !== null;
}

const DEFAULT_WEB_PWA_CAPABILITIES: OsiHostCapabilities = {
  isolatedWindow: false,
  nativeSidecars: false,
  uvPython: false,
  r2LazyBundles: true,
  strictOfflineEnforced: false,
  customProtocol: 'https',
};

const DEFAULT_IOS_V1_CAPABILITIES: OsiHostCapabilities = {
  isolatedWindow: false,
  nativeSidecars: false,
  uvPython: false,
  r2LazyBundles: false,
  strictOfflineEnforced: true,
  customProtocol: 'tauri',
};

const DEFAULT_DESKTOP_CAPABILITIES: OsiHostCapabilities = {
  isolatedWindow: true,
  nativeSidecars: true,
  uvPython: true,
  r2LazyBundles: false,
  strictOfflineEnforced: true,
  customProtocol: 'osiapp',
};

function isDesktopPlatform(platform: OsiHostPlatform | undefined): boolean {
  return platform === 'macos' || platform === 'windows' || platform === 'linux';
}

/**
 * Return normalized host capabilities for v1 & v2 `window.__OSI_HOST__` contexts,
 * falling back to safe Web PWA defaults when running outside a native host.
 */
export function getHostCapabilities(host: OsiHostContext | null = getOsiHost()): OsiHostCapabilities {
  if (!host) {
    return { ...DEFAULT_WEB_PWA_CAPABILITIES };
  }
  const base =
    host.runtime === 'pwa'
      ? DEFAULT_WEB_PWA_CAPABILITIES
      : isDesktopPlatform(host.platform)
        ? DEFAULT_DESKTOP_CAPABILITIES
        : DEFAULT_IOS_V1_CAPABILITIES;
  if (!host.capabilities) {
    return { ...base };
  }
  return {
    isolatedWindow: host.capabilities.isolatedWindow ?? base.isolatedWindow,
    nativeSidecars: host.capabilities.nativeSidecars ?? base.nativeSidecars,
    uvPython: host.capabilities.uvPython ?? base.uvPython,
    r2LazyBundles: host.capabilities.r2LazyBundles ?? base.r2LazyBundles,
    strictOfflineEnforced: host.capabilities.strictOfflineEnforced ?? base.strictOfflineEnforced,
    customProtocol: host.capabilities.customProtocol ?? base.customProtocol,
  };
}

function normalizeRelativeAssetPath(relativePath: string): string {
  // eslint-disable-next-line no-control-regex
  if (!relativePath || /[\\:?#%\u0000-\u001f\u007f]/.test(relativePath)) {
    throw new Error(`Invalid relative binary path (forbidden characters): ${relativePath}`);
  }
  const stripped = relativePath.startsWith('./')
    ? relativePath.slice(2)
    : relativePath.startsWith('/')
      ? relativePath.slice(1)
      : relativePath;
  if (!stripped) {
    throw new Error(`Invalid relative binary path (empty): ${relativePath}`);
  }
  const parts = stripped.split('/');
  for (const segment of parts) {
    if (segment === '..') {
      throw new Error(`Invalid relative binary path (traversal rejected): ${relativePath}`);
    }
    if (segment === '' || segment.startsWith('.')) {
      throw new Error(`Invalid relative binary path (empty or hidden segment): ${relativePath}`);
    }
  }
  return parts.join('/');
}

const DEFAULT_R2_BUNDLES_ORIGIN = 'https://bundles.openscienceinfra.com';

/**
 * Resolve a studio asset/binary URL across all OSI host targets:
 * - Custom host resolver (`host.resolveBinaryUrl`) when running in the matching studio context
 * - Desktop installed studio (`osiapp` protocol): `osiapp://<slug>/<path>`
 * - iOS / iPadOS or desktop bundled studio (`tauri` protocol): `/studios/<slug>/<path>`
 * - Web PWA (no native host or `https` protocol): R2 CDN (`https://bundles.openscienceinfra.com/<slug>/<version>/<path>`)
 *   or `githubFallbackUrl` when R2 is disabled/unconfigured.
 */
const STUDIO_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const STUDIO_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const RESERVED_STUDIO_SLUGS: ReadonlySet<string> = new Set([
  'osi-platform',
  'osi-store',
  'osi',
  'core',
  'event',
  'hub',
]);

function validateHttpsBaseUrl(raw: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid ${label}: ${raw}`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) {
    throw new Error(`${label} must be a credential-free HTTPS URL: ${raw}`);
  }
  return parsed.href.replace(/\/+$/, '');
}

function validateBundleVersion(version: string): string {
  if (
    typeof version !== 'string' ||
    !STUDIO_VERSION_RE.test(version) ||
    version.includes('..') ||
    version.includes('/') ||
    version.includes('\\')
  ) {
    throw new Error(`Invalid studio bundle version: ${String(version)}`);
  }
  return version;
}

export function resolveStudioBinaryUrl(
  slug: string,
  relativePath: string,
  options: ResolveStudioBinaryUrlOptions = {},
): string {
  const cleanSlug = slug.trim().toLowerCase();
  if (!STUDIO_SLUG_RE.test(cleanSlug)) {
    throw new Error(`Invalid studio slug: ${slug}`);
  }
  const cleanPath = normalizeRelativeAssetPath(relativePath);
  const host = getOsiHost();

  if (host?.resolveBinaryUrl && (!host.studioSlug || host.studioSlug === cleanSlug)) {
    return host.resolveBinaryUrl(cleanPath);
  }

  if (host) {
    const caps = getHostCapabilities(host);
    if (caps.customProtocol === 'osiapp') {
      return `osiapp://${cleanSlug}/${cleanPath}`;
    }
    if (caps.customProtocol === 'tauri') {
      return `/studios/${cleanSlug}/${cleanPath}`;
    }
  }

  if (options.r2BaseUrl === '' && options.githubFallbackUrl) {
    const ghBase = validateHttpsBaseUrl(options.githubFallbackUrl, 'githubFallbackUrl');
    return `${ghBase}/${cleanPath}`;
  }

  const r2Base = validateHttpsBaseUrl(
    options.r2BaseUrl ?? DEFAULT_R2_BUNDLES_ORIGIN,
    'r2BaseUrl',
  );
  if (options.version !== undefined) {
    const safeVersion = validateBundleVersion(options.version);
    return `${r2Base}/${cleanSlug}/${encodeURIComponent(safeVersion)}/${cleanPath}`;
  }
  return `${r2Base}/${cleanSlug}/${cleanPath}`;
}

function getRawInvoke(): RawInvoke | null {
  if (typeof window === 'undefined') return null;
  return window.__TAURI__?.core?.invoke ?? window.__TAURI_INTERNALS__?.invoke ?? null;
}

/**
 * Invoke a studio-scoped command:
 * - On desktop standalone: `invoke(cmd, args)`
 * - Inside OpenScienceInfra-iOS: `invoke("plugin:<slug>|<cmd>", args)`
 */
export async function invokeStudio<T = unknown>(
  slug: string,
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const cleanSlug = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
  if (
    !STUDIO_SLUG_RE.test(cleanSlug) ||
    RESERVED_STUDIO_SLUGS.has(cleanSlug) ||
    cleanSlug.includes(':') ||
    cleanSlug.includes('|')
  ) {
    throw new Error(`Invalid studio slug for invokeStudio: ${String(slug)}`);
  }
  if (typeof cmd !== 'string' || cmd.length === 0 || cmd.includes('|') || cmd.includes('\0')) {
    throw new Error(`Invalid studio command for invokeStudio: ${String(cmd)}`);
  }
  const raw = getRawInvoke();
  if (!raw) {
    throw new Error(`Tauri IPC unavailable for ${cleanSlug}:${cmd}`);
  }
  const qualified = isOsiMobileHost() && !cmd.startsWith('plugin:') ? `plugin:${cleanSlug}|${cmd}` : cmd;
  return raw<T>(qualified, args);
}

/**
 * Invoke a shared native platform command (`plugin:osi-platform|<cmd>`).
 */
export async function invokeOsiPlatform<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const raw = getRawInvoke();
  if (!raw) {
    throw new Error(`OSI platform IPC unavailable for ${cmd}`);
  }
  return raw<T>(`plugin:osi-platform|${cmd}`, args);
}

/**
 * Invoke a Store/Registry command (`plugin:osi-store|<cmd>`).
 */
export async function invokeOsiStore<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const raw = getRawInvoke();
  if (!raw) {
    throw new Error(`OSI store IPC unavailable for ${cmd}`);
  }
  return raw<T>(`plugin:osi-store|${cmd}`, args);
}

/**
 * Build the consent token for an upgrade the user has just approved. It names both versions and
 * the exact permission diff, so the host refuses it if any of the three has changed since.
 * Returns null when no consent is needed, including on a first install.
 */
export function consentTokenFor(preview: PermissionPreview): UpgradeConsentToken | null {
  if (!preview.requiresConsent || preview.fromVersion === null) return null;
  return {
    appId: preview.appId,
    oldVersion: preview.fromVersion,
    newVersion: preview.toVersion,
    diffSha256: preview.diffSha256,
  };
}

/** Recognize the `error.v1` object that a refused store command rejects with. */
export function isOsiStoreError(value: unknown): value is OsiStoreError {
  if (typeof value !== 'object' || value === null) return false;
  const error = value as Partial<OsiStoreError>;
  return (
    error.schemaVersion === 'error.v1' &&
    typeof error.code === 'string' &&
    typeof error.message === 'string'
  );
}

export const osiStore = {
  listInstalled: () => invokeOsiStore<InstalledApps>('store_list_installed'),
  previewPermissionDiff: (appId: string, version?: string) =>
    invokeOsiStore<PermissionPreview>('store_preview_permission_diff', {
      appId,
      version: version ?? null,
    }),
  installVerified: (
    appId: string,
    version?: string,
    consent?: UpgradeConsentToken | null,
  ) =>
    invokeOsiStore<InstallReceipt>('store_install_verified', {
      appId,
      version: version ?? null,
      consent: consent ?? null,
    }),
  rollbackApp: (appId: string) =>
    invokeOsiStore<RollbackReceipt>('store_rollback_app', {
      appId,
    }),
  getWindowIsolationPolicy: (appId: string) =>
    invokeOsiStore<WindowIsolationPolicy>('store_get_window_isolation_policy', {
      appId,
    }),
};

export const osiPlatform = {
  getSystemInfo: () => invokeOsiPlatform<OsiSystemInfo>('get_system_info'),
  setStrictOffline: (enabled: boolean) =>
    invokeOsiPlatform<boolean>('set_strict_offline', { enabled }),
  pickFiles: (extensions: string[], multiple = true) =>
    invokeOsiPlatform<PickedFile[]>('pick_files', { extensions, multiple }),
  pickFolder: (purpose?: string) =>
    invokeOsiPlatform<PickedFile | null>('pick_folder', { purpose: purpose ?? null }),
  saveOrShareFile: (
    suggestedName: string,
    bytesBase64: string,
    mimeType = 'application/octet-stream',
    anchorRect?: { x: number; y: number; width: number; height: number },
  ) =>
    invokeOsiPlatform<{ path: string; shared: boolean }>('save_or_share_file', {
      suggestedName,
      bytesBase64,
      mimeType,
      anchorRect: anchorRect ?? null,
    }),
  vaultList: (studioSlug?: string) =>
    invokeOsiPlatform<PickedFile[]>('vault_list', { studioSlug: studioSlug ?? null }),
  vaultReadBytes: (path: string) =>
    invokeOsiPlatform<{ bytesBase64: string; sizeBytes: number }>('vault_read_bytes', { path }),
  vaultWriteBytes: (studioSlug: string, relativeName: string, bytesBase64: string) =>
    invokeOsiPlatform<PickedFile>('vault_write_bytes', {
      studioSlug,
      relativeName,
      bytesBase64,
    }),
  writeClipboardMultiUti: (payload: MultiUtiClipboardPayload) =>
    invokeOsiPlatform<{ ok: boolean }>('write_clipboard_multi_uti', { payload }),
  captureLabImage: (options: LabImageCaptureOptions = {}) =>
    invokeOsiPlatform<LabImageCaptureResult | null>('capture_lab_image', { options }),
  videoExportProbe: () =>
    invokeOsiPlatform<VideoExportCapabilities>('video_export_probe'),
  videoExportStart: (request: VideoExportStartRequest) =>
    invokeOsiPlatform<{ sessionId: string }>('video_export_start', { request }),
  videoExportPushFrame: (sessionId: string, frameIndex: number, rgbaBase64: string) =>
    invokeOsiPlatform<void>('video_export_push_frame', { sessionId, frameIndex, rgbaBase64 }),
  videoExportFinish: (sessionId: string) =>
    invokeOsiPlatform<{ path: string; sizeBytes: number; durationSec: number }>('video_export_finish', {
      sessionId,
    }),
  videoExportCancel: (sessionId: string) =>
    invokeOsiPlatform<void>('video_export_cancel', { sessionId }),
  createHandoff: (input: {
    fromStudio: string;
    toStudio: string;
    mimeType: string;
    label: string;
    fileName: string;
    bytesBase64: string;
    metadata?: Record<string, unknown>;
    payloadContract?: OsiHandoffPayloadContract;
    cleanSha256?: string;
    sourceUri?: string;
    sourceRev?: string;
    appVersion?: string;
    recipeSha256?: string;
    rawInputSha256s?: string[];
    attachedFiles?: HandoffAttachedFile[];
  }) => invokeOsiPlatform<HandoffPayload>('create_handoff', { input }),
  consumeHandoff: (handoffId: string) =>
    invokeOsiPlatform<{ payload: HandoffPayload; bytesBase64: string }>('consume_handoff', {
      handoffId,
    }),
  listHandoffs: (toStudio?: string) =>
    invokeOsiPlatform<HandoffPayload[]>('list_handoffs', { toStudio: toStudio ?? null }),
  triggerHaptic: (style: HapticStyle = 'light') =>
    invokeOsiPlatform<void>('trigger_haptic', { style }).catch(() => {}),
  ensureOdrPack: (tag: string) =>
    invokeOsiPlatform<{ tag: string; ready: boolean; mountPath: string | null }>('ensure_odr_pack', {
      tag,
    }),
  liveV2: {
    signEnvelope: <TPayload extends OsiLiveV2Payload = OsiLiveV2Payload>(
      input: SignOsiEnvelopeInput<TPayload>,
      secret: string,
    ) =>
      invokeOsiPlatform<OsiSignedEnvelopeV2<TPayload>>('live_v2_sign_envelope', {
        input,
        secret,
      }),
    verifyEnvelope: <TPayload extends OsiLiveV2Payload = OsiLiveV2Payload>(
      envelope: OsiSignedEnvelopeV2<TPayload>,
      secret: string,
      options?: VerifyOsiEnvelopeOptions,
    ) =>
      invokeOsiPlatform<VerifiedOsiEnvelopeResult<TPayload>>('live_v2_verify_envelope', {
        envelope,
        secret,
        options: options ?? null,
      }),
    createIosPairingChallenge: (input: CreateIosPairingChallengeInput = {}) =>
      invokeOsiPlatform<CreatedIosPairingChallenge>('create_ios_pairing_challenge', { input }),
    verifyIosPairingAck: (
      challenge: IosQrPairingChallengeV2,
      ack: IosQrPairingAckV2,
      nowMs?: number,
    ) =>
      invokeOsiPlatform<VerifiedIosPairingSession>('verify_ios_pairing_ack', {
        challenge,
        ack,
        nowMs: nowMs ?? null,
      }),
    validatePencilStrokeBatch: (input: PencilStrokeBatchInput) =>
      invokeOsiPlatform<PencilStrokeBatchResult>('validate_pencil_stroke_batch', { input }),
    rectifyQuadHomographyParams: (input: QuadHomographyInput) =>
      invokeOsiPlatform<QuadHomographyResult>('rectify_quad_homography_params', { input }),
    evaluateCaptureGlareAndScale: (input: CapturePreflightInput) =>
      invokeOsiPlatform<CapturePreflightResult>('evaluate_capture_glare_and_scale', { input }),
  },
};

/**
 * Subscribe to host lifecycle events (`osi:memory-warning`, `osi:open-file`,
 * `osi:handoff-received`, `osi:pencil-double-tap`).
 */
export async function listenOsiEvent<T = unknown>(
  eventName: string,
  handler: (payload: T) => void,
): Promise<() => void> {
  if (typeof window === 'undefined') return () => {};
  const listen = window.__TAURI__?.event?.listen;
  if (listen) {
    return listen<T>(eventName, (ev) => handler(ev.payload));
  }
  const internals = window.__TAURI_INTERNALS__ as
    | {
        invoke?: RawInvoke;
        transformCallback?: (cb: (ev: { payload: T }) => void) => number;
        unregisterCallback?: (id: number) => void;
      }
    | undefined;
  if (internals?.invoke && typeof internals.transformCallback === 'function') {
    const handlerId = internals.transformCallback((ev) => handler(ev.payload));
    let eventId: number;
    try {
      eventId = await internals.invoke<number>('plugin:event|listen', {
        event: eventName,
        target: { kind: 'Any' },
        handler: handlerId,
      });
    } catch (err) {
      internals.unregisterCallback?.(handlerId);
      throw err;
    }
    return () => {
      void internals.invoke?.('plugin:event|unlisten', { event: eventName, eventId }).catch(() => {});
      internals.unregisterCallback?.(handlerId);
    };
  }
  const domHandler = (ev: Event) => {
    handler((ev as CustomEvent<T>).detail);
  };
  window.addEventListener(eventName, domHandler);
  return () => window.removeEventListener(eventName, domHandler);
}

/**
 * Mark document root with `osi-mobile-host` class when running inside OpenScienceInfra-iOS.
 */
export function initOsiMobileDocument(slug?: string): OsiHostContext | null {
  const host = getOsiHost();
  if (host && typeof document !== 'undefined') {
    document.documentElement.classList.add('osi-mobile-host');
    document.body.classList.add('osi-mobile-host');
    if (slug) {
      document.documentElement.dataset.osiStudio = slug;
    }
  }
  return host;
}
