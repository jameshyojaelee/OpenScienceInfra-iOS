/**
 * Web PWA R2 Decoupling & Registry v2 Client Loader / Verifier (`app.openscienceinfra.com`).
 *
 * Implements:
 * - Lazy Tier-0 bundle resolution (Cloudflare R2 CDN with automatic GitHub Pages fallback)
 * - "Open in Desktop" (`openscienceinfra://open?...`) deep links
 * - Client-side TUF-style registry checks (schema, expiration, monotonic rollback, revocation,
 *   and SHA-256 bundle integrity)
 * - Ed25519 signature verification, only when the caller supplies trusted keys. Without keys a
 *   catalog is reported as `unverified_preview`, never as verified.
 * - Permission escalation diffing requiring explicit user re-consent on upgrade
 */

import type { OsiPrivacyFloor, OsiStorePermissions } from '@osi/mobile-kit';
import publicRegistryJson from '../../public/registry.json';
import { canonicalJson } from './runs';

export type RegistryRuntime =
  | 'web-wasm'
  | 'mcp-stdio'
  | 'mcp-http'
  | 'native-sidecar'
  | 'uv-python'
  | 'cli';

export type RegistryTier = 'A' | 'B' | 'C';
export type RegistryDiscipline = 'biology' | 'chemistry' | 'analysis';
export type RuntimeLane = 'tier-0' | 'tier-1' | 'tier-2';

export interface RegistryPlatformArtifact {
  url: string;
  sizeBytes: number;
  sha256: string;
  /** Optional exact SHA-256 of the entry resource (e.g. `index.html`) when `sha256` holds the directory digest. */
  entrySha256?: string;
}

export interface RegistrySignature {
  keyId: string;
  sigHex: string;
}

export interface RegistrySigning {
  targetsVersion: number;
  expiresIso: string;
  signatures: RegistrySignature[];
}

export interface RegistryProvenance {
  repo: string;
  commit: string;
  attestation?: string;
}

export interface RegistryAppPermissions extends OsiStorePermissions {
  privacyFloor: OsiPrivacyFloor;
}

export interface RegistryAppEntry {
  id: string;
  version: string;
  tier: RegistryTier;
  discipline: RegistryDiscipline;
  engineOwner: string;
  runtime: RegistryRuntime;
  description: string;
  tags: string[];
  minHostVersion: string;
  platforms: Record<string, RegistryPlatformArtifact>;
  manifestSha256: string;
  toolManifestSha256: string;
  provenance?: RegistryProvenance;
  revoked?: boolean;
  /** Optional display metadata used by Store UI (omitted from strict registry.v2 JSON). */
  displayName?: string;
  accentHex?: string;
  externalReference?: boolean;
  permissions?: RegistryAppPermissions;
}

export interface RegistryV2 {
  schemaVersion: 'registry.v2';
  generatedAtIso: string;
  signing: RegistrySigning;
  apps: RegistryAppEntry[];
}

export type RegistryErrorCode =
  | 'INVALID_SCHEMA'
  | 'MISSING_SIGNATURES'
  | 'INVALID_SIGNATURE'
  | 'REGISTRY_EXPIRED'
  | 'ROLLBACK_REJECTED'
  | 'HASH_MISMATCH'
  | 'APP_REVOKED'
  | 'HOST_VERSION_UNSUPPORTED';

export interface InstallVerificationResult {
  ok: boolean;
  code?: RegistryErrorCode;
  message?: string;
  targetsVersion?: number;
  computedSha256?: string;
  expectedSha256?: string;
  revokedAppIds?: string[];
}

/**
 * - `verified`: a trusted Ed25519 key signed this exact catalog.
 * - `unverified_preview`: nobody checked the signature. Fine for browsing, not for installing.
 * - `invalid`: the signature was checked and refused, or the catalog is malformed.
 */
export type RegistrySignatureStatus = 'verified' | 'unverified_preview' | 'invalid';

export interface RegistryVerificationResult extends InstallVerificationResult {
  signatureStatus: RegistrySignatureStatus;
}

export interface PermissionDiffResult {
  escalated: boolean;
  requiresReconsent: boolean;
  addedVaultRead: string[];
  addedVaultWrite: string[];
  addedNetworkAllowlist: string[];
  subprocessEscalated: boolean;
  privacyFloorRelaxed: boolean;
  fromPrivacyFloor: OsiPrivacyFloor;
  toPrivacyFloor: OsiPrivacyFloor;
  reasons: string[];
}

export interface BundleResolution {
  appId: string;
  version: string;
  source: 'r2' | 'github-pages';
  url: string;
  r2Url: string;
  githubFallbackUrl: string;
  desktopDeepLink: string;
  externalReference: boolean;
}

export interface DesktopDeepLinkOptions {
  filePath?: string;
  handoffId?: string;
  runId?: string;
}

