import { baseName, createBatchRunId, extensionCandidates } from './routing';

/**
 * Hub Runs: drop inspection, blinded contact-sheet QC, `design.v1` / `review.v1`, and template re-apply.
 *
 * Everything here is pure (no IPC). The host owns the Vault and the Attempt Ledger; the Hub holds a view
 * of them. Functions that change a run return a new run.
 */

/** Default categorical palette. Controls always use `CONTROL_GRAY`. */
export const OKABE_ITO = ['#E69F00', '#56B4E9', '#009E73', '#F0E442', '#0072B2', '#D55E00', '#CC79A7', '#000000'] as const;
export const CONTROL_GRAY = '#9E9E9E';

/** `strict_offline` until classified (OSI v2 privacy floor). */
export const CLINICAL_EXTENSIONS: readonly string[] = ['svs', 'scn', 'ndpi', 'mrxs', 'dcm', 'qptiff'];

export type PrivacyTier = 'summary_only' | 'strict_offline' | 'open_local_default';
export type StudyState = 'EXPLORATORY' | 'LOCKED' | 'UNBLINDED';

// ---- Small deterministic helpers ------------------------------------------------------------------

const SHA_K = /* first 32 bits of the fractional parts of the cube roots of the first 64 primes */ (() => {
  const k: number[] = [];
  for (let n = 2; k.length < 64; n += 1) {
    let prime = true;
    for (let d = 2; d * d <= n; d += 1) if (n % d === 0) prime = false;
    if (prime) k.push(Math.floor((Math.cbrt(n) % 1) * 2 ** 32) | 0);
  }
  return k;
})();

/** Synchronous SHA-256 (hex). `crypto.subtle` is async and missing on plain-http origins. */
export function sha256Hex(input: string | Uint8Array): string {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const padded = new Uint8Array((((data.length + 8) >> 6) + 1) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(data.length / 2 ** 29));
  view.setUint32(padded.length - 4, (data.length << 3) >>> 0);
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Int32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getInt32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const a = w[i - 15]!;
      const b = w[i - 2]!;
      const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
      const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }
    const s = [...h];
    for (let i = 0; i < 64; i += 1) {
      const e = s[4]!;
      const a = s[0]!;
      const t1 =
        (s[7]! + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & s[5]!) ^ (~e & s[6]!)) + SHA_K[i]! + w[i]!) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & s[1]!) ^ (a & s[2]!) ^ (s[1]! & s[2]!))) | 0;
      s.pop();
      s.unshift((t1 + t2) | 0);
      s[4] = (s[4]! + t1) | 0;
    }
    for (let i = 0; i < 8; i += 1) h[i] = (h[i]! + s[i]!) | 0;
  }
  return h.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
}

