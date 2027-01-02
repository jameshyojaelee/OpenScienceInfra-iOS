import type { StudioEntry } from './studios';
import { findStudio } from './studios';

/**
 * Query parameter names read by the host's `OSI_HOST_INIT_SCRIPT`
 * (`src-tauri/src/lib.rs`) into `window.__OSI_HOST__.pendingOpenFile` /
 * `pendingHandoffId`. Keep these in lock-step with the host.
 */
export const LAUNCH_PARAM_HANDOFF = 'handoff';
export const LAUNCH_PARAM_FILE = 'file';
export const LAUNCH_PARAM_RUN = 'run';

/** Keep local filenames literal. Strip query strings and fragments only from URLs. */
export function baseName(pathOrName: string): string {
  const isUrl = /^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|file:\/)/i.test(pathOrName);
  const path = isUrl ? pathOrName.split(/[?#]/, 1)[0] ?? '' : pathOrName;
  const trimmed = path.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

/**
 * Extension candidates for a file name, longest compound suffix first:
 * `Cells.OME.TIF` -> `["ome.tif", "tif"]`, `plasmid.dna` -> `["dna"]`.
 */
export function extensionCandidates(pathOrName: string): string[] {
  const name = baseName(pathOrName).toLowerCase();
  const parts = name.split('.');
  if (parts.length < 2) return [];
  const candidates: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    const candidate = parts.slice(i).join('.');
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

/** The display extension (`ome.tif`, `dna`, ...) or `''`. */
export function displayExtension(pathOrName: string, studios?: readonly StudioEntry[]): string {
  const candidates = extensionCandidates(pathOrName);
  if (studios) {
    const index = buildExtensionIndex(studios);
    const hit = candidates.find((c) => index.has(c));
    if (hit) return hit;
  }
  return candidates[candidates.length - 1] ?? '';
}

const CANONICAL_SHARED_EXTENSION_OWNER: Readonly<Record<string, string>> = {
  csv: 'sigcurve',
  tsv: 'sigcurve',
  xlsx: 'sigcurve',
  xls: 'sigcurve',
  png: 'pixelogy',
  jpg: 'pixelogy',
  jpeg: 'pixelogy',
  heic: 'pixelogy',
  heif: 'pixelogy',
  tif: 'pixelogy',
  tiff: 'pixelogy',
  svg: 'figsmith',
};

/**
 * `extension -> slug`. Canonical owners win for shared generic formats (`csv`/`tsv` -> `sigcurve`,
 * `tif`/`png` -> `pixelogy`, `svg` -> `figsmith`) when present; all other extensions use
 * first-in-registry order, mirroring `extToStudio` in `scripts/sync-studios.mjs`.
 */
export function buildExtensionIndex(studios: readonly StudioEntry[]): Map<string, string> {
  const index = new Map<string, string>();
  const available = new Set(studios.map((s) => s.slug));
  for (const [ext, owner] of Object.entries(CANONICAL_SHARED_EXTENSION_OWNER)) {
    if (available.has(owner)) {
      const studio = studios.find((s) => s.slug === owner);
      if (studio?.supportedExtensions.some((e) => e.toLowerCase().replace(/^\./, '') === ext)) {
        index.set(ext, owner);
      }
    }
  }
  for (const studio of studios) {
    for (const ext of studio.supportedExtensions) {
      const clean = String(ext).toLowerCase().replace(/^\./, '');
      if (clean && !index.has(clean)) index.set(clean, studio.slug);
    }
  }
  return index;
}

/** Route a file (path, URL, or bare name) to the studio that owns its extension. */
export function routeFileToStudio(
  pathOrName: string,
  studios: readonly StudioEntry[],
): StudioEntry | null {
  const index = buildExtensionIndex(studios);
  for (const candidate of extensionCandidates(pathOrName)) {
    const slug = index.get(candidate);
    if (slug) return findStudio(studios, slug);
  }
  return null;
}

export interface LaunchOptions {
  filePath?: string | null;
  handoffId?: string | null;
  runId?: string | null;
}

export interface OsiBatchRefFile {
  path: string;
  name: string;
  extension: string;
  sizeBytes: number;
  sha256?: string;
}

export interface OsiBatchRefsManifest {
  schema: 'osi.refs/1';
  runId: string;
  studioSlug: string;
  createdAtIso: string;
  files: OsiBatchRefFile[];
}

/** Generate a dot-free run identifier safe for OSI Vault run folders. */
export function createBatchRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `run_${stamp}_${rand}`;
}

export function batchManifestRelativeName(runId: string): string {
  const safe = runId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safe) throw new Error(`Invalid runId: ${runId}`);
  return `Runs/${safe}/osi-refs.json`;
}

export function buildBatchRefsManifest(
  runId: string,
  studioSlug: string,
  files: readonly OsiBatchRefFile[],
): OsiBatchRefsManifest {
  return {
    schema: 'osi.refs/1',
    runId,
    studioSlug,
    createdAtIso: new Date().toISOString(),
    files: files.map((f) => ({
      path: f.path,
      name: f.name,
      extension: f.extension,
      sizeBytes: f.sizeBytes,
      ...(f.sha256 ? { sha256: f.sha256 } : {}),
    })),
  };
}

/** True when a URL targets a remote HTTP(S) host rather than the local app origin or `osiapp://`. */
export function isRemoteUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

/**
 * Launch URL for a studio, e.g.
 * `./studios/flowcyto/index.html?handoff=h_1&file=%2FVault%2Fa.fcs` or
 * `./studios/flowcyto/index.html?run=run_20261223_a1b2c3d4`.
 *
 * Privacy invariant: NEVER append local `file`, `handoff`, or `run` query parameters to a
 * remote `http://` or `https://` URL (file names may contain PHI and IndexedDB Vaults are
 * origin-scoped to the Hub anyway).
 */
export function buildStudioLaunchUrl(studio: Pick<StudioEntry, 'slug' | 'entry'>, options: LaunchOptions = {}): string {
  const entry = studio.entry?.trim() || `./studios/${encodeURIComponent(studio.slug)}/index.html`;
  if (isRemoteUrl(entry)) {
    return entry;
  }
  const params = new URLSearchParams();
  if (options.handoffId) params.set(LAUNCH_PARAM_HANDOFF, options.handoffId);
  if (options.filePath) params.set(LAUNCH_PARAM_FILE, options.filePath);
  if (options.runId) params.set(LAUNCH_PARAM_RUN, options.runId);
  const query = params.toString();
  if (!query) return entry;
  return `${entry}${entry.includes('?') ? '&' : '?'}${query}`;
}

export type LaunchResult =
  | { status: 'launched'; studio: StudioEntry; url: string }
  | { status: 'pending'; studio: StudioEntry; url: string }
  | { status: 'unknown'; slug: string };

export type Navigate = (url: string) => void;

/**
 * On Cloudflare Pages (Web/PWA mode, without native Tauri), `/index.html` triggers a 308
 * redirect to `/`, which causes iOS Safari Standalone PWAs to fail under a Service Worker.
 */
export function normalizeNavigationUrlForRuntime(url: string, isNativeTauri: boolean): string {
  // R2 serves exact object names. It has no `index.html` for a bare directory URL.
  if (isNativeTauri || /^https?:\/\//i.test(url)) return url;
  return url.replace(/\/index\.html(?=[?#]|$)/i, '/');
}

export const defaultNavigate: Navigate = (url) => {
  const isNativeTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  window.location.assign(normalizeNavigationUrlForRuntime(url, isNativeTauri));
};

/**
 * Navigate the WebView into a studio, forwarding a pending file or handoff.
 * Studios whose module is not bundled yet are never navigated to (the URL would 404
 * or fall back to the Hub); the caller surfaces a notice instead.
 */
export function openStudio(
  slug: string,
  studios: readonly StudioEntry[],
  options: LaunchOptions = {},
  navigate: Navigate = defaultNavigate,
): LaunchResult {
  const studio = findStudio(studios, slug);
  if (!studio) return { status: 'unknown', slug };
  const url = buildStudioLaunchUrl(studio, options);
  if (!studio.bundled) return { status: 'pending', studio, url };
  navigate(url);
  return { status: 'launched', studio, url };
}