export interface ResolveStudioBundleOptions extends DesktopDeepLinkOptions {
  registry?: RegistryV2;
  r2Reachable?: boolean;
  r2Configured?: boolean;
  r2Origin?: string;
}

export interface VerifyRegistryOptions {
  nowIso?: string;
  storedTargetsVersion?: number;
  targetAppId?: string;
  allowRevokedInCatalog?: boolean;
  /** Override allowed HTTPS bundle origins (defaults to R2 + GitHub Pages origins). */
  allowedOrigins?: readonly string[];
  /** Optional host semver (e.g. `"0.1.0"`); when provided, rejects entries whose `minHostVersion` exceeds it. */
  hostVersion?: string;
}

/**
 * Ed25519 public keys by `keyId`: 64 hex characters, or the 32 bytes as the desktop host's
 * `trusted_keys.json` stores them.
 */
export type TrustedRegistryKeys = Readonly<Record<string, string | readonly number[] | Uint8Array>>;

export interface VerifySignedRegistryOptions extends VerifyRegistryOptions {
  trustedKeys?: TrustedRegistryKeys;
  /** Refuse the catalog unless trusted keys signed it. Implied by `trustedKeys`. */
  requireSignature?: boolean;
  /**
   * Minimum distinct trusted keys (by both `keyId` and raw public key bytes) required to verify.
   * Defaults to `2` when 2+ trusted keys are configured (2-of-N TUF threshold), or `1` when a single key is provided.
   */
  threshold?: number;
}

export const R2_BUNDLES_ORIGIN = 'https://bundles.openscienceinfra.com';
export const GITHUB_PAGES_ORIGIN = 'https://jameshyojaelee.github.io';

export const GITHUB_REPO_BY_APP_ID: Readonly<Record<string, string>> = {
  pstash: 'pStash',
  flowcyto: 'FlowCyto',
  pixelogy: 'Pixelogy',
  cytocount: 'CytoCount',
  bondsmith: 'BondSmith',
  sigcurve: 'SigCurve',
  figsmith: 'FigSmith',
  'lab-skills': 'lab-skills',
  'rdkit-sidecar': 'BondSmith',
};

export const APP_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  sigcurve: 'SigCurve',
  pstash: 'pStash',
  flowcyto: 'FlowCyto',
  pixelogy: 'Pixelogy',
  bondsmith: 'BondSmith',
  figsmith: 'FigSmith',
  cytocount: 'CytoCount',
  'rdkit-sidecar': 'BondSmith RDKit Sidecar',
  'lab-skills': 'Lab Skills',
};

/** UI display accent colors aligned with `generated/studios.json` (kept outside signed `RegistryAppEntry`). */
export const APP_ACCENT_HEX: Readonly<Record<string, string>> = {
  sigcurve: '#60a5fa',
  pstash: '#a78bfa',
  flowcyto: '#38bdf8',
  pixelogy: '#fbbf24',
  bondsmith: '#fb7185',
  figsmith: '#de7454',
  cytocount: '#34d399',
  'rdkit-sidecar': '#fb7185',
  'lab-skills': '#60a5fa',
};