/** RFC 8785 style JSON: sorted keys, no whitespace, `undefined` dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** RFC 9562 UUIDv7: 48-bit millisecond timestamp, then random bits. */
export function uuidV7(nowMs: number = Date.now()): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let t = Math.floor(nowMs);
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = t % 256;
    t = Math.floor(t / 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** mulberry32: a small repeatable random stream in [0, 1). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seeded Fisher-Yates. Same input and seed give the same order. */
export function seededShuffle<T>(values: readonly T[], seed: number): T[] {
  const next = seededRandom(seed);
  const out = [...values];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// ---- Drop inspection --------------------------------------------------------------------------------

export type PictureKind = 'cytocount' | 'pixelogy';
export type FolderPrefs = Readonly<Record<string, PictureKind>>;

export type DropKind = 'cytometry' | 'clinical_slide' | 'image' | 'microscopy' | 'plasmid' | 'table' | 'chemistry' | 'unknown';

const DROP_KINDS: Record<Exclude<DropKind, 'unknown'>, { label: string; studio: string | null; extensions: readonly string[] }> = {
  clinical_slide: { label: 'Clinical slides', studio: 'pixelogy', extensions: CLINICAL_EXTENSIONS },
  cytometry: { label: 'Flow cytometry', studio: 'flowcyto', extensions: ['fcs', 'lmd'] },
  microscopy: { label: 'Microscopy', studio: 'pixelogy', extensions: ['ome.tif', 'ome.tiff', 'czi', 'nd2', 'lif'] },
  image: { label: 'Pictures', studio: null, extensions: ['tif', 'tiff', 'png', 'jpg', 'jpeg', 'heic', 'heif'] },
  plasmid: { label: 'Plasmids and sequences', studio: 'pstash', extensions: ['gb', 'gbk', 'dna', 'fasta', 'ab1'] },
  table: { label: 'Tables', studio: 'sigcurve', extensions: ['csv', 'tsv', 'xlsx', 'pzfx'] },
  chemistry: { label: 'Chemistry', studio: 'bondsmith', extensions: ['mol', 'sdf', 'jdx', 'dx', 'cdxml'] },
};

export function dropKindLabel(kind: DropKind): string {
  return kind === 'unknown' ? 'Not recognised' : DROP_KINDS[kind].label;
}

export interface DroppedFile {
  name: string;
  /** Absolute path (desktop) or `folder/file` (browser folder drop). Missing for loose browser files. */
  path?: string;
  sizeBytes?: number;
  /** First bytes of the file, for magic-number checks. See `HEADER_BYTES`. */
  header?: Uint8Array;
}

/** Enough for the DICOM marker at offset 128. */
export const HEADER_BYTES = 132;

export interface InspectedFile {
  name: string;
  path: string;
  folderKey: string | null;
  extension: string;
  sizeBytes: number;
  kind: DropKind;
  /** `null` when unknown, or when the picture question is still open. */
  studioSlug: string | null;
  clinicalStrictOffline: boolean;
  needsPictureChoice: boolean;
}

export interface PictureQuestion {
  folderKey: string | null;
  folderLabel: string;
  prompt: string;
  fileCount: number;
}

export const PICTURE_OPTIONS: ReadonlyArray<{ value: PictureKind; label: string }> = [
  { value: 'cytocount', label: 'Cell counts (CytoCount)' },
  { value: 'pixelogy', label: 'Microscopy, gels, or histology (Pixelogy)' },
];

export interface DropInspection {
  files: InspectedFile[];
  groups: Array<{ kind: DropKind; label: string; count: number }>;
  clinicalStrictOffline: boolean;
  privacyTier: PrivacyTier;
  /** The next open picture question. Ask one at a time. */
  question: PictureQuestion | null;
}

/** File type from the first bytes, or `null` when they say nothing we recognise. */
function sniffHeader(header: Uint8Array | undefined): { kind: DropKind; clinical: boolean } | null {
  if (!header || header.length < 4) return null;
  const ascii = (from: number, to: number) => String.fromCharCode(...header.slice(from, to));
  if (ascii(128, 132) === 'DICM') return { kind: 'clinical_slide', clinical: true };
  if (/^FCS\d/.test(ascii(0, 4))) return { kind: 'cytometry', clinical: false };
  if (ascii(0, 5) === 'LOCUS' || ascii(5, 13) === 'SnapGene') return { kind: 'plasmid', clinical: false };
  const tiff = ascii(0, 2) === 'II' ? header[2] : ascii(0, 2) === 'MM' ? header[3] : 0;
  if (tiff === 42 || tiff === 43) return { kind: 'image', clinical: false };
  if (ascii(1, 4) === 'PNG' || (header[0] === 0xff && header[1] === 0xd8)) return { kind: 'image', clinical: false };
  if (/^ftyp(hei|hev|mif|msf)/.test(ascii(4, 11))) return { kind: 'image', clinical: false };
  return null;
}

function kindFromExtension(name: string): { kind: DropKind; extension: string } {
  const candidates = extensionCandidates(name);
  for (const extension of candidates) {
    for (const [kind, spec] of Object.entries(DROP_KINDS)) {
      if (spec.extensions.includes(extension)) return { kind: kind as DropKind, extension };
    }
  }
  return { kind: 'unknown', extension: candidates[candidates.length - 1] ?? '' };
}

/** Parent folder of a path, normalised to `/`. `null` for a bare file name. */
export function folderKeyOf(path: string | undefined): string | null {
  const clean = (path ?? '').replace(/\\/g, '/').replace(/\/+/g, '/');
  const cut = clean.lastIndexOf('/');
  return cut > 0 ? clean.slice(0, cut) : null;
}

export function inspectDroppedFiles(
  files: readonly DroppedFile[],
  rememberedFolderPrefs: FolderPrefs = {},
): DropInspection {
  const inspected = files.map((file): InspectedFile => {
    const byName = kindFromExtension(file.name);
    const sniffed = sniffHeader(file.header);
    // Bytes beat the name, except that they cannot make a specific type vaguer: an `.svs` or `.czi`
    // that starts like a TIFF stays a slide or a microscopy file.
    const kind =
      sniffed && !(sniffed.kind === 'image' && (byName.kind === 'clinical_slide' || byName.kind === 'microscopy'))
        ? sniffed.kind
        : byName.kind;
    const folderKey = folderKeyOf(file.path);
    const remembered =
      folderKey !== null && Object.hasOwn(rememberedFolderPrefs, folderKey) ? rememberedFolderPrefs[folderKey]! : null;
    return {
      name: file.name,
      path: file.path || file.name,
      folderKey,
      extension: byName.extension,
      sizeBytes: file.sizeBytes ?? 0,
      kind,
      studioSlug: kind === 'unknown' ? null : (DROP_KINDS[kind].studio ?? remembered),
      clinicalStrictOffline: kind === 'clinical_slide' || CLINICAL_EXTENSIONS.includes(byName.extension),
      needsPictureChoice: kind === 'image' && remembered === null,
    };
  });
  return summarise(inspected);
}

function summarise(files: InspectedFile[]): DropInspection {
  const counts = new Map<DropKind, number>();
  for (const f of files) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1);
  const open = files.find((f) => f.needsPictureChoice);
  const clinical = files.some((f) => f.clinicalStrictOffline);
  const folderLabel = open?.folderKey ? baseName(open.folderKey) : 'this drop';
  return {
    files,
    groups: [...counts].map(([kind, count]) => ({ kind, label: dropKindLabel(kind), count })),
    clinicalStrictOffline: clinical,
    privacyTier: clinical ? 'strict_offline' : 'summary_only',
    question: open
      ? {
          folderKey: open.folderKey,
          folderLabel,
          prompt: `What kind of images are in ${folderLabel}?`,
          fileCount: files.filter((f) => f.needsPictureChoice && f.folderKey === open.folderKey).length,
        }
      : null,
  };
}

/** Apply the answer to every open picture in the question's folder. */
export function answerPictureQuestion(inspection: DropInspection, choice: PictureKind): DropInspection {
  const question = inspection.question;
  if (!question) return inspection;
  return summarise(
    inspection.files.map((f) =>
      f.needsPictureChoice && f.folderKey === question.folderKey
        ? { ...f, studioSlug: choice, needsPictureChoice: false }
        : f,
    ),
  );
}

export const FOLDER_PREF_PREFIX = 'osi:folder-disambig:';

type PrefStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function folderPrefStorageKey(folderKey: string, hashKey = false): string {
  return hashKey ? `${FOLDER_PREF_PREFIX}sha256:${sha256Hex(folderKey)}` : `${FOLDER_PREF_PREFIX}${folderKey}`;
}

/** Saved picture choices for the folders in this drop. Storage can throw in private mode. */
export function loadFolderPrefs(files: readonly DroppedFile[], storage: PrefStorage | null | undefined): FolderPrefs {
  const prefs: Record<string, PictureKind> = {};
  for (const key of new Set(files.map((f) => folderKeyOf(f.path)))) {
    if (key === null) continue;
    try {
      const saved =
        storage?.getItem(folderPrefStorageKey(key, false)) ?? storage?.getItem(folderPrefStorageKey(key, true));
      if (saved === 'cytocount' || saved === 'pixelogy') prefs[key] = saved;
    } catch {
      return prefs;
    }
  }
  return prefs;
}

export function saveFolderPref(
  folderKey: string,
  choice: PictureKind,
  storage: PrefStorage | null | undefined,
  options?: { hashKey?: boolean },
): void {
  try {
    storage?.setItem(folderPrefStorageKey(folderKey, options?.hashKey === true), choice);
  } catch {
    // The choice still applies to this drop.
  }
}

// ---- Run model --------------------------------------------------------------------------------------

/** `refused` means no usable scale. It is never replaced by 1.0. */
export interface CalibrationInfo {
  status: 'measured' | 'bound' | 'refused';
  umPerPx: number | null;
}

/** Any missing, zero, negative or non-finite scale is refused. */
export function resolveCalibration(status: unknown, umPerPx: unknown): CalibrationInfo {
  const usable = typeof umPerPx === 'number' && Number.isFinite(umPerPx) && umPerPx > 0;
  if (!usable || (status !== 'measured' && status !== 'bound')) return { status: 'refused', umPerPx: null };
  return { status, umPerPx };
}

export type QcCategory = 'technical' | 'biological_outlier';

export interface QcFlag {
  code: string;
  category: QcCategory;
  message: string;
}

export const QC_CODES: Readonly<Record<string, { category: QcCategory; label: string }>> = {
  low_event_count: { category: 'technical', label: 'Low event count' },
  focus_blur: { category: 'technical', label: 'Out of focus' },
  saturated_channel: { category: 'technical', label: 'Saturated channel' },
  uncalibrated_scale: { category: 'technical', label: 'No scale' },
  extreme_mfi_shift: { category: 'biological_outlier', label: 'Extreme MFI shift' },
  high_dead_cell_fraction: { category: 'biological_outlier', label: 'High dead-cell fraction' },
};

export function qcCodeLabel(code: string): string {
  return Object.hasOwn(QC_CODES, code) ? QC_CODES[code]!.label : code.replace(/_/g, ' ');
}

/**
 * The code decides the category, so a file cannot relabel unusual biology as a technical fault.
 * An unknown code without a valid category counts as biology, the reading that never suggests exclusion.
 */
export function makeFlag(code: string, message: string, category?: unknown): QcFlag {
  const known = Object.hasOwn(QC_CODES, code) ? QC_CODES[code]!.category : null;
  return { code, message, category: known ?? (category === 'technical' ? 'technical' : 'biological_outlier') };
}

/** `openscienceinfra recipe pull` lists this for every file. It describes the file, not the experiment. */
export const FILE_SIZE_METRIC = 'size_bytes';

export interface SampleMetric {
  key: string;
  label: string;
  value: number | null;
  unit: string;
  /** What the tool said, shown when it gave no number. Never read a number out of it. */
  text?: string;
  /** Needs `um_per_px`. Withheld when the sample's calibration is refused. */
  requiresCalibration?: boolean;
}

/** Lengths, areas, volumes, and physical-distance rates on an image mean nothing without `um_per_px`. */
export const needsScale = (unit: string): boolean => {
  const trimmed = unit.trim();
  if (!trimmed) return false;
  return /(?:^|[\s/(])(µm|μm|um|mm|cm|nm)(?:2|3|²|³|\^[23])?(?=$|[\s/)])/i.test(trimmed);
};

/** Value as text. Numbers that need a scale are withheld when the sample has none. */
export function metricText(item: Pick<RunSampleItem, 'calibration'>, metric: SampleMetric): string {
  if (metric.requiresCalibration && item.calibration?.status !== 'measured' && item.calibration?.status !== 'bound') {
    return 'Withheld (no scale)';
  }
  if (metric.value === null) return metric.text || 'Not measured';
  const value = metric.value.toLocaleString('en-US', { maximumFractionDigits: 3 });
  return metric.unit === '%' ? `${value}%` : metric.unit ? `${value} ${metric.unit}` : value;
}

export type ParamValue = number | string;
export type ReviewDecision = 'approved' | 'needs_revision' | 'rejected';

export interface RunSampleItem {
  sampleId: string;
  /** Opaque ID used for `Reviews/<artifactId>/`. */
  artifactId: string;
  fileName: string;
  path: string;
  sizeBytes: number;
  sha256: string | null;
  clinical: boolean;
  /** `null` when the sample is not an image. */
  calibration: CalibrationInfo | null;
  metrics: SampleMetric[];
  flags: QcFlag[];
  params: Record<string, ParamValue>;
  /** A person edited this sample by hand. Template re-apply never overwrites it. */
  manualOverride: boolean;
  decision: 'pending' | ReviewDecision;
  decisionReason: string | null;
  /** Settings changed since the shown numbers were computed. */
  recomputePending: boolean;
  /** `data:image/...` preview from the engine, if any. */
  thumbnailDataUrl: string | null;
}

export type DesignRole =
  | 'test'
  | 'control_baseline'
  | 'control_treatment'
  | 'fmo'
  | 'unstained'
  | 'qc_anchor'
  | 'excluded';

export interface DesignSampleV1 {
  sampleId: string;
  /** The biological unit (donor, mouse, ...). Samples that share it do not add to n. */
  unitId: string;
  condition: string;
  role: DesignRole;
}

/** Matches `design.v1.schema.json`: `unitId` lives on each sample. */
export interface DesignSchemaV1 {
  schemaVersion: 'design.v1';
  experimentalUnit: string;
  unitVsCondition: 'nested' | 'crossed';
  source: 'user_confirmed' | 'inferred_from_filename';
  samples: DesignSampleV1[];
}

export interface LedgerEvent {
  seq: number;
  timestampIso: string;
  /** Recipe step this attempt belongs to. */
  stepId: string;
  /** Pack capability, e.g. `flowcyto.qc/1`. */
  op: string;
  engine: string;
  engineVersion: string;
  status: 'executed' | 'refused' | 'failed';
  /** Original status token recorded by the CLI ledger (e.g. `"ok"`, `"flagged"`, `"error"`) for exact hash verification. */
  rawStatus?: string;
  studyState: StudyState;
  /** Methods sentence without the engine name, e.g. "Events were checked for ...". */
  description: string;
  params: Record<string, unknown>;
  inputs: Record<string, string>;
  outputs: Record<string, string>;
  foreach?: string;
  prevHash?: string;
  entryHash?: string;
}

export interface ReviewRecordV1 {
  schemaVersion: 'review.v1';
  reviewId: string;
  artifactId: string;
  decision: ReviewDecision;
  /** Never empty when `decision` is `rejected`. */
  reason: string;
  reviewerApp: 'osi-hub';
  recordedAtIso: string;
  blindedAtReview: boolean;
  /** Present on append-only compensating/retraction records superseding an earlier review. */
  supersedesReviewId?: string;
}

export interface ReviewWrite {
  /** Vault-relative: `Reviews/<artifact_id>/<uuidv7>.json`. */
  path: string;
  record: ReviewRecordV1;
}

export interface HubRun {
  runId: string;
  title: string;
  studioSlug: string;
  /** `sample` runs are example data for preview and demo mode. */
  source: 'sample' | 'drop' | 'pulled';
  createdAtIso: string;
  studyState: StudyState;
  privacyTier: PrivacyTier;
  clinicalStrictOffline: boolean;
  blinded: boolean;
  /** Seeds the contact-sheet order and the spot checks. */
  blindSeed: number;
  referenceChecked: boolean;
  /** `null` until the spot checks are drawn. */
  spotCheckIds: string[] | null;
  confirmedSpotCheckIds: string[];
  qcComplete: boolean;
  /** Recorded by `completeQc` so unreviewed auto-approved items never fabricate `blindedAtReview: true`. */
  qcCompletedWhileBlinded?: boolean;
  items: RunSampleItem[];
  design: DesignSchemaV1 | null;
  ledgerEvents: LedgerEvent[];
  reviews: ReviewRecordV1[];
  palette: 'okabe-ito';
}

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const isValidId = (value: unknown): value is string => typeof value === 'string' && ID_PATTERN.test(value);

const STUDIO_NAMES: Readonly<Record<string, string>> = {
  flowcyto: 'FlowCyto',
  pixelogy: 'Pixelogy',
  cytocount: 'CytoCount',
  pstash: 'pStash',
  sigcurve: 'SigCurve',
  bondsmith: 'BondSmith',
  figsmith: 'FigSmith',
  'lab-skills': 'Lab Skills',
};
export const studioName = (slug: string): string => (Object.hasOwn(STUDIO_NAMES, slug) ? STUDIO_NAMES[slug]! : slug);

export function seedFrom(text: string): number {
  return Number.parseInt(sha256Hex(text).slice(0, 8), 16);
}

/** Only an explicit `donor3` / `mouse_12` style token. Anything else is left for the user to fill in. */
function unitFromFileName(name: string): string {
  const match = /(?:^|[^a-z])(donor|mouse|patient|animal|subject)[-_ ]?(\d+)(?!\d)/i.exec(name);
  return match ? `${match[1]!.toLowerCase()}${Number(match[2])}` : '';
}

export interface CreateRunOptions {
  title?: string;
  runId?: string;
  createdAtIso?: string;
}

function buildRun(files: readonly InspectedFile[], studioSlug: string, options: CreateRunOptions): HubRun {
  const runId = options.runId ?? createBatchRunId();
  const clinical = files.some((f) => f.clinicalStrictOffline);
  const items = files.map((file, i): RunSampleItem => {
    const sampleId = `S${String(i + 1).padStart(2, '0')}`;
    const isImage = file.kind === 'image' || file.kind === 'microscopy' || file.kind === 'clinical_slide';
    return {
      sampleId,
      artifactId: `${runId}_${sampleId}`,
      fileName: file.name,
      path: file.path,
      sizeBytes: file.sizeBytes,
      sha256: null,
      clinical: file.clinicalStrictOffline,
      // Nothing has read a scale yet, so there is none.
      calibration: isImage ? { status: 'refused', umPerPx: null } : null,
      metrics: [],
      flags: [],
      params: {},
      manualOverride: false,
      decision: 'pending',
      decisionReason: null,
      recomputePending: false,
      thumbnailDataUrl: null,
    };
  });
  return {
    runId,
    title: options.title ?? `${studioName(studioSlug)} run, ${files.length} file${files.length === 1 ? '' : 's'}`,
    studioSlug,
    source: 'drop',
    createdAtIso: options.createdAtIso ?? new Date().toISOString(),
    studyState: 'EXPLORATORY',
    privacyTier: clinical ? 'strict_offline' : 'summary_only',
    clinicalStrictOffline: clinical,
    blinded: true,
    blindSeed: seedFrom(runId),
    referenceChecked: false,
    spotCheckIds: null,
    confirmedSpotCheckIds: [],
    qcComplete: false,
    items,
    design: {
      schemaVersion: 'design.v1',
      experimentalUnit: 'sample',
      unitVsCondition: 'nested',
      source: 'inferred_from_filename',
      samples: items.map((item) => ({
        sampleId: item.sampleId,
        unitId: unitFromFileName(item.fileName),
        condition: '',
        role: 'test',
      })),
    },
    ledgerEvents: [],
    reviews: [],
    palette: 'okabe-ito',
  };
}

/** One run per studio, largest group first. Files of unknown type are left out. */
export function createRunsFromDrop(inspection: DropInspection, options: CreateRunOptions = {}): HubRun[] {
  if (inspection.question) throw new Error('Answer the picture question before starting a run.');
  const byStudio = new Map<string, InspectedFile[]>();
  for (const file of inspection.files) {
    if (!file.studioSlug) continue;
    byStudio.set(file.studioSlug, [...(byStudio.get(file.studioSlug) ?? []), file]);
  }
  if (byStudio.size === 0) throw new Error('None of these files can be opened by a studio.');
  return [...byStudio]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([slug, files], i) =>
      buildRun(files, slug, { ...options, runId: options.runId && i > 0 ? `${options.runId}_${i + 1}` : options.runId }),
    );
}

