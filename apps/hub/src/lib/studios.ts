import rawRegistry from '../generated/studios.json';

/** Allowed `discipline` values (STUDIO_CONTRACT.md §2). */
export type Discipline = 'biology' | 'chemistry' | 'analysis';
export type DisciplineFilter = 'all' | Discipline;

/** One merged studio entry, as written by `scripts/sync-studios.mjs`. */
export interface StudioEntry {
  schemaVersion: 1;
  slug: string;
  name: string;
  version: string;
  discipline: Discipline;
  tagline: string;
  replaces: string;
  accentHex: string;
  /** `./studios/<slug>/icon.svg` once bundled, otherwise `null`. */
  icon: string | null;
  /** `./studios/<slug>/index.html` (or the manifest's `entry`). */
  entry: string;
  pluginName: string;
  urlScheme: string;
  supportedExtensions: string[];
  handoffIn: string[];
  handoffOut: string[];
  minRamMb: number;
  supportsApplePencil: boolean;
  requiresCamera: boolean;
  requiresVideoExport: boolean;
  odrPacks: string[];
  /** True when the studio's `dist-ios/` bundle was copied into `public/studios/<slug>/`, or is on R2. */
  bundled: boolean;
  /** Set by `sync-studios.mjs --r2-decoupled`: `entry` is a remote URL and nothing was copied. */
  deliveryMode?: 'r2-lazy';
}

export interface StudioRegistry {
  generatedAt: string;
  host: {
    name: string;
    bundleId: string;
    version: string;
    minIosVersion: string;
  };
  studios: StudioEntry[];
}

// Cast through `unknown`: the JSON's inferred literal types (e.g. `icon: null`)
// change as soon as real studio bundles land, so the declared interface is the contract.
export const REGISTRY = rawRegistry as unknown as StudioRegistry;
export const STUDIOS: readonly StudioEntry[] = REGISTRY.studios;

export const DISCIPLINE_TABS: ReadonlyArray<{ id: DisciplineFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'biology', label: 'Biology' },
  { id: 'chemistry', label: 'Chemistry' },
  { id: 'analysis', label: 'Analysis' },
];

export const DISCIPLINE_LABEL: Record<Discipline, string> = {
  biology: 'Biology',
  chemistry: 'Chemistry',
  analysis: 'Analysis',
};

export function filterStudios(
  studios: readonly StudioEntry[],
  filter: DisciplineFilter,
): StudioEntry[] {
  return filter === 'all' ? [...studios] : studios.filter((s) => s.discipline === filter);
}

export function countByDiscipline(studios: readonly StudioEntry[]): Record<DisciplineFilter, number> {
  const counts: Record<DisciplineFilter, number> = { all: studios.length, biology: 0, chemistry: 0, analysis: 0 };
  for (const s of studios) {
    if (s.discipline in counts) counts[s.discipline] += 1;
  }
  return counts;
}

export function findStudio(studios: readonly StudioEntry[], slug: string | null | undefined): StudioEntry | null {
  if (!slug) return null;
  const key = slug.toLowerCase();
  return studios.find((s) => s.slug === key) ?? null;
}

/** All extensions the Hub can route, deduplicated, for the native document picker filter. */
export function allSupportedExtensions(studios: readonly StudioEntry[]): string[] {
  const set = new Set<string>();
  for (const s of studios) {
    for (const ext of s.supportedExtensions) {
      const clean = ext.toLowerCase().replace(/^\./, '');
      if (clean) set.add(clean);
    }
  }
  return [...set];
}

/** `#rrggbb` (or `#rgb`) to `rgba(...)`; falls back to the brand blue on bad input. */
export function hexToRgba(hex: string, alpha: number): string {
  let h = hex.trim().replace(/^#/, '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (!/^[0-9a-f]{6}$/i.test(h)) h = '60a5fa';
  const n = Number.parseInt(h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}