export const APP_DEFAULT_PERMISSIONS: Readonly<Record<string, RegistryAppPermissions>> = {
  sigcurve: {
    vaultRead: ['Stats/**', 'Cytometry/**', 'Imaging/**', 'Chemistry/**', 'Raw/**'],
    vaultWrite: ['Stats/**', 'Figures/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
  pstash: {
    vaultRead: ['Plasmids/**', 'Raw/**'],
    vaultWrite: ['Plasmids/**', 'Figures/**', 'Handoff/**'],
    networkAllowlist: ['www.addgene.org', 'eutils.ncbi.nlm.nih.gov'],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
  flowcyto: {
    vaultRead: ['Cytometry/**', 'Raw/**'],
    vaultWrite: ['Cytometry/**', 'Figures/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
  pixelogy: {
    vaultRead: ['Imaging/**', 'Raw/**'],
    vaultWrite: ['Imaging/**', 'Figures/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
  bondsmith: {
    vaultRead: ['Chemistry/**', 'Raw/**'],
    vaultWrite: ['Chemistry/**', 'Figures/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
  figsmith: {
    vaultRead: ['Figures/**', 'Cytometry/**', 'Imaging/**', 'Stats/**', 'Plasmids/**', 'Chemistry/**', 'Handoff/**'],
    vaultWrite: ['Figures/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
  cytocount: {
    vaultRead: ['CellCounts/**', 'Raw/**'],
    vaultWrite: ['CellCounts/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'strict_offline',
  },
  'rdkit-sidecar': {
    vaultRead: ['Chemistry/**', 'Raw/**'],
    vaultWrite: ['Chemistry/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: true,
    privacyFloor: 'strict_offline',
  },
  'lab-skills': {
    vaultRead: ['Stats/**', 'Raw/**'],
    vaultWrite: ['Stats/**', 'Figures/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
};

/** Stands in for a signature until a release key signs `registry.json`. It must never verify. */
export const SIG_PLACEHOLDER_128 =
  '4f8a9c2e1b7d03f6a5c8e21490bd3f712a6c4e809f1b2d53a7c9e0145f8a2b3c' +
  '9d1e4f7a2c5b8013e6f9a2d4c7b0e3f5a8c1d4e7f0a3b6c9d2e5f8a1b4c7d0e3';

/**
 * Bundled fallback catalog imported 1:1 from `apps/hub/public/registry.json` with zero
 * non-schema display keys injected, preserving exact canonical Ed25519 target bytes.
 */
export const DEFAULT_R2_REGISTRY: RegistryV2 = publicRegistryJson as unknown as RegistryV2;

/** Classify an app entry into its architectural execution lane. */
export function getAppRuntimeLane(app: Pick<RegistryAppEntry, 'runtime' | 'tier'>): RuntimeLane {
  if (app.runtime === 'web-wasm') return 'tier-0';
  if (app.runtime === 'native-sidecar') return 'tier-1';
  return 'tier-2';
}

export function getAppDisplayName(app: Pick<RegistryAppEntry, 'id' | 'displayName'>): string {
  return app.displayName ?? APP_DISPLAY_NAMES[app.id] ?? app.id;
}

export function getAppAccentHex(app: Pick<RegistryAppEntry, 'id' | 'accentHex'>): string {
  return app.accentHex ?? APP_ACCENT_HEX[app.id] ?? '#60a5fa';
}

export function getAppPermissions(app: RegistryAppEntry): RegistryAppPermissions {
  if (app.permissions) return app.permissions;
  return (
    APP_DEFAULT_PERMISSIONS[app.id] ?? {
      vaultRead: ['Raw/**'],
      vaultWrite: ['Handoff/**'],
      networkAllowlist: [],
      subprocess: app.runtime === 'native-sidecar',
      privacyFloor: 'summary_only',
    }
  );
}

/**
 * Build an "Open in Desktop" deep link (`openscienceinfra://open?...`) that hands off
 * a studio slug and optional file/handoff/run context from Web PWA to OSI Desktop.
 */
export function buildDesktopDeepLink(slug: string, options: DesktopDeepLinkOptions = {}): string {
  const cleanSlug = slug.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(cleanSlug)) {
    throw new Error(`Invalid studio slug for desktop deep link: ${slug}`);
  }
  const params = new URLSearchParams();
  params.set('studio', cleanSlug);
  if (options.filePath) params.set('filePath', options.filePath);
  if (options.handoffId) params.set('handoffId', options.handoffId);
  if (options.runId) params.set('runId', options.runId);
  return `openscienceinfra://open?${params.toString()}`;
}

const ALLOWED_WEB_BUNDLE_ORIGINS: ReadonlySet<string> = new Set([
  R2_BUNDLES_ORIGIN,
  GITHUB_PAGES_ORIGIN,
]);

function assertAllowedWebBundleUrl(candidateUrl: string, extraAllowedOrigin?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    throw new Error(`Invalid studio bundle URL in registry.v2: ${candidateUrl}`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`Studio bundle URL must use credential-free HTTPS: ${candidateUrl}`);
  }
  const allowed =
    ALLOWED_WEB_BUNDLE_ORIGINS.has(parsed.origin) ||
    (Boolean(extraAllowedOrigin) && parsed.origin === extraAllowedOrigin);
  if (!allowed) {
    throw new Error(`Untrusted studio bundle origin in registry.v2: ${parsed.origin}`);
  }
  return parsed.href;
}

function deriveGithubFallbackUrl(app: RegistryAppEntry): string {
  const explicit = app.platforms['web-github-pages']?.url;
  if (explicit) return assertAllowedWebBundleUrl(explicit);
  const repoFromProvenance = app.provenance?.repo?.split('/').filter(Boolean).pop()?.replace(/\.git$/i, '');
  const rawRepo = repoFromProvenance || GITHUB_REPO_BY_APP_ID[app.id] || app.id;
  const safeRepo = /^[A-Za-z0-9._-]{1,100}$/.test(rawRepo) && rawRepo !== '.' && rawRepo !== '..' ? rawRepo : app.id;
  return `${GITHUB_PAGES_ORIGIN}/${safeRepo}/`;
}

/**
 * Resolve a Tier-0 studio's lazy bundle URL from `registry.v2`:
 * - Primary: Cloudflare R2 CDN (`https://bundles.openscienceinfra.com/<id>/<version>/index.html`)
 * - Fallback: GitHub Pages (`https://jameshyojaelee.github.io/<repo>/`) when R2 is unreachable or unconfigured
 * - Always includes an "Open in Desktop" `openscienceinfra://open?...` deep link.
 */
export function resolveStudioBundleUrl(
  appOrSlug: string | RegistryAppEntry,
  options: ResolveStudioBundleOptions = {},
): BundleResolution {
  const registry = options.registry ?? DEFAULT_R2_REGISTRY;
  const entry =
    typeof appOrSlug === 'string'
      ? registry.apps.find((a) => a.id === appOrSlug.toLowerCase())
      : appOrSlug;

  if (!entry) {
    throw new Error(`Unknown studio in registry.v2: ${String(appOrSlug)}`);
  }

  const r2Origin = (options.r2Origin ?? R2_BUNDLES_ORIGIN).replace(/\/+$/, '');
  const extraOrigin = options.r2Origin ? new URL(r2Origin).origin : undefined;
  const rawR2Url =
    entry.platforms['web-r2']?.url ??
    `${r2Origin}/${entry.id}/${encodeURIComponent(entry.version)}/index.html`;
  const r2Url = assertAllowedWebBundleUrl(rawR2Url, extraOrigin);
  const githubFallbackUrl = deriveGithubFallbackUrl(entry);
  const r2Configured = options.r2Configured !== false && Boolean(r2Url);
  const r2Reachable = options.r2Reachable !== false;
  const useR2 = r2Configured && r2Reachable;

  return {
    appId: entry.id,
    version: entry.version,
    source: useR2 ? 'r2' : 'github-pages',
    url: useR2 ? r2Url : githubFallbackUrl,
    r2Url,
    githubFallbackUrl,
    desktopDeepLink: buildDesktopDeepLink(entry.id, {
      filePath: options.filePath,
      handoffId: options.handoffId,
      runId: options.runId,
    }),
    externalReference: Boolean(entry.externalReference || entry.tags.includes('external-reference')),
  };
}

const R2_PROBE_TIMEOUT_MS = 4000;

/**
 * Probe the R2 bundle URL via HEAD and fall back to GitHub Pages if the R2 origin is
 * unreachable, slow, refuses the cross-origin request, or responds with a non-OK status.
 */
export async function probeAndResolveStudioBundleUrl(
  appOrSlug: string | RegistryAppEntry,
  options: ResolveStudioBundleOptions & { fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<BundleResolution> {
  const primary = resolveStudioBundleUrl(appOrSlug, { ...options, r2Reachable: true });
  if (primary.source === 'github-pages') return primary;

  const fetchImpl = options.fetchFn ?? (typeof fetch === 'function' ? fetch : null);
  if (!fetchImpl) return primary;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? R2_PROBE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(primary.r2Url, { method: 'HEAD', signal: controller.signal });
    if (res.ok) return primary;
  } catch {
    // Fall through to GitHub Pages fallback
  } finally {
    clearTimeout(timer);
  }

  return resolveStudioBundleUrl(appOrSlug, { ...options, r2Reachable: false });
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SIG_HEX_128_RE = /^[0-9a-f]{128}$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseSemverTuple(raw: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(raw.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a: string, b: string): number | null {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  if (!ta || !tb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (ta[i]! !== tb[i]!) return ta[i]! < tb[i]! ? -1 : 1;
  }
  return 0;
}

function buildAllowedOriginSet(allowedOrigins?: readonly string[]): ReadonlySet<string> {
  if (!allowedOrigins) return ALLOWED_WEB_BUNDLE_ORIGINS;
  const out = new Set<string>();
  for (const raw of allowedOrigins) {
    try {
      const u = new URL(raw);
      if (u.protocol === 'https:' && !u.username && !u.password && u.hostname.length > 0) {
        out.add(u.origin);
      }
    } catch {
      // Ignore invalid origin entries
    }
  }
  return out;
}

function isValidHttpsArtifactUrl(raw: unknown, allowedOrigins: ReadonlySet<string>): raw is string {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    return (
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      u.hostname.length > 0 &&
      allowedOrigins.has(u.origin)
    );
  } catch {
    return false;
  }
}

/** The fields the Store reads from every entry, so that a malformed catalog cannot break it. */
function isUsableEntry(value: unknown, allowedOrigins: ReadonlySet<string>): value is RegistryAppEntry {
  if (!isRecord(value) || !isRecord(value.platforms) || !Array.isArray(value.tags)) return false;
  const platformEntries = Object.values(value.platforms);
  if (platformEntries.length === 0) return false;
  return (
    typeof value.id === 'string' &&
    /^[a-z0-9][a-z0-9-]{0,63}$/.test(value.id) &&
    ['version', 'runtime', 'tier', 'discipline', 'description', 'manifestSha256'].every(
      (key) => typeof value[key] === 'string' && (value[key] as string).trim().length > 0,
    ) &&
    SHA256_HEX_RE.test(value.manifestSha256 as string) &&
    (value.toolManifestSha256 === undefined ||
      (typeof value.toolManifestSha256 === 'string' && SHA256_HEX_RE.test(value.toolManifestSha256))) &&
    platformEntries.every(
      (p) =>
        isRecord(p) &&
        isValidHttpsArtifactUrl(p.url, allowedOrigins) &&
        (p.sizeBytes === undefined ||
          (typeof p.sizeBytes === 'number' && Number.isSafeInteger(p.sizeBytes) && p.sizeBytes >= 0)) &&
        typeof p.sha256 === 'string' &&
        SHA256_HEX_RE.test(p.sha256) &&
        (p.entrySha256 === undefined || (typeof p.entrySha256 === 'string' && SHA256_HEX_RE.test(p.entrySha256))),
    )
  );
}

/**
 * Registry checks that need no key:
 * - `schemaVersion === 'registry.v2'`, well-formed entries, allowlisted HTTPS origins, unique `app.id`, and signature fields of the right shape
 * - Rejects expired catalogs (`expiresIso <= now`) with `'REGISTRY_EXPIRED'`
 * - Rejects monotonic rollback (`targetsVersion < storedTargetsVersion`) with `'ROLLBACK_REJECTED'`
 * - Rejects revoked apps (`revoked: true`) with `'APP_REVOKED'`
 * - Optionally enforces `minHostVersion <= hostVersion` when `options.hostVersion` is supplied
 *
 * This does not verify any signature, so `signatureStatus` is never `'verified'` here. Use
 * {@link verifySignedRegistry} for that.
 */
export function verifyRegistryCatalog(
  catalog: unknown,
  options: VerifyRegistryOptions = {},
): RegistryVerificationResult {
  const malformed = (message: string, code: RegistryErrorCode = 'INVALID_SCHEMA'): RegistryVerificationResult => ({
    ok: false,
    code,
    message,
    signatureStatus: 'invalid',
  });

  if (!isRecord(catalog)) return malformed('Registry payload must be a JSON object.');
  if (catalog.schemaVersion !== 'registry.v2') {
    return malformed(
      `Unsupported registry schemaVersion: ${String(catalog.schemaVersion)} (expected "registry.v2").`,
    );
  }
  if (!isRecord(catalog.signing)) return malformed('Missing registry signing metadata.');

  const { targetsVersion, expiresIso, signatures } = catalog.signing;
  if (typeof targetsVersion !== 'number' || !Number.isSafeInteger(targetsVersion) || targetsVersion < 1) {
    return malformed('signing.targetsVersion must be a positive integer.');
  }
  if (
    !Array.isArray(signatures) ||
    signatures.length === 0 ||
    !signatures.every(
      (s: unknown) =>
        isRecord(s) &&
        typeof s.keyId === 'string' &&
        s.keyId.length > 0 &&
        typeof s.sigHex === 'string' &&
        SIG_HEX_128_RE.test(s.sigHex),
    )
  ) {
    return malformed('Registry catalog has no well-formed Ed25519 signature entries.', 'MISSING_SIGNATURES');
  }
  if (!Array.isArray(catalog.apps)) return malformed('Registry apps must be an array.');
  const allowedOrigins = buildAllowedOriginSet(options.allowedOrigins);
  const badIndex = catalog.apps.findIndex((app) => !isUsableEntry(app, allowedOrigins));
  if (badIndex >= 0) return malformed(`Registry app #${badIndex + 1} is malformed or uses an untrusted bundle origin.`);
  const apps = catalog.apps as RegistryAppEntry[];
  const seenIds = new Set<string>();
  for (const app of apps) {
    if (seenIds.has(app.id)) {
      return malformed(`Duplicate app id "${app.id}" in registry catalog.`);
    }
    seenIds.add(app.id);
  }

  const refused = (
    code: RegistryErrorCode,
    message: string,
    revokedAppIds?: string[],
  ): RegistryVerificationResult => ({
    ok: false,
    code,
    message,
    targetsVersion,
    signatureStatus: 'unverified_preview',
    ...(revokedAppIds ? { revokedAppIds } : {}),
  });

  if (options.hostVersion !== undefined) {
    if (parseSemverTuple(options.hostVersion) === null) {
      return refused('HOST_VERSION_UNSUPPORTED', `Invalid hostVersion: ${options.hostVersion}`);
    }
    const appsToCheck = options.targetAppId ? apps.filter((a) => a.id === options.targetAppId) : apps;
    for (const app of appsToCheck) {
      if (typeof app.minHostVersion === 'string' && app.minHostVersion.trim()) {
        const cmp = compareSemver(options.hostVersion, app.minHostVersion);
        if (cmp === null || cmp < 0) {
          return refused(
            'HOST_VERSION_UNSUPPORTED',
            `App "${app.id}" requires host >= ${app.minHostVersion} (current: ${options.hostVersion}).`,
          );
        }
      }
    }
  }

  const expiresMs = typeof expiresIso === 'string' ? Date.parse(expiresIso) : Number.NaN;
  const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
  if (Number.isNaN(expiresMs) || Number.isNaN(nowMs) || expiresMs <= nowMs) {
    return refused('REGISTRY_EXPIRED', `Registry catalog expired at ${String(expiresIso || 'unknown time')}.`);
  }

  if (options.storedTargetsVersion !== undefined) {
    if (
      typeof options.storedTargetsVersion !== 'number' ||
      !Number.isSafeInteger(options.storedTargetsVersion) ||
      options.storedTargetsVersion < 0
    ) {
      return refused('ROLLBACK_REJECTED', 'Invalid storedTargetsVersion.');
    }
    if (targetsVersion < options.storedTargetsVersion) {
      return refused(
        'ROLLBACK_REJECTED',
        `Monotonic rollback rejected: candidate targetsVersion ${targetsVersion} < stored ${options.storedTargetsVersion}.`,
      );
    }
  }

  if (options.targetAppId) {
    const target = apps.find((a) => a.id === options.targetAppId);
    if (target?.revoked === true) {
      return refused('APP_REVOKED', `App "${target.id}" is marked as revoked in the registry.`, [target.id]);
    }
  } else if (!options.allowRevokedInCatalog) {
    const revokedIds = apps.filter((a) => a.revoked === true).map((a) => a.id);
    if (revokedIds.length > 0) {
      return refused('APP_REVOKED', `Revoked app(s) rejected: ${revokedIds.join(', ')}.`, revokedIds);
    }
  }

  return { ok: true, targetsVersion, signatureStatus: 'unverified_preview' };
}

/** Bytes in a buffer of this realm, which WebCrypto requires. */
function ownBytes(values: ArrayLike<number>): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(values.length));
  out.set(values);
  return out;
}

const hexToBytes = (hex: string): Uint8Array<ArrayBuffer> =>
  ownBytes((hex.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)));

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

function publicKeyBytes(key: string | readonly number[] | Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (typeof key === 'string') return SHA256_HEX_RE.test(key) ? hexToBytes(key) : null;
  const isKey = key.length === 32 && Array.from(key).every((b) => Number.isInteger(b) && b >= 0 && b <= 255);
  return isKey ? ownBytes(key) : null;
}

/**
 * Why trusted keys do not meet the required signing threshold for this catalog, or `null` when
 * at least `threshold` distinct trusted keys (by both `keyId` and raw public key bytes) verify.
 */
async function findSignatureProblem(
  registry: RegistryV2,
  trustedKeys: TrustedRegistryKeys,
  requestedThreshold?: number,
): Promise<string | null> {
  const trustedEntries = Object.entries(trustedKeys);
  if (trustedEntries.length === 0) return 'No trusted registry key is configured.';
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return 'This browser cannot verify Ed25519 signatures here.';

  const distinctValidKeyBytes = new Set<string>();
  for (const [, rawKey] of trustedEntries) {
    const parsed = publicKeyBytes(rawKey);
    if (parsed) distinctValidKeyBytes.add(bytesToHex(parsed));
  }
  const threshold =
    requestedThreshold !== undefined ? requestedThreshold : distinctValidKeyBytes.size >= 2 ? 2 : 1;
  if (!Number.isSafeInteger(threshold) || threshold < 1) {
    return `Invalid signature threshold: ${String(requestedThreshold)}.`;
  }

  // The same bytes the desktop host checks: `Registry::targets_bytes` in osi-core.
  const { targetsVersion, expiresIso, signatures } = registry.signing;
  const signedBytes = ownBytes(
    new TextEncoder().encode(canonicalJson({ targetsVersion, expiresIso, apps: registry.apps })),
  );
  const reasons = new Set<string>();
  const verifiedKeyIds = new Set<string>();
  const verifiedKeyHexes = new Set<string>();

  for (const { keyId, sigHex } of signatures) {
    const hex = sigHex.toLowerCase();
    const key = Object.hasOwn(trustedKeys, keyId) ? publicKeyBytes(trustedKeys[keyId]!) : null;
    if (/^0+$/.test(hex) || hex === SIG_PLACEHOLDER_128) {
      reasons.add(`The "${keyId}" signature is a placeholder.`);
    } else if (!key) {
      reasons.add(`"${keyId}" is not a trusted registry key.`);
    } else {
      const keyHex = bytesToHex(key);
      if (verifiedKeyIds.has(keyId) || verifiedKeyHexes.has(keyHex)) {
        continue;
      }
      try {
        const publicKey = await subtle.importKey('raw', key, { name: 'Ed25519' }, false, ['verify']);
        if (await subtle.verify({ name: 'Ed25519' }, publicKey, hexToBytes(hex), signedBytes)) {
          verifiedKeyIds.add(keyId);
          verifiedKeyHexes.add(keyHex);
          if (verifiedKeyIds.size >= threshold) return null;
        } else {
          reasons.add(`The "${keyId}" signature does not match this catalog.`);
        }
      } catch {
        reasons.add(`The "${keyId}" signature could not be checked in this browser.`);
      }
    }
  }
  if (verifiedKeyIds.size > 0 && verifiedKeyIds.size < threshold) {
    reasons.add(
      `Signature threshold not met: ${verifiedKeyIds.size} valid signature(s) < required ${threshold}.`,
    );
  }
  return [...reasons].join(' ') || `Signature threshold not met (${verifiedKeyIds.size}/${threshold}).`;
}

/**
 * {@link verifyRegistryCatalog}, plus a real Ed25519 check over the RFC 8785 canonical form of
 * `{ targetsVersion, expiresIso, apps }` when `trustedKeys` or `requireSignature` is set.
 * Enforces TUF-style threshold signing (defaulting to 2-of-N when >=2 trusted keys are supplied,
 * counting distinct `keyId` and distinct public key bytes). Anything that cannot be checked is
 * refused with `'INVALID_SIGNATURE'`.
 *
 * With neither option the signature is not checked, and the result says `'unverified_preview'`.
 */
export async function verifySignedRegistry(
  catalog: unknown,
  options: VerifySignedRegistryOptions = {},
): Promise<RegistryVerificationResult> {
  const { trustedKeys, requireSignature, threshold, ...catalogOptions } = options;
  const checked = verifyRegistryCatalog(catalog, catalogOptions);
  if (checked.signatureStatus === 'invalid' || (!trustedKeys && !requireSignature)) return checked;

  const problem = await findSignatureProblem(catalog as RegistryV2, trustedKeys ?? {}, threshold);
  if (problem !== null) {
    return {
      ok: false,
      code: 'INVALID_SIGNATURE',
      message: problem,
      targetsVersion: checked.targetsVersion,
      signatureStatus: 'invalid',
    };
  }
  return { ...checked, signatureStatus: 'verified' };
}

/**
 * Pure-JS FIPS 180-4 SHA-256 fallback used only when WebCrypto `crypto.subtle`
 * is unavailable (e.g., insecure HTTP dev context or stripped test globals).
 */
function sha256FallbackHex(bytes: Uint8Array): string {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, '0'))
    .join('');
}

function toBytes(input: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (typeof input === 'string') {
    return new TextEncoder().encode(input);
  }
  if (input instanceof Uint8Array) {
    return input;
  }
  return new Uint8Array(input);
}

/**
 * Compute lowercase 64-character SHA-256 hex digest via WebCrypto (`crypto.subtle.digest`)
 * with deterministic pure-JS FIPS 180-4 fallback.
 */
export async function computeSha256Hex(data: Uint8Array | ArrayBuffer | string): Promise<string> {
  const bytes = toBytes(data);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await subtle.digest('SHA-256', copy.buffer);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } catch {
      // Fallback if SubtleCrypto rejects in non-secure test harness
    }
  }
  return sha256FallbackHex(bytes);
}

/**
 * Verify downloaded bundle bytes against the registry's pinned SHA-256 digest.
 * Rejects any mismatch with error code `'HASH_MISMATCH'`.
 */
export async function verifyBundleSha256(
  data: Uint8Array | ArrayBuffer | string,
  expectedSha256: string,
): Promise<InstallVerificationResult> {
  const expected = expectedSha256.trim().toLowerCase();
  const computed = await computeSha256Hex(data);
  if (!SHA256_HEX_RE.test(expected) || computed !== expected) {
    return {
      ok: false,
      code: 'HASH_MISMATCH',
      computedSha256: computed,
      expectedSha256: expected,
      message: `Bundle SHA-256 mismatch: expected ${expected.slice(0, 12)}…, computed ${computed.slice(0, 12)}….`,
    };
  }
  return {
    ok: true,
    computedSha256: computed,
    expectedSha256: expected,
  };
}

/**
 * Verify a downloaded platform entry resource (`index.html` or single-file archive).
 * Uses `artifact.entrySha256` when provided; refuses validating an HTML entry URL against
 * a multi-file directory hash (`artifact.sha256`) so directory-vs-file mismatches fail closed.
 */
export async function verifyPlatformEntrySha256(
  data: Uint8Array | ArrayBuffer | string,
  artifact: Pick<RegistryPlatformArtifact, 'url' | 'sha256' | 'entrySha256'>,
): Promise<InstallVerificationResult> {
  if (artifact.entrySha256) {
    return verifyBundleSha256(data, artifact.entrySha256);
  }
  const cleanUrl = artifact.url.split(/[?#]/)[0]!.toLowerCase();
  if (cleanUrl.endsWith('.html') || cleanUrl.endsWith('/')) {
    return {
      ok: false,
      code: 'HASH_MISMATCH',
      expectedSha256: artifact.sha256.trim().toLowerCase(),
      computedSha256: await computeSha256Hex(data),
      message:
        'Platform entrySha256 is required to verify an HTML entry resource; platform.sha256 is a multi-file bundle directory digest.',
    };
  }
  return verifyBundleSha256(data, artifact.sha256);
}

const PRIVACY_FLOOR_RANK: Readonly<Record<OsiPrivacyFloor, number>> = {
  open_local_default: 0,
  summary_only: 1,
  strict_offline: 2,
};

function normalizeFloor(floor?: OsiPrivacyFloor): OsiPrivacyFloor {
  return floor ?? 'summary_only';
}

function addedItems(previous: readonly string[], next: readonly string[]): string[] {
  const prevSet = new Set(previous);
  return Array.from(new Set(next.filter((item) => !prevSet.has(item))));
}

/**
 * Compute permission escalations between an installed app version and a candidate upgrade.
 * Any added `vaultRead`, `vaultWrite`, `networkAllowlist`, `subprocess` escalation, or
 * `privacyFloor` relaxation requires explicit user re-consent before upgrading.
 */
export function diffAppPermissions(
  installed: Partial<OsiStorePermissions> | null | undefined,
  candidate: Partial<OsiStorePermissions>,
): PermissionDiffResult {
  const prevRead = installed?.vaultRead ?? [];
  const prevWrite = installed?.vaultWrite ?? [];
  const prevNet = installed?.networkAllowlist ?? [];
  const prevSubprocess = Boolean(installed?.subprocess);
  const fromPrivacyFloor = normalizeFloor(installed?.privacyFloor);

  const nextRead = candidate.vaultRead ?? [];
  const nextWrite = candidate.vaultWrite ?? [];
  const nextNet = candidate.networkAllowlist ?? [];
  const nextSubprocess = Boolean(candidate.subprocess);
  const toPrivacyFloor = normalizeFloor(candidate.privacyFloor);

  const addedVaultRead = addedItems(prevRead, nextRead);
  const addedVaultWrite = addedItems(prevWrite, nextWrite);
  const addedNetworkAllowlist = addedItems(prevNet, nextNet);
  const subprocessEscalated = !prevSubprocess && nextSubprocess;
  const privacyFloorRelaxed =
    PRIVACY_FLOOR_RANK[toPrivacyFloor] < PRIVACY_FLOOR_RANK[fromPrivacyFloor];

  const reasons: string[] = [];
  if (addedVaultRead.length > 0) {
    reasons.push(`Adds vault read scope: ${addedVaultRead.join(', ')}`);
  }
  if (addedVaultWrite.length > 0) {
    reasons.push(`Adds vault write scope: ${addedVaultWrite.join(', ')}`);
  }
  if (addedNetworkAllowlist.length > 0) {
    reasons.push(`Adds outbound network host(s): ${addedNetworkAllowlist.join(', ')}`);
  }
  if (subprocessEscalated) {
    reasons.push('Requests native subprocess execution');
  }
  if (privacyFloorRelaxed) {
    reasons.push(`Relaxes privacy floor from ${fromPrivacyFloor} to ${toPrivacyFloor}`);
  }

  const escalated = reasons.length > 0;
  return {
    escalated,
    requiresReconsent: escalated,
    addedVaultRead,
    addedVaultWrite,
    addedNetworkAllowlist,
    subprocessEscalated,
    privacyFloorRelaxed,
    fromPrivacyFloor,
    toPrivacyFloor,
    reasons,
  };
}

/**
 * Fetch `/registry.json` and check it with {@link verifySignedRegistry}.
 *
 * A catalog that fails is never returned: `registry` is then the bundled `DEFAULT_R2_REGISTRY`, and
 * `verification` says why the fetched one was refused. When there is nothing to check (offline, or
 * no `/registry.json`), `verification` describes the bundled default itself.
 */
export async function loadVerifiedRegistry(
  url = '/registry.json',
  options: VerifySignedRegistryOptions & { fetchFn?: typeof fetch; strictOffline?: boolean } = {},
): Promise<{ registry: RegistryV2; verification: RegistryVerificationResult; source: 'remote' | 'default' }> {
  const { fetchFn, strictOffline, ...verifyOptions } = options;
  const fetchImpl = strictOffline ? null : (fetchFn ?? (typeof fetch === 'function' ? fetch : null));
  let fetched: unknown;
  if (fetchImpl) {
    try {
      const res = await fetchImpl(url, { cache: 'no-cache' });
      if (res.ok) fetched = await res.json();
    } catch {
      // Offline, unreachable or not JSON: use the bundled default catalog.
    }
  }
  if (fetched !== undefined) {
    const verification = await verifySignedRegistry(fetched, verifyOptions);
    return verification.ok
      ? { registry: fetched as RegistryV2, verification, source: 'remote' }
      : { registry: DEFAULT_R2_REGISTRY, verification, source: 'default' };
  }
  const verification = await verifySignedRegistry(DEFAULT_R2_REGISTRY, verifyOptions);
  return { registry: DEFAULT_R2_REGISTRY, verification, source: 'default' };
}