/** The run for the largest studio group. Use `createRunsFromDrop` for mixed drops. */
export function createRunFromDrop(inspection: DropInspection, options: CreateRunOptions = {}): HubRun {
  return createRunsFromDrop(inspection, options)[0]!;
}

// ---- Blinding ---------------------------------------------------------------------------------------

export interface BlindedSample {
  item: RunSampleItem;
  /** `Sample #01`. The only name shown while the run is blinded. */
  label: string;
}

/** Contact-sheet order: shuffled, so position does not follow file order or group. */
export function blindedSamples(run: HubRun): BlindedSample[] {
  const width = Math.max(2, String(run.items.length).length);
  return seededShuffle(run.items, run.blindSeed).map((item, i) => ({
    item,
    label: `Sample #${String(i + 1).padStart(width, '0')}`,
  }));
}

export function sampleLabel(run: HubRun, sampleId: string): string {
  return blindedSamples(run).find((s) => s.item.sampleId === sampleId)?.label ?? 'Unknown sample';
}

export function isDesignConfirmed(run: HubRun): boolean {
  return run.design?.source === 'user_confirmed';
}

/** Blinded unless the run was unblinded and both conditions for that still hold. */
export function isBlinded(run: HubRun): boolean {
  return run.blinded || !run.qcComplete || !isDesignConfirmed(run);
}

/** Condition name, or `null` while blinded. */
export function visibleCondition(run: HubRun, sampleId: string): string | null {
  if (isBlinded(run)) return null;
  return run.design?.samples.find((s) => s.sampleId === sampleId)?.condition ?? null;
}

/** What still blocks unblinding. Empty means it is allowed. */
export function unblindBlockers(run: HubRun): string[] {
  const blockers: string[] = [];
  if (!run.qcComplete) blockers.push('Finish QC first.');
  if (!isDesignConfirmed(run)) blockers.push('Confirm the study design first.');
  return blockers;
}

export function unblindRun(run: HubRun): HubRun {
  const blockers = unblindBlockers(run);
  if (blockers.length > 0) throw new Error(blockers.join(' '));
  return { ...run, blinded: false, studyState: 'UNBLINDED' };
}

function lockIfReady(run: HubRun): HubRun {
  return run.studyState === 'EXPLORATORY' && run.qcComplete && isDesignConfirmed(run)
    ? { ...run, studyState: 'LOCKED' }
    : run;
}

function assertOpen(run: HubRun): void {
  if (run.qcComplete || run.studyState !== 'EXPLORATORY') {
    throw new Error('QC is closed for this run. Start a new run to change it.');
  }
}

// ---- Design -----------------------------------------------------------------------------------------

/** Problems that stop a design from being confirmed. Messages never name a condition. */
export function designProblems(run: HubRun, design: DesignSchemaV1): string[] {
  const problems: string[] = [];
  if (!isValidId(design.experimentalUnit)) {
    problems.push('Name the experimental unit with letters and numbers, for example donor or mouse.');
  }
  const byId = new Map(design.samples.map((s) => [s.sampleId, s]));
  const rows = run.items.map((item) => byId.get(item.sampleId));
  if (rows.some((s) => !s || !isValidId(s.unitId))) {
    problems.push('Give every sample a unit ID that starts with a letter, for example donor1.');
  }
  if (rows.some((s) => !s || s.condition.trim() === '')) problems.push('Give every sample a condition.');
  if (problems.length > 0) return problems;

  const conditions = new Map<string, Set<string>>();
  for (const s of design.samples) {
    conditions.set(s.unitId, (conditions.get(s.unitId) ?? new Set()).add(s.condition.trim()));
  }
  const repeated = [...conditions.values()].some((set) => set.size > 1);
  if (design.unitVsCondition === 'nested' && repeated) {
    problems.push('Some units appear under more than one condition. Choose "crossed" or fix the unit IDs.');
  }
  if (design.unitVsCondition === 'crossed' && !repeated) {
    problems.push('No unit appears under more than one condition. Choose "nested" or fix the unit IDs.');
  }
  return problems;
}

/** Only a person's action in the Hub may call this. */
export function confirmDesign(
  run: HubRun,
  edits: Partial<Pick<DesignSchemaV1, 'experimentalUnit' | 'unitVsCondition' | 'samples'>> = {},
): HubRun {
  if (run.studyState !== 'EXPLORATORY') throw new Error('The design is locked for this run.');
  const base = run.design;
  const design: DesignSchemaV1 = {
    schemaVersion: 'design.v1',
    experimentalUnit: (edits.experimentalUnit ?? base?.experimentalUnit ?? '').trim(),
    unitVsCondition: edits.unitVsCondition ?? base?.unitVsCondition ?? 'nested',
    source: 'user_confirmed',
    samples: (edits.samples ?? base?.samples ?? []).map((s) => ({
      ...s,
      unitId: s.unitId.trim(),
      condition: s.condition.trim(),
    })),
  };
  const problems = designProblems(run, design);
  if (problems.length > 0) throw new Error(problems.join(' '));
  return lockIfReady({ ...run, design });
}

const COUNTED_ROLES: readonly DesignRole[] = ['test', 'control_baseline', 'control_treatment'];

/** Biological n: distinct units among samples that passed QC. `null` until the design is confirmed. */
export function countUnits(run: HubRun): { total: number; byCondition: Array<{ condition: string; n: number }> } | null {
  if (!run.design || run.design.source !== 'user_confirmed') return null;
  const excluded = new Set(run.items.filter((i) => i.decision === 'rejected').map((i) => i.sampleId));
  const total = new Set<string>();
  // Every condition is listed in design order, so a group that lost all its samples shows as n = 0.
  const groups = new Map<string, Set<string>>();
  for (const s of run.design.samples.filter((d) => COUNTED_ROLES.includes(d.role))) {
    const units = groups.get(s.condition) ?? new Set<string>();
    groups.set(s.condition, units);
    if (excluded.has(s.sampleId)) continue;
    units.add(s.unitId);
    total.add(s.unitId);
  }
  return {
    total: total.size,
    byCondition: [...groups].map(([condition, units]) => ({ condition, n: units.size })),
  };
}

// ---- Reviews ----------------------------------------------------------------------------------------

// C0/C1 control characters, DEL, Unicode BiDi overrides/isolates, zero-width spoofing chars, BOM, and line/paragraph separators.
// eslint-disable-next-line no-control-regex
const UNSAFE_AUDIT_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028-\u202E\u2060\u2066-\u2069\uFEFF]+/g;
const FORMULA_PREFIX_RE = /^[=+\-@|]/;

function stripUnpairedSurrogates(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i]! + input[i + 1]!;
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += input[i]!;
    }
  }
  return out;
}

/**
 * Deterministic text sanitizer for review records and QC audit exports:
 * - strips unpaired UTF-16 surrogates, ASCII C0/C1 control bytes, NUL bytes, and Unicode BiDi/zero-width spoofing chars;
 * - collapses tabs/CR/LF and runs of whitespace into single spaces (preventing TSV/CSV row/cell breakout);
 * - neutralizes leading spreadsheet formula triggers (`=`, `+`, `-`, `@`, `|`) with a leading `'`;
 * - truncates cleanly on Unicode code-point boundaries.
 */
export function sanitizeAuditText(value: unknown, maxLength = 500): string {
  if (typeof value !== 'string') return '';
  const cleaned = stripUnpairedSurrogates(value)
    .replace(/[\t\r\n\u2028\u2029]+/g, ' ')
    .replace(UNSAFE_AUDIT_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const safe = FORMULA_PREFIX_RE.test(cleaned) ? `'${cleaned}` : cleaned;
  const codePoints = Array.from(safe);
  if (maxLength > 0 && codePoints.length > maxLength) {
    return `${codePoints.slice(0, Math.max(1, maxLength - 1)).join('')}…`;
  }
  return safe;
}

export interface ReviewInput {
  artifactId: string;
  decision: ReviewDecision;
  reason?: string;
  blindedAtReview: boolean;
  /** Optional prior `reviewId` superseded by this append-only compensating record. */
  supersedesReviewId?: string;
  /** For tests and replays. */
  now?: Date;
}

export function buildReviewRecordV1(input: ReviewInput): ReviewWrite {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(input.artifactId)) throw new Error('Invalid artifact ID.');
  const reason = sanitizeAuditText(input.reason ?? '', 1000);
  if (input.decision === 'rejected' && reason === '') throw new Error('Give a reason for excluding this sample.');
  const now = input.now ?? new Date();
  const reviewId = uuidV7(now.getTime());
  const supersedes =
    typeof input.supersedesReviewId === 'string' && input.supersedesReviewId.trim()
      ? sanitizeAuditText(input.supersedesReviewId, 64)
      : undefined;
  return {
    path: `Reviews/${input.artifactId}/${reviewId}.json`,
    record: {
      schemaVersion: 'review.v1',
      reviewId,
      artifactId: input.artifactId,
      decision: input.decision,
      reason,
      reviewerApp: 'osi-hub',
      recordedAtIso: now.toISOString(),
      blindedAtReview: input.blindedAtReview,
      ...(supersedes ? { supersedesReviewId: supersedes } : {}),
    },
  };
}

export function findItem(run: HubRun, sampleId: string): RunSampleItem {
  const item = run.items.find((i) => i.sampleId === sampleId);
  if (!item) throw new Error('Unknown sample.');
  return item;
}

/** Numbers about the experiment, not only the size of the file. */
export function hasMeasurements(item: Pick<RunSampleItem, 'metrics'>): boolean {
  return item.metrics.some((m) => m.key !== FILE_SIZE_METRIC);
}

/**
 * There is something to judge: a preview (real or example), numbers, or a pulled output file that
 * arrived whole. A pulled image without a scale needs a preview or numbers of its own.
 */
export function hasEvidence(run: HubRun, item: RunSampleItem): boolean {
  if (run.source === 'sample' || item.thumbnailDataUrl !== null || hasMeasurements(item)) return true;
  const arrived = item.sha256 !== null && item.sizeBytes > 0;
  return run.source === 'pulled' && arrived && item.calibration?.status !== 'refused';
}

/** Why a sample cannot be accepted yet, or `null`. */
export function acceptBlocker(run: HubRun, item: RunSampleItem): string | null {
  if (item.recomputePending) return 'Settings changed. Wait for new results before accepting.';
  if (!hasEvidence(run, item)) return 'There are no results to look at yet.';
  return null;
}

export function applyReview(run: HubRun, sampleId: string, record: ReviewRecordV1): HubRun {
  assertOpen(run);
  const item = findItem(run, sampleId);
  if (item.artifactId !== record.artifactId) throw new Error('This review is for another sample.');
  if (record.decision === 'approved') {
    const blocker = acceptBlocker(run, item);
    if (blocker) throw new Error(blocker);
  }
  // A spot check that fails means the unseen samples need a fresh look, so draw again.
  const failedSpotCheck = record.decision !== 'approved' && run.spotCheckIds?.includes(sampleId);
  return {
    ...run,
    ...(failedSpotCheck ? { spotCheckIds: null, confirmedSpotCheckIds: [] } : {}),
    reviews: [...run.reviews, record],
    items: run.items.map((i) =>
      i === item ? { ...i, decision: record.decision, decisionReason: record.reason || null } : i,
    ),
  };
}

// ---- QC completion and spot checks ------------------------------------------------------------------

export const isDecided = (item: RunSampleItem): boolean => item.decision === 'approved' || item.decision === 'rejected';

/** Flagged samples, plus any sample a person sent back. */
export const needsTriage = (item: RunSampleItem): boolean =>
  item.flags.length > 0 || item.decision === 'needs_revision' || item.recomputePending;

export function qcProgress(run: HubRun): { decided: number; total: number; openTriage: number; percent: number } {
  const decided = run.items.filter(isDecided).length;
  return {
    decided,
    total: run.items.length,
    openTriage: run.items.filter((i) => needsTriage(i) && !isDecided(i)).length,
    percent: run.items.length === 0 ? 0 : Math.round((decided / run.items.length) * 100),
  };
}

/** Up to `count` samples from those that are unflagged or accepted. Same items and seed, same picks. */
export function selectSpotCheckSamples(items: readonly RunSampleItem[], count = 5, seed = 0): RunSampleItem[] {
  const eligible = items
    .filter((i) => !i.recomputePending && (i.decision === 'approved' || (i.decision === 'pending' && i.flags.length === 0)))
    .sort((a, b) => (a.sampleId < b.sampleId ? -1 : 1));
  return seededShuffle(eligible, seed).slice(0, Math.max(0, count));
}

/** Draw the spot checks once triage is done. They stay fixed until settings change. */
export function drawSpotChecks(run: HubRun): HubRun {
  if (run.spotCheckIds || run.qcComplete || qcProgress(run).openTriage > 0) return run;
  // The review count changes after a failed check, so the next draw differs but can still be replayed.
  const picks = selectSpotCheckSamples(run.items, 5, run.blindSeed + 1 + run.reviews.length);
  return { ...run, spotCheckIds: picks.map((i) => i.sampleId), confirmedSpotCheckIds: [] };
}

export function confirmSpotCheck(run: HubRun, sampleId: string): HubRun {
  assertOpen(run);
  if (!run.spotCheckIds?.includes(sampleId)) throw new Error('This sample is not a spot check.');
  const blocker = acceptBlocker(run, findItem(run, sampleId));
  if (blocker) throw new Error(blocker);
  return { ...run, confirmedSpotCheckIds: [...new Set([...run.confirmedSpotCheckIds, sampleId])] };
}

export function qcBlockers(run: HubRun): string[] {
  const blockers: string[] = [];
  if (!run.referenceChecked) blockers.push('Check the reference overlay.');
  const { openTriage } = qcProgress(run);
  if (openTriage > 0) blockers.push(`Decide on ${openTriage} flagged sample${openTriage === 1 ? '' : 's'}.`);
  if (run.items.some((i) => i.decision === 'pending' && acceptBlocker(run, i) !== null && !needsTriage(i))) {
    blockers.push('Some samples have no results yet.');
  }
  const picks = run.spotCheckIds;
  const open = picks?.filter((id) => !run.confirmedSpotCheckIds.includes(id)).length ?? 0;
  if (!picks) blockers.push('Do the spot checks.');
  else if (open > 0) blockers.push(`Confirm ${open} more spot check${open === 1 ? '' : 's'}.`);
  return blockers;
}

/** Closes QC. Unflagged samples that nobody opened are accepted on the strength of the spot checks. */
export function completeQc(run: HubRun): HubRun {
  assertOpen(run);
  const blockers = qcBlockers(run);
  if (blockers.length > 0) throw new Error(blockers.join(' '));
  return lockIfReady({
    ...run,
    qcComplete: true,
    qcCompletedWhileBlinded: isBlinded(run),
    items: run.items.map((i) =>
      i.decision === 'pending' ? { ...i, decision: 'approved', decisionReason: 'Accepted after spot checks' } : i,
    ),
  });
}

// ---- Safe template re-apply -------------------------------------------------------------------------

export type ReapplyScope = 'only_this' | 'flagged_same_reason' | 'all_unedited';

export const REAPPLY_SCOPES: ReadonlyArray<{ scope: ReapplyScope; label: string }> = [
  { scope: 'only_this', label: 'Only this sample' },
  { scope: 'flagged_same_reason', label: 'Flagged with same reason' },
  { scope: 'all_unedited', label: 'All unedited' },
];

/** The settings a person changed on one sample. Only these keys are copied to other samples. */
export interface SampleOverride {
  sampleId: string;
  params: Record<string, ParamValue>;
}

export interface ReapplyDiffPreview {
  scope: ReapplyScope;
  /** Samples whose settings will change, including the edited one. */
  affectedIds: string[];
  /** Hand-edited samples in scope that will be left alone. */
  skippedManualOverrideIds: string[];
  /** Excluded samples in scope that will stay excluded. */
  skippedExcludedIds: string[];
  changes: Array<{ key: string; from: ParamValue | null; to: ParamValue }>;
  summary: string;
}

export function previewTemplateReapply(run: HubRun, override: SampleOverride, scope: ReapplyScope): ReapplyDiffPreview {
  const edited = findItem(run, override.sampleId);
  const codes = new Set(edited.flags.map((f) => f.code));
  const inScope = (item: RunSampleItem) =>
    scope === 'all_unedited' || (scope === 'flagged_same_reason' && item.flags.some((f) => codes.has(f.code)));
  const affectedIds = [edited.sampleId];
  const skippedManualOverrideIds: string[] = [];
  const skippedExcludedIds: string[] = [];
  for (const item of run.items) {
    if (item === edited || !inScope(item)) continue;
    if (item.manualOverride) skippedManualOverrideIds.push(item.sampleId);
    else if (item.decision === 'rejected') skippedExcludedIds.push(item.sampleId);
    else affectedIds.push(item.sampleId);
  }
  const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  const parts = [`${plural(affectedIds.length, 'sample')} will change.`];
  parts.push(`${plural(skippedManualOverrideIds.length, 'hand-edited sample')} will be kept as is.`);
  if (skippedExcludedIds.length > 0) parts.push(`${plural(skippedExcludedIds.length, 'excluded sample')} will stay excluded.`);
  return {
    scope,
    affectedIds,
    skippedManualOverrideIds,
    skippedExcludedIds,
    changes: Object.entries(override.params)
      .filter(([key, to]) => edited.params[key] !== to)
      .map(([key, to]) => ({ key, from: edited.params[key] ?? null, to })),
    summary: parts.join(' '),
  };
}

/**
 * Copies the changed settings to the previewed samples. Those samples go back to `pending`, because
 * their old numbers and decisions belong to the old settings.
 */
export function applyTemplateReapply(run: HubRun, override: SampleOverride, scope: ReapplyScope): HubRun {
  assertOpen(run);
  const preview = previewTemplateReapply(run, override, scope);
  if (preview.changes.length === 0) throw new Error('Change a setting first.');
  const patch = Object.fromEntries(preview.changes.map((c) => [c.key, c.to]));
  const affected = new Set(preview.affectedIds);
  return {
    ...run,
    spotCheckIds: null,
    confirmedSpotCheckIds: [],
    items: run.items.map((item) =>
      affected.has(item.sampleId)
        ? {
            ...item,
            params: { ...item.params, ...patch },
            manualOverride: item.sampleId === override.sampleId ? true : item.manualOverride,
            decision: 'pending',
            decisionReason: null,
            recomputePending: true,
          }
        : item,
    ),
  };
}

/** Call when the engine has new results. `updates` carries the new numbers, flags and previews. */
export function markRecomputed(
  run: HubRun,
  sampleIds: readonly string[],
  updates: Readonly<Record<string, Partial<Pick<RunSampleItem, 'metrics' | 'flags' | 'thumbnailDataUrl'>>>> = {},
): HubRun {
  return {
    ...run,
    items: run.items.map((item) =>
      sampleIds.includes(item.sampleId) ? { ...item, ...updates[item.sampleId], recomputePending: false } : item,
    ),
  };
}

// ---- Ledger view ------------------------------------------------------------------------------------

const GENESIS = '0'.repeat(64);

function ledgerDigest(event: LedgerEvent): string {
  const { entryHash: _omitted, rawStatus, ...unsigned } = event;
  const payload = rawStatus !== undefined ? { ...unsigned, status: rawStatus } : unsigned;
  return sha256Hex(canonicalJson(payload));
}

export function chainLedgerEvents(events: ReadonlyArray<Omit<LedgerEvent, 'seq' | 'prevHash' | 'entryHash'>>): LedgerEvent[] {
  let prevHash = GENESIS;
  return events.map((event, i) => {
    const linked: LedgerEvent = { ...event, seq: i + 1, prevHash };
    linked.entryHash = ledgerDigest(linked);
    prevHash = linked.entryHash;
    return linked;
  });
}

export type LedgerChainStatus =
  | { status: 'empty' }
  | { status: 'verified'; headHash: string }
  /** The events carry no hashes, so nothing was checked. */
  | { status: 'unchecked' }
  | { status: 'broken'; atSeq: number };

export function verifyLedgerChain(events: readonly LedgerEvent[]): LedgerChainStatus {
  if (events.length === 0) return { status: 'empty' };
  if (events.every((e) => !e.entryHash)) return { status: 'unchecked' };
  let prevHash = GENESIS;
  for (const [i, event] of events.entries()) {
    if (event.seq !== i + 1 || event.prevHash !== prevHash || event.entryHash !== ledgerDigest(event)) {
      return { status: 'broken', atSeq: i + 1 };
    }
    prevHash = event.entryHash;
  }
  return { status: 'verified', headHash: prevHash };
}

// ---- Deterministic Contact Sheet QC Audit Export (`osi.contact-sheet-audit/1`) ----------------------

export interface ContactSheetAuditFlagV1 {
  category: QcCategory;
  code: string;
  label: string;
}

export interface ContactSheetAuditSampleV1 {
  artifactId: string | null;
  artifactSha256: string | null;
  blindedAtReview: boolean | null;
  calibrationStatus: CalibrationInfo['status'] | 'not_needed';
  condition: string | null;
  decision: RunSampleItem['decision'];
  decisionReason: string | null;
  fileName: string | null;
  flags: ContactSheetAuditFlagV1[];
  label: string;
  manualOverride: boolean;
  path: string | null;
  recomputePending: boolean;
  reviewCount: number;
  reviewId: string | null;
  reviewedAtIso: string | null;
  sampleId: string | null;
  spotChecked: boolean;
  unitId: string | null;
}

export interface ContactSheetAuditSummaryV1 {
  approvedCount: number;
  biologicalOutlierSamples: number;
  confirmedBiologicalUnits: number | null;
  decidedCount: number;
  excludedCount: number;
  flaggedCount: number;
  openTriageCount: number;
  pendingCount: number;
  spotChecksConfirmed: number;
  spotChecksRequired: number;
  technicalFlaggedSamples: number;
  totalSamples: number;
}

export interface ContactSheetAuditV1 {
  blinded: boolean;
  clinicalStrictOffline: boolean;
  createdAtIso: string;
  integritySha256: string;
  lastRecordedAtIso: string;
  privacyTier: PrivacyTier;
  qcComplete: boolean;
  redactedFilePaths: boolean;
  referenceChecked: boolean;
  runId: string;
  samples: ContactSheetAuditSampleV1[];
  schema: 'osi.contact-sheet-audit/1';
  studioSlug: string;
  studyState: StudyState;
  summary: ContactSheetAuditSummaryV1;
  title: string;
}

function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

function itemHasClinicalExtension(item: Pick<RunSampleItem, 'fileName' | 'path'>): boolean {
  return [item.fileName, item.path].some((name) =>
    extensionCandidates(name ?? '').some((ext) => CLINICAL_EXTENSIONS.includes(ext)),
  );
}

function escapeRegExpLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const GENERIC_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  'users',
  'home',
  'var',
  'tmp',
  'opt',
  'etc',
  'usr',
  'raw',
  'data',
  'osi-vault',
  'imaging',
  'cytometry',
  'plasmids',
  'chemistry',
  'stats',
  'figures',
  'cellcounts',
  'handoff',
  'reviews',
  'files',
  'slides',
  'runs',
  'samples',
  'documents',
  'desktop',
  'downloads',
  'volumes',
  'private',
  'app',
  'src',
  'public',
  'dist',
]);

interface RedactedTokenBuckets {
  literalTokens: string[];
  boundaryTokens: string[];
}

function collectRedactedAuditTokens(
  run: HubRun,
  canExpose: (item: RunSampleItem) => boolean,
  opts: { blinded: boolean; runIsClinical: boolean; effectivePrivacyTier: PrivacyTier },
): RedactedTokenBuckets {
  const literalSet = new Set<string>();
  const boundarySet = new Set<string>();

  const addToken = (raw: string, allowShortBoundary: boolean) => {
    const trimmed = raw.trim();
    const stripped = stripUnpairedSurrogates(trimmed).replace(UNSAFE_AUDIT_CHARS_RE, '').trim();
    for (const candidate of [trimmed, stripped]) {
      if (!candidate) continue;
      const hasPathOrExt = /[./\\]/.test(candidate);
      if ((hasPathOrExt && candidate.length >= 4) || candidate.length >= 6) {
        literalSet.add(candidate);
      } else if (allowShortBoundary && candidate.length >= 2) {
        boundarySet.add(candidate);
      }
    }
  };

  for (const item of run.items) {
    if (canExpose(item)) continue;
    const itemStrict = opts.runIsClinical || Boolean(item.clinical) || opts.effectivePrivacyTier === 'strict_offline';
    if (typeof item.path === 'string' && item.path.trim()) {
      const normalized = item.path.replace(/\\/g, '/');
      addToken(item.path, false);
      addToken(normalized, false);
      const parts = normalized.split('/').filter(Boolean);
      const dirSegments = parts.length > 1 ? parts.slice(0, -1) : [];
      for (const seg of dirSegments) {
        const cleanSeg = seg.trim();
        if (cleanSeg.length < 3 || GENERIC_PATH_SEGMENTS.has(cleanSeg.toLowerCase())) continue;
        if (itemStrict || cleanSeg.length >= 6 || /[0-9_-]/.test(cleanSeg)) {
          addToken(cleanSeg, true);
        }
      }
    }
    if (typeof item.fileName === 'string' && item.fileName.trim()) {
      addToken(item.fileName, false);
      const firstDot = item.fileName.indexOf('.');
      const lastDot = item.fileName.lastIndexOf('.');
      if (firstDot > 0) addToken(item.fileName.slice(0, firstDot), true);
      if (lastDot > 0 && lastDot !== firstDot) addToken(item.fileName.slice(0, lastDot), true);
      if (firstDot <= 0) addToken(item.fileName, true);
    }
  }

  if ((opts.blinded || opts.runIsClinical || opts.effectivePrivacyTier === 'strict_offline') && run.design) {
    for (const sample of run.design.samples) {
      if (typeof sample.condition === 'string' && sample.condition.trim().length >= 2) {
        addToken(sample.condition, true);
      }
      if (typeof sample.unitId === 'string' && sample.unitId.trim().length >= 2) {
        addToken(sample.unitId, true);
      }
    }
  }

  return {
    literalTokens: [...literalSet].sort((a, b) => b.length - a.length),
    boundaryTokens: [...boundarySet].sort((a, b) => b.length - a.length),
  };
}

function redactForbiddenTokens(text: string, tokens: RedactedTokenBuckets): string {
  let out = text;
  for (const token of tokens.literalTokens) {
    const pattern = new RegExp(escapeRegExpLiteral(token), 'gi');
    out = out.replace(pattern, '[redacted]');
  }
  for (const token of tokens.boundaryTokens) {
    const pattern = new RegExp(`(?<![A-Za-z0-9])${escapeRegExpLiteral(token)}(?![A-Za-z0-9])`, 'gi');
    out = out.replace(pattern, '[redacted]');
  }
  return out;
}

/**
 * Deterministic `osi.contact-sheet-audit/1` builder:
 * - Pure function of `run` (zero wall-clock `Date.now()` dependency; derives `lastRecordedAtIso` deterministically).
 * - Strictly withholds `fileName` and `path` whenever blinded OR under `summary_only` / `strict_offline` / clinical.
 * - Strictly withholds unblinded `sampleId`, `artifactId`, `artifactSha256`, `condition`, and `unitId` while blinded.
 * - Scrubs path directory segments, short stems, and blinded conditions/unitIds from `runId`, `title`, and `decisionReason`.
 * - Neutralizes control/BiDi characters and spreadsheet formula prefixes across all text fields.
 * - Seals the unsigned canonical payload with `integritySha256` (RFC 8785 style SHA-256).
 */
export function buildContactSheetAudit(run: HubRun): ContactSheetAuditV1 {
  const blinded = isBlinded(run);
  const runIsClinical =
    Boolean(run.clinicalStrictOffline) || run.items.some((i) => Boolean(i.clinical) || itemHasClinicalExtension(i));
  const effectivePrivacyTier: PrivacyTier =
    runIsClinical || run.privacyTier === 'strict_offline'
      ? 'strict_offline'
      : run.privacyTier === 'open_local_default'
        ? 'open_local_default'
        : 'summary_only';

  const canExposeFilePaths = (item: RunSampleItem): boolean =>
    !blinded &&
    effectivePrivacyTier === 'open_local_default' &&
    !runIsClinical &&
    !item.clinical &&
    !itemHasClinicalExtension(item);

  const redactedTokens = collectRedactedAuditTokens(run, canExposeFilePaths, {
    blinded,
    runIsClinical,
    effectivePrivacyTier,
  });

  const safeRunId = sanitizeAuditText(redactForbiddenTokens(run.runId ?? '', redactedTokens), 120) || 'run';
  const safeStudioSlug =
    sanitizeAuditText(run.studioSlug ?? '', 64)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '') || 'unknown';
  const safeTitle =
    sanitizeAuditText(redactForbiddenTokens(run.title ?? '', redactedTokens), 200) || safeRunId;

  const createdAtIso = normalizeIsoTimestamp(run.createdAtIso) ?? '1970-01-01T00:00:00.000Z';
  let maxMs = Date.parse(createdAtIso);
  for (const rev of run.reviews) {
    const norm = normalizeIsoTimestamp(rev.recordedAtIso);
    if (norm) maxMs = Math.max(maxMs, Date.parse(norm));
  }
  for (const ev of run.ledgerEvents) {
    const norm = normalizeIsoTimestamp(ev.timestampIso);
    if (norm) maxMs = Math.max(maxMs, Date.parse(norm));
  }
  const lastRecordedAtIso = new Date(maxMs).toISOString();

  const orderedSamples = blindedSamples(run);
  const samples: ContactSheetAuditSampleV1[] = orderedSamples.map(({ item, label }) => {
    const allowPaths = canExposeFilePaths(item);
    const matchingReviews = run.reviews.filter((r) => r.artifactId === item.artifactId);
    const latestReview = matchingReviews.length > 0 ? matchingReviews[matchingReviews.length - 1]! : null;
    const designSample =
      !blinded && run.design ? (run.design.samples.find((s) => s.sampleId === item.sampleId) ?? null) : null;
    const rawSha =
      typeof item.sha256 === 'string' && /^[0-9a-fA-F]{64}$/.test(item.sha256.trim())
        ? item.sha256.trim().toLowerCase()
        : null;
    const spotChecked = Boolean(
      run.spotCheckIds?.includes(item.sampleId) && run.confirmedSpotCheckIds.includes(item.sampleId),
    );
    const rawReason = item.decisionReason
      ? allowPaths
        ? item.decisionReason
        : redactForbiddenTokens(item.decisionReason, redactedTokens)
      : '';
    const decisionReason = rawReason ? sanitizeAuditText(rawReason, 500) || null : null;
    const visibleCond = visibleCondition(run, item.sampleId);
    const allowUnitId = !blinded && effectivePrivacyTier !== 'strict_offline' && !runIsClinical && !item.clinical;

    const flags: ContactSheetAuditFlagV1[] = [...item.flags]
      .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
      .map((f) => ({
        category: f.category === 'technical' ? 'technical' : 'biological_outlier',
        code: sanitizeAuditText(f.code, 80) || 'unknown_flag',
        label: sanitizeAuditText(qcCodeLabel(f.code), 120) || 'unknown flag',
      }));

    const calStatus = item.calibration?.status;
    const calibrationStatus: ContactSheetAuditSampleV1['calibrationStatus'] =
      calStatus === 'measured' || calStatus === 'bound' || calStatus === 'refused' ? calStatus : 'not_needed';

    return {
      artifactId: blinded ? null : sanitizeAuditText(item.artifactId, 128) || null,
      artifactSha256: blinded ? null : rawSha,
      blindedAtReview: latestReview
        ? Boolean(latestReview.blindedAtReview)
        : run.qcComplete && item.decision === 'approved'
          ? (run.qcCompletedWhileBlinded ?? (blinded ? true : null))
          : null,
      calibrationStatus,
      condition: blinded || !visibleCond ? null : sanitizeAuditText(visibleCond, 160) || null,
      decision: item.decision,
      decisionReason,
      fileName: allowPaths ? sanitizeAuditText(item.fileName, 255) || null : null,
      flags,
      label: sanitizeAuditText(label, 32),
      manualOverride: Boolean(item.manualOverride),
      path: allowPaths ? sanitizeAuditText(item.path, 512) || null : null,
      recomputePending: Boolean(item.recomputePending),
      reviewCount: matchingReviews.length,
      reviewId: latestReview ? sanitizeAuditText(latestReview.reviewId, 64) || null : null,
      reviewedAtIso: latestReview ? normalizeIsoTimestamp(latestReview.recordedAtIso) : null,
      sampleId: blinded ? null : sanitizeAuditText(item.sampleId, 64) || null,
      spotChecked,
      unitId: allowUnitId && designSample?.unitId ? sanitizeAuditText(designSample.unitId, 120) || null : null,
    };
  });

  const approvedCount = run.items.filter((i) => i.decision === 'approved').length;
  const flaggedCount = run.items.filter((i) => i.decision === 'needs_revision').length;
  const excludedCount = run.items.filter((i) => i.decision === 'rejected').length;
  const pendingCount = run.items.filter((i) => i.decision === 'pending').length;
  const progress = qcProgress(run);
  const units = countUnits(run);
  const spotCheckSet = new Set(run.spotCheckIds ?? []);
  const spotChecksConfirmed = run.confirmedSpotCheckIds.filter((id) => spotCheckSet.has(id)).length;

  const summary: ContactSheetAuditSummaryV1 = {
    approvedCount,
    biologicalOutlierSamples: run.items.filter((i) => i.flags.some((f) => f.category === 'biological_outlier')).length,
    confirmedBiologicalUnits: units?.total ?? null,
    decidedCount: progress.decided,
    excludedCount,
    flaggedCount,
    openTriageCount: progress.openTriage,
    pendingCount,
    spotChecksConfirmed,
    spotChecksRequired: run.spotCheckIds ? run.spotCheckIds.length : Math.min(5, run.items.length),
    technicalFlaggedSamples: run.items.filter((i) => i.flags.some((f) => f.category === 'technical')).length,
    totalSamples: run.items.length,
  };

  const redactedFilePaths =
    run.items.length === 0
      ? blinded || effectivePrivacyTier !== 'open_local_default'
      : run.items.some((item) => !canExposeFilePaths(item));

  const studyState: StudyState =
    run.studyState === 'LOCKED' || run.studyState === 'UNBLINDED' ? run.studyState : 'EXPLORATORY';

  const unsigned: Omit<ContactSheetAuditV1, 'integritySha256'> = {
    blinded,
    clinicalStrictOffline: runIsClinical,
    createdAtIso,
    lastRecordedAtIso,
    privacyTier: effectivePrivacyTier,
    qcComplete: Boolean(run.qcComplete),
    redactedFilePaths,
    referenceChecked: Boolean(run.referenceChecked),
    runId: safeRunId,
    samples,
    schema: 'osi.contact-sheet-audit/1',
    studioSlug: safeStudioSlug,
    studyState,
    summary,
    title: safeTitle,
  };

  return {
    ...unsigned,
    integritySha256: sha256Hex(canonicalJson(unsigned)),
  };
}

/** Canonical RFC 8785 JSON serialization of `osi.contact-sheet-audit/1`. */
export function buildContactSheetAuditJson(run: HubRun): string {
  return canonicalJson(buildContactSheetAudit(run));
}

function hasOwnProtoKey(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (Array.isArray(value)) return value.some(hasOwnProtoKey);
  if (Object.prototype.hasOwnProperty.call(value, '__proto__')) return true;
  return Object.values(value).some(hasOwnProtoKey);
}

/** Safe flat download filename for a QC audit JSON export (never embeds sample filenames or clinical PHI). */
export function buildContactSheetAuditFileName(run: HubRun): string {
  const blinded = isBlinded(run);
  const runIsClinical =
    Boolean(run.clinicalStrictOffline) || run.items.some((i) => Boolean(i.clinical) || itemHasClinicalExtension(i));
  const effectivePrivacyTier: PrivacyTier =
    runIsClinical || run.privacyTier === 'strict_offline'
      ? 'strict_offline'
      : run.privacyTier === 'open_local_default'
        ? 'open_local_default'
        : 'summary_only';
  if (runIsClinical || effectivePrivacyTier === 'strict_offline') {
    const seed = typeof run.runId === 'string' && run.runId.trim() ? run.runId.trim() : 'clinical';
    return `audit-${sha256Hex(seed).slice(0, 12)}.qc-audit.json`;
  }
  const canExpose = (item: RunSampleItem): boolean =>
    !blinded &&
    effectivePrivacyTier === 'open_local_default' &&
    !runIsClinical &&
    !item.clinical &&
    !itemHasClinicalExtension(item);
  const tokens = collectRedactedAuditTokens(run, canExpose, {
    blinded,
    runIsClinical,
    effectivePrivacyTier,
  });
  const scrubbed = redactForbiddenTokens(typeof run.runId === 'string' ? run.runId : '', tokens).replace(
    /\[redacted\]/gi,
    '',
  );
  const slug = scrubbed
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `${slug || 'contact-sheet'}.qc-audit.json`;
}

const AUDIT_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'blinded',
  'clinicalStrictOffline',
  'createdAtIso',
  'integritySha256',
  'lastRecordedAtIso',
  'privacyTier',
  'qcComplete',
  'redactedFilePaths',
  'referenceChecked',
  'runId',
  'samples',
  'schema',
  'studioSlug',
  'studyState',
  'summary',
  'title',
]);

const AUDIT_SUMMARY_KEYS: ReadonlySet<string> = new Set([
  'approvedCount',
  'biologicalOutlierSamples',
  'confirmedBiologicalUnits',
  'decidedCount',
  'excludedCount',
  'flaggedCount',
  'openTriageCount',
  'pendingCount',
  'spotChecksConfirmed',
  'spotChecksRequired',
  'technicalFlaggedSamples',
  'totalSamples',
]);

const AUDIT_SAMPLE_KEYS: ReadonlySet<string> = new Set([
  'artifactId',
  'artifactSha256',
  'blindedAtReview',
  'calibrationStatus',
  'condition',
  'decision',
  'decisionReason',
  'fileName',
  'flags',
  'label',
  'manualOverride',
  'path',
  'recomputePending',
  'reviewCount',
  'reviewId',
  'reviewedAtIso',
  'sampleId',
  'spotChecked',
  'unitId',
]);

const AUDIT_FLAG_KEYS: ReadonlySet<string> = new Set(['category', 'code', 'label']);

function hasExactKeySet(obj: Record<string, unknown>, expected: ReadonlySet<string>): boolean {
  const keys = Object.keys(obj);
  if (keys.length !== expected.size) return false;
  return keys.every((k) => expected.has(k));
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isNullableString(v: unknown): v is string | null {
  return v === null || typeof v === 'string';
}

function isValidDecision(v: unknown): v is RunSampleItem['decision'] {
  return v === 'pending' || v === 'approved' || v === 'needs_revision' || v === 'rejected';
}

function isValidCalibrationStatus(v: unknown): v is ContactSheetAuditSampleV1['calibrationStatus'] {
  return v === 'measured' || v === 'bound' || v === 'refused' || v === 'not_needed';
}

/**
 * Verifies closed schema, blinding/redaction invariants, summary parity, and SHA-256 integrity
 * digest of an `osi.contact-sheet-audit/1` payload or JSON string.
 */
export function verifyContactSheetAudit(auditOrJson: ContactSheetAuditV1 | string): boolean {
  let doc: unknown = auditOrJson;
  if (typeof auditOrJson === 'string') {
    try {
      doc = JSON.parse(auditOrJson);
    } catch {
      return false;
    }
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return false;
  if (hasOwnProtoKey(doc)) return false;
  const record = doc as Record<string, unknown>;
  if (!hasExactKeySet(record, AUDIT_TOP_LEVEL_KEYS)) return false;
  if (record.schema !== 'osi.contact-sheet-audit/1') return false;

  if (
    typeof record.blinded !== 'boolean' ||
    typeof record.clinicalStrictOffline !== 'boolean' ||
    typeof record.qcComplete !== 'boolean' ||
    typeof record.redactedFilePaths !== 'boolean' ||
    typeof record.referenceChecked !== 'boolean'
  ) {
    return false;
  }
  if (
    record.privacyTier !== 'summary_only' &&
    record.privacyTier !== 'strict_offline' &&
    record.privacyTier !== 'open_local_default'
  ) {
    return false;
  }
  if (record.studyState !== 'EXPLORATORY' && record.studyState !== 'LOCKED' && record.studyState !== 'UNBLINDED') {
    return false;
  }
  if (
    typeof record.runId !== 'string' ||
    record.runId.length === 0 ||
    typeof record.studioSlug !== 'string' ||
    record.studioSlug.length === 0 ||
    typeof record.title !== 'string' ||
    record.title.length === 0
  ) {
    return false;
  }
  if (
    normalizeIsoTimestamp(record.createdAtIso) === null ||
    normalizeIsoTimestamp(record.lastRecordedAtIso) === null
  ) {
    return false;
  }

  // Top-level privacy/blinding consistency
  if (record.clinicalStrictOffline && (record.privacyTier !== 'strict_offline' || !record.redactedFilePaths)) {
    return false;
  }
  if ((record.blinded || record.privacyTier !== 'open_local_default') && !record.redactedFilePaths) {
    return false;
  }
  if (!record.redactedFilePaths && (record.blinded || record.clinicalStrictOffline || record.privacyTier !== 'open_local_default')) {
    return false;
  }

  if (!Array.isArray(record.samples)) return false;
  if (typeof record.summary !== 'object' || record.summary === null || Array.isArray(record.summary)) return false;
  const summary = record.summary as Record<string, unknown>;
  if (!hasExactKeySet(summary, AUDIT_SUMMARY_KEYS)) return false;
  for (const key of AUDIT_SUMMARY_KEYS) {
    if (key === 'confirmedBiologicalUnits') {
      if (summary[key] !== null && !isNonNegInt(summary[key])) return false;
    } else if (!isNonNegInt(summary[key])) {
      return false;
    }
  }

  let approvedCount = 0;
  let flaggedCount = 0;
  let excludedCount = 0;
  let pendingCount = 0;
  let openTriageCount = 0;
  let technicalFlaggedSamples = 0;
  let biologicalOutlierSamples = 0;
  let spotChecksConfirmed = 0;

  for (const rawSample of record.samples) {
    if (typeof rawSample !== 'object' || rawSample === null || Array.isArray(rawSample)) return false;
    const s = rawSample as Record<string, unknown>;
    if (!hasExactKeySet(s, AUDIT_SAMPLE_KEYS)) return false;

    if (
      !isNullableString(s.artifactId) ||
      !isNullableString(s.artifactSha256) ||
      (s.blindedAtReview !== null && typeof s.blindedAtReview !== 'boolean') ||
      !isValidCalibrationStatus(s.calibrationStatus) ||
      !isNullableString(s.condition) ||
      !isValidDecision(s.decision) ||
      !isNullableString(s.decisionReason) ||
      !isNullableString(s.fileName) ||
      !Array.isArray(s.flags) ||
      typeof s.label !== 'string' ||
      s.label.length === 0 ||
      typeof s.manualOverride !== 'boolean' ||
      !isNullableString(s.path) ||
      typeof s.recomputePending !== 'boolean' ||
      !isNonNegInt(s.reviewCount) ||
      !isNullableString(s.reviewId) ||
      (s.reviewedAtIso !== null && normalizeIsoTimestamp(s.reviewedAtIso) === null) ||
      !isNullableString(s.sampleId) ||
      typeof s.spotChecked !== 'boolean' ||
      !isNullableString(s.unitId)
    ) {
      return false;
    }
    if (s.artifactSha256 !== null && !/^[0-9a-f]{64}$/.test(s.artifactSha256)) return false;

    // Blinding & redaction invariants per sample
    if (record.blinded) {
      if (
        s.fileName !== null ||
        s.path !== null ||
        s.sampleId !== null ||
        s.artifactId !== null ||
        s.artifactSha256 !== null ||
        s.condition !== null ||
        s.unitId !== null
      ) {
        return false;
      }
    }
    if (record.clinicalStrictOffline || record.privacyTier === 'strict_offline') {
      if (s.fileName !== null || s.path !== null || s.unitId !== null) return false;
    } else if (record.privacyTier !== 'open_local_default' || record.redactedFilePaths) {
      if (s.fileName !== null || s.path !== null) return false;
    }

    let hasTech = false;
    let hasBio = false;
    for (const rawFlag of s.flags) {
      if (typeof rawFlag !== 'object' || rawFlag === null || Array.isArray(rawFlag)) return false;
      const f = rawFlag as Record<string, unknown>;
      if (!hasExactKeySet(f, AUDIT_FLAG_KEYS)) return false;
      if (f.category !== 'technical' && f.category !== 'biological_outlier') return false;
      if (typeof f.code !== 'string' || f.code.length === 0 || typeof f.label !== 'string' || f.label.length === 0) {
        return false;
      }
      if (f.category === 'technical') hasTech = true;
      if (f.category === 'biological_outlier') hasBio = true;
    }

    if (s.decision === 'approved') approvedCount += 1;
    else if (s.decision === 'needs_revision') flaggedCount += 1;
    else if (s.decision === 'rejected') excludedCount += 1;
    else pendingCount += 1;

    const sampleNeedsTriage = s.flags.length > 0 || s.decision === 'needs_revision' || s.recomputePending;
    const sampleDecided = s.decision === 'approved' || s.decision === 'rejected';
    if (sampleNeedsTriage && !sampleDecided) openTriageCount += 1;
    if (hasTech) technicalFlaggedSamples += 1;
    if (hasBio) biologicalOutlierSamples += 1;
    if (s.spotChecked) spotChecksConfirmed += 1;
  }

  // Exact summary count parity
  if (
    summary.totalSamples !== record.samples.length ||
    summary.approvedCount !== approvedCount ||
    summary.flaggedCount !== flaggedCount ||
    summary.excludedCount !== excludedCount ||
    summary.pendingCount !== pendingCount ||
    summary.decidedCount !== approvedCount + excludedCount ||
    summary.openTriageCount !== openTriageCount ||
    summary.technicalFlaggedSamples !== technicalFlaggedSamples ||
    summary.biologicalOutlierSamples !== biologicalOutlierSamples ||
    summary.spotChecksConfirmed !== spotChecksConfirmed
  ) {
    return false;
  }

  const digest = record.integritySha256;
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return false;
  const { integritySha256: _omitted, ...unsigned } = record;
  return sha256Hex(canonicalJson(unsigned)) === digest;
}

// ---- Example runs (preview and demo mode only) ------------------------------------------------------

type SampleSeed = Partial<RunSampleItem> & { fileName: string; metrics: SampleMetric[] };

function exampleItems(prefix: string, folder: string, seeds: readonly SampleSeed[]): RunSampleItem[] {
  return seeds.map((seed, i) => {
    const n = String(i + 1).padStart(2, '0');
    return {
      sampleId: `S${n}`,
      artifactId: `${prefix}_${n}`,
      path: `${folder}/${seed.fileName}`,
      sizeBytes: 18_000_000 + i * 310_000,
      sha256: sha256Hex(`${prefix}/${seed.fileName}`),
      clinical: false,
      calibration: null,
      flags: [],
      params: {},
      manualOverride: false,
      decision: 'pending',
      decisionReason: null,
      recomputePending: false,
      thumbnailDataUrl: null,
      ...seed,
    };
  });
}

function exampleRun(
  fields: Pick<HubRun, 'runId' | 'title' | 'studioSlug' | 'createdAtIso' | 'items' | 'design'> & Partial<HubRun>,
): HubRun {
  return {
    source: 'sample',
    studyState: 'EXPLORATORY',
    privacyTier: 'summary_only',
    clinicalStrictOffline: false,
    blinded: true,
    blindSeed: seedFrom(fields.runId),
    referenceChecked: false,
    spotCheckIds: null,
    confirmedSpotCheckIds: [],
    qcComplete: false,
    ledgerEvents: [],
    reviews: [],
    palette: 'okabe-ito',
    ...fields,
  };
}

function flowExample(): HubRun {
  // Six donors, each measured resting and stimulated: donor is crossed with condition.
  const rows: Array<[events: number, cd69: number, mfi: number, dead: number]> = [
    [48210, 4.1, 612, 5.2],
    [51877, 61.4, 8420, 6.8],
    [46002, 3.6, 588, 4.9],
    [2140, 57.9, 7980, 7.7],
    [50315, 5.0, 640, 5.5],
    [49120, 66.2, 31250, 7.1],
    [47733, 4.4, 601, 6.1],
    [45980, 59.8, 8105, 8.0],
    [1885, 3.9, 597, 5.8],
    [52410, 63.0, 8733, 6.3],
    [48855, 4.7, 633, 5.0],
    [50102, 60.7, 8290, 7.4],
  ];
  const items = exampleItems(
    'art_tcell',
    'Raw/tcell_activation',
    rows.map(([events, cd69, mfi, dead], i) => {
      const donor = Math.floor(i / 2) + 1;
      const seed: SampleSeed = {
        fileName: `donor${donor}_${i % 2 === 0 ? 'unstimulated' : 'antiCD3CD28'}.fcs`,
        metrics: [
          { key: 'events', label: 'Events', value: events, unit: '' },
          { key: 'cd69_pos', label: 'CD69+ of CD3+', value: cd69, unit: '%' },
          { key: 'cd69_mfi', label: 'CD69 MFI', value: mfi, unit: '' },
          { key: 'dead', label: 'Dead cells', value: dead, unit: '%' },
        ],
        params: { cd69PositiveThreshold: 1200, lymphocyteGateFscMin: 45000 },
      };
      if (events < 5000) seed.flags = [makeFlag('low_event_count', `${events} events, below the 5000 minimum.`)];
      if (mfi > 20000) seed.flags = [makeFlag('extreme_mfi_shift', 'CD69 MFI is far above the other samples.')];
      if (i === 7) {
        seed.manualOverride = true;
        seed.params = { cd69PositiveThreshold: 1550, lymphocyteGateFscMin: 45000 };
      }
      return seed;
    }),
  );
  return exampleRun({
    runId: 'run_example_tcell',
    title: 'T-cell activation, CD69',
    studioSlug: 'flowcyto',
    createdAtIso: '2026-12-22T09:12:00.000Z',
    items,
    design: {
      schemaVersion: 'design.v1',
      experimentalUnit: 'donor',
      unitVsCondition: 'crossed',
      source: 'inferred_from_filename',
      samples: items.map((item, i) => ({
        sampleId: item.sampleId,
        unitId: `donor${Math.floor(i / 2) + 1}`,
        condition: i % 2 === 0 ? 'Unstimulated' : 'Anti-CD3/CD28',
        role: i % 2 === 0 ? 'control_baseline' : 'test',
      })),
    },
    ledgerEvents: chainLedgerEvents([
      {
        timestampIso: '2026-12-22T09:13:10.000Z',
        stepId: 'event_qc',
        op: 'flowcyto.qc/1',
        engine: 'flowcyto',
        engineVersion: '0.1.13',
        status: 'executed',
        studyState: 'EXPLORATORY',
        description: 'Events were checked for flow-rate and signal drift',
        params: { minGoodFraction: 0.8, checkMargins: true },
        inputs: { filePath: 'inputs.files' },
        outputs: { table: 'osi.table/1' },
        foreach: 'files',
      },
      {
        timestampIso: '2026-12-22T09:15:42.000Z',
        stepId: 'apply_gates',
        op: 'flowcyto.apply_template/1',
        engine: 'flowcyto',
        engineVersion: '0.1.13',
        status: 'executed',
        studyState: 'EXPLORATORY',
        description: 'One gating template was applied to every sample',
        params: { templateId: 'tcell-cd69' },
        inputs: { filePath: 'inputs.files' },
        outputs: { table: 'osi.table/1' },
        foreach: 'files',
      },
      {
        timestampIso: '2026-12-22T09:16:20.000Z',
        stepId: 'compare_groups',
        op: 'sigcurve.run_hypothesis_test/1',
        engine: 'sigcurve',
        engineVersion: '0.3.2',
        status: 'refused',
        studyState: 'EXPLORATORY',
        description: 'Groups were compared with a paired t-test',
        params: { kind: 'two_sample_test', method: 'paired_t' },
        inputs: { sourceId: 'apply_gates.table' },
        outputs: { table: 'osi.table/1' },
      },
      {
        timestampIso: '2026-12-22T09:17:05.000Z',
        stepId: 'summarise',
        op: 'sigcurve.run_descriptive/1',
        engine: 'sigcurve',
        engineVersion: '0.3.2',
        status: 'executed',
        studyState: 'EXPLORATORY',
        description: 'Per-sample frequencies were summarised',
        params: { ciLevel: 0.95 },
        inputs: { sourceId: 'apply_gates.table' },
        outputs: { table: 'osi.table/1' },
      },
    ]),
  });
}

function histologyExample(): HubRun {
  const scales: CalibrationInfo[] = [
    { status: 'measured', umPerPx: 0.5022 },
    { status: 'measured', umPerPx: 0.5022 },
    { status: 'measured', umPerPx: 0.5022 },
    { status: 'bound', umPerPx: 0.5 },
    { status: 'measured', umPerPx: 0.5022 },
    { status: 'refused', umPerPx: null },
  ];
  const positive = [18.2, 41.7, 16.9, 39.5, 19.8, 44.1];
  const area = [3120, 6890, 2980, 6410, 3305, null];
  const items = exampleItems(
    'art_liver',
    'Raw/liver_ihc',
    scales.map((calibration, i) => ({
      fileName: `slide_mouse${i + 1}.svs`,
      clinical: true,
      calibration,
      metrics: [
        { key: 'positive', label: 'Stain-positive area', value: positive[i]!, unit: '%' },
        { key: 'roi_area', label: 'Mean ROI area', value: area[i]!, unit: 'µm²', requiresCalibration: true },
      ],
      params: { stainThreshold: 0.35, minObjectAreaPx: 40 },
      flags:
        calibration.status === 'refused'
          ? [makeFlag('uncalibrated_scale', 'The file has no pixel size. Areas in µm² are withheld.')]
          : [],
    })),
  );
  return exampleRun({
    runId: 'run_example_liver',
    title: 'Liver IHC, positive area',
    studioSlug: 'pixelogy',
    createdAtIso: '2026-12-21T15:40:00.000Z',
    privacyTier: 'strict_offline',
    clinicalStrictOffline: true,
    items,
    design: {
      schemaVersion: 'design.v1',
      experimentalUnit: 'mouse',
      unitVsCondition: 'nested',
      source: 'user_confirmed',
      samples: items.map((item, i) => ({
        sampleId: item.sampleId,
        unitId: `mouse${i + 1}`,
        condition: i % 2 === 0 ? 'Chow diet' : 'High-fat diet',
        role: i % 2 === 0 ? 'control_baseline' : 'test',
      })),
    },
    ledgerEvents: chainLedgerEvents([
      {
        timestampIso: '2026-12-21T15:44:00.000Z',
        stepId: 'stain_area',
        op: 'pixelogy.pathology_analyze/1',
        engine: 'pixelogy',
        engineVersion: '0.2.0',
        status: 'executed',
        studyState: 'EXPLORATORY',
        description: 'Stain-positive area was measured in each region of interest',
        params: { assay: 'ihc' },
        inputs: { filePath: 'inputs.files' },
        outputs: { table: 'osi.table/1' },
        foreach: 'files',
      },
      {
        timestampIso: '2026-12-21T15:46:30.000Z',
        stepId: 'summarise',
        op: 'sigcurve.run_descriptive/1',
        engine: 'sigcurve',
        engineVersion: '0.3.2',
        status: 'failed',
        studyState: 'EXPLORATORY',
        description: 'Per-animal areas were summarised',
        params: { ciLevel: 0.95 },
        inputs: { sourceId: 'stain_area.table' },
        outputs: { table: 'osi.table/1' },
      },
    ]),
  });
}

function viabilityExample(): HubRun {
  const viability = [94.1, 71.8, 93.2, 69.5, 95.0, 73.3];
  const items = exampleItems(
    'art_viab',
    'Raw/viability',
    viability.map((value, i) => ({
      fileName: `count_${i + 1}.tif`,
      calibration: { status: 'measured' as const, umPerPx: 0.645 },
      metrics: [
        { key: 'viability', label: 'Viability', value, unit: '%' },
        { key: 'cells', label: 'Cells counted', value: 412 + i * 17, unit: '' },
      ],
      params: { minDiameterUm: 7 },
    })),
  );
  const open = exampleRun({
    runId: 'run_example_viability',
    title: 'Drug toxicity, viability counts',
    studioSlug: 'cytocount',
    createdAtIso: '2026-12-19T11:05:00.000Z',
    referenceChecked: true,
    items,
    design: {
      schemaVersion: 'design.v1',
      experimentalUnit: 'culture',
      unitVsCondition: 'nested',
      source: 'user_confirmed',
      samples: items.map((item, i) => ({
        sampleId: item.sampleId,
        unitId: `culture${i + 1}`,
        condition: i % 2 === 0 ? 'Vehicle' : 'Drug 1 µM',
        role: i % 2 === 0 ? 'control_treatment' : 'test',
      })),
    },
    ledgerEvents: chainLedgerEvents([
      {
        timestampIso: '2026-12-19T11:09:00.000Z',
        stepId: 'count_cells',
        op: 'cytocount.analyze_slide/1',
        engine: 'cytocount',
        engineVersion: '2.5.0',
        status: 'executed',
        studyState: 'EXPLORATORY',
        description: 'Live and dead cells were counted',
        params: { viability_available: true },
        inputs: { image_path: 'inputs.files' },
        outputs: { table: 'osi.table/1' },
        foreach: 'files',
      },
    ]),
  });
  // Walk the real workflow, so this run cannot be in a state the UI would refuse.
  const drawn = drawSpotChecks(open);
  return unblindRun(completeQc((drawn.spotCheckIds ?? []).reduce(confirmSpotCheck, drawn)));
}

/** Example data. Show it only in preview or demo mode, never in place of a failed native call. */
export const SAMPLE_RECENT_RUNS: readonly HubRun[] = [flowExample(), histologyExample(), viabilityExample()];
