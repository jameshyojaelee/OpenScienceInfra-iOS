import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Check,
  CheckCircle2,
  Copy,
  Dna,
  Grid3X3,
  LayoutGrid,
  Play,
  Ruler,
  Table as TableIcon,
  Terminal,
  X,
} from 'lucide-react';

/** Canonical Okabe-Ito colorblind-safe palette (control always `#9E9E9E`). */
export const OKABE_ITO_PALETTE = {
  orange: '#E69F00',
  skyBlue: '#56B4E9',
  bluishGreen: '#009E73',
  yellow: '#F0E442',
  blue: '#0072B2',
  vermillion: '#D55E00',
  reddishPurple: '#CC79A7',
  black: '#000000',
  control: '#9E9E9E',
} as const;

export type OsiWidgetKind = 'plate-map' | 'image-roi-lanes' | 'sequence-editor';

export type PlateWellRole = 'Control' | 'Sample' | 'Standard' | 'Blank';

export const PLATE_WELL_COLORS: Readonly<Record<PlateWellRole, string>> = {
  Control: OKABE_ITO_PALETTE.control, // #9E9E9E
  Sample: OKABE_ITO_PALETTE.blue, // #0072B2
  Standard: OKABE_ITO_PALETTE.orange, // #E69F00
  Blank: OKABE_ITO_PALETTE.skyBlue, // #56B4E9
};

export const PLATE_ROWS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const;
export const PLATE_COLS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

export type PlateMapValue = Record<string, PlateWellRole>;

export type SpatialCalibrationStatus = 'measured' | 'bound' | 'refused';

export interface SpatialCalibrationState {
  status: SpatialCalibrationStatus;
  /** Canonical spatial scale in µm/px. NEVER defaults missing scale to 1.0. */
  um_per_px: number | null;
  boundMinUmPerPx?: number | null;
  boundMaxUmPerPx?: number | null;
  note?: string;
}

export interface GelLaneRoi {
  id: string;
  label: string;
  xStartPx: number;
  xEndPx: number;
  yStartPx: number;
  yEndPx: number;
}

export interface ImageRoiLanesValue {
  calibration: SpatialCalibrationState;
  lanes: GelLaneRoi[];
}

export interface AutoUiPropertySchema {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  title?: string;
  description?: string;
  enum?: readonly string[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  items?: { type: 'string' | 'number' | 'integer' };
  'x-osi-widget'?: OsiWidgetKind;
  'x-osi-alphabet'?: 'dna' | 'rna' | 'protein';
}

export interface AutoUiSchemaSpec {
  type: 'object';
  additionalProperties: false;
  required?: readonly string[];
  properties: Record<string, AutoUiPropertySchema>;
}

export interface AutoUiCapabilitySpec {
  id: string;
  tool: string;
  title: string;
  description: string;
  effect: 'read' | 'compute' | 'write' | 'egress';
  batchMode: 'per_file' | 'pooled' | 'single';
  inputSchema: AutoUiSchemaSpec;
}

export interface AutoUiPackSpec {
  schemaVersion: 'osi-app.v2';
  id: string;
  name: string;
  version: string;
  discipline: 'biology' | 'chemistry' | 'analysis';
  runtime: 'uv-python' | 'cli' | 'mcp-stdio';
  privacyFloor: 'summary_only' | 'strict_offline' | 'open_local_default';
  accentHex: string;
  capabilities: readonly AutoUiCapabilitySpec[];
}

export interface AutoUiValidationError {
  field: string;
  message: string;
}

/** What a pack returned from a real run. The renderer never makes one up. */
export interface AutoUiRunResult {
  packId: string;
  capabilityId: string;
  status: 'ok' | 'qc_flagged' | 'failed';
  privacyMode: 'summary_only' | 'strict_offline' | 'open_local_default';
  calibration?: SpatialCalibrationState;
  summary: string;
  table: {
    columns: string[];
    rows: Array<Record<string, string | number | null>>;
  };
  figure: {
    title: string;
    subtitle?: string;
    palette: 'okabe-ito';
    series: Array<{ label: string; value: number; color: string; unit?: string }>;
  };
  contactSheetItems: Array<{
    id: string;
    label: string;
    /** Descriptive text, shown as is. */
    metric: string;
    /** The measured number, when the item has one. Leave it out rather than guess. */
    numericValue?: number | null;
    unit?: string;
    status: 'pass' | 'flag' | 'refused';
    color: string;
  }>;
}

/** Built-in real pack schemas for `lab-skills` v0.1.0. */
export const AUTO_UI_PACKS: readonly AutoUiPackSpec[] = [
  {
    schemaVersion: 'osi-app.v2',
    id: 'lab-skills',
    name: 'Lab Skills',
    version: '0.1.0',
    discipline: 'analysis',
    runtime: 'uv-python',
    privacyFloor: 'summary_only',
    accentHex: OKABE_ITO_PALETTE.blue,
    capabilities: [
      {
        id: 'qpcr-quant',
        tool: 'qpcr_quant',
        title: 'qPCR Absolute Quantification',
        description:
          'QuantStudio qPCR standard-curve quantification with melt QC, dilution checks, and 96-well plate assignment.',
        effect: 'compute',
        batchMode: 'single',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['config', 'plate_map'],
          properties: {
            config: {
              type: 'string',
              title: 'Config YAML path',
              description: 'Path inside ~/OSI-Vault (e.g., Stats/qpcr_config.yaml)',
              minLength: 1,
              default: 'Stats/qpcr_config.yaml',
            },
            export: {
              type: 'string',
              title: 'QuantStudio export path',
              description: 'Optional QuantStudio CSV/XLSX export path',
              default: 'Raw/quantstudio_run01.csv',
            },
            plate_map: {
              type: 'object',
              title: '96-Well Plate Assignment',
              description: 'Paint wells as Control, Sample, Standard, or Blank (Okabe-Ito color-coded).',
              'x-osi-widget': 'plate-map',
            },
            dilution_factor: {
              type: 'number',
              title: 'Serial dilution factor',
              minimum: 1,
              maximum: 1000,
              default: 10,
            },
            no_plots: {
              type: 'boolean',
              title: 'Skip plot generation (--no-plots)',
              default: false,
            },
          },
        },
      },
      {
        id: 'gel-quant',
        tool: 'gel_quant',
        title: 'Gel / Blot Band Quantification',
        description:
          'Quantify PAGE/agarose gel bands and absolute pmol while preserving clipped saturation bounds and explicit um_per_px calibration.',
        effect: 'compute',
        batchMode: 'per_file',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['config', 'roi_lanes'],
          properties: {
            config: {
              type: 'string',
              title: 'Gel config YAML',
              minLength: 1,
              default: 'Stats/gel_quant.yaml',
            },
            image: {
              type: 'string',
              title: 'Raw 16-bit TIFF image path',
              default: 'Raw/page_gel_01.tif',
            },
            roi_lanes: {
              type: 'object',
              title: 'Lane ROIs & Spatial Calibration (um_per_px)',
              description: 'Define gel lanes and explicit spatial scale status (never defaults missing scale to 1.0).',
              'x-osi-widget': 'image-roi-lanes',
            },
            no_plots: {
              type: 'boolean',
              title: 'Skip figure export',
              default: false,
            },
          },
        },
      },
      {
        id: 'tapestation-qc',
        tool: 'tapestation_qc',
        title: 'TapeStation Library QC',
        description:
          'Analyze Agilent TapeStation per-well CSV export; blocks sample attribution unless confirmed sample sheet is provided.',
        effect: 'compute',
        batchMode: 'single',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['path', 'sheet'],
          properties: {
            path: {
              type: 'string',
              title: 'TapeStation CSV path',
              minLength: 1,
              default: 'Raw/tapestation_D1000.csv',
            },
            sheet: {
              type: 'string',
              title: 'Confirmed sample sheet CSV',
              minLength: 1,
              default: 'Stats/sample_sheet_confirmed.csv',
            },
            region: {
              type: 'string',
              title: 'Region window (bp)',
              enum: ['150-600', '200-1000', '50-5000'],
              default: '200-1000',
            },
            below: {
              type: 'integer',
              title: 'Adapter-dimer cutoff (bp)',
              minimum: 20,
              maximum: 500,
              default: 150,
            },
            no_plots: {
              type: 'boolean',
              title: 'Skip plot export',
              default: false,
            },
          },
        },
      },
      {
        id: 'cell-count',
        tool: 'cell_count',
        title: 'Countess 3 / 3 FL Cell Count',
        description:
          'Analyze Countess 3 / 3 FL CSV and Cloud.json exports with Wilson 95% CIs and seeding volume calculations.',
        effect: 'compute',
        batchMode: 'pooled',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['paths'],
          properties: {
            paths: {
              type: 'array',
              title: 'Input CSV / Cloud.json paths',
              items: { type: 'string' },
              default: ['Raw/countess_rep1.csv', 'Raw/countess_rep2.csv'],
            },
            group_regex: {
              type: 'string',
              title: 'Condition regex',
              default: '^(CTRL|KO|TRT)_',
            },
            seed_cells: {
              type: 'integer',
              title: 'Target cells per well to seed',
              minimum: 100,
              maximum: 10_000_000,
              default: 50_000,
            },
            no_plots: {
              type: 'boolean',
              title: 'Skip plot export',
              default: false,
            },
          },
        },
      },
    ],
  },
];

/** Strip FASTA header lines (`>...`) and whitespace, returning uppercase sequence. */
export function stripFastaHeaders(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('>'))
    .join('')
    .replace(/\s+/g, '')
    .toUpperCase();
}

export interface SequenceStats {
  cleaned: string;
  length: number;
  gcPercent: number | null;
  invalidChars: string[];
  hasFastaHeader: boolean;
}

const ALPHABET_REGEX: Readonly<Record<'dna' | 'rna' | 'protein', RegExp>> = {
  dna: /^[ACGTN]*$/,
  rna: /^[ACGUN]*$/,
  protein: /^[ACDEFGHIKLMNPQRSTVWY*X]*$/,
};

/** Analyze raw sequence input for length, GC%, FASTA headers, and invalid characters. */
export function analyzeSequence(
  raw: string,
  alphabet: 'dna' | 'rna' | 'protein' = 'rna',
): SequenceStats {
  const hasFastaHeader = /^\s*>/m.test(raw);
  const cleaned = stripFastaHeaders(raw);
  const length = cleaned.length;
  const allowedRe = ALPHABET_REGEX[alphabet];
  const invalidSet = new Set<string>();
  for (const ch of cleaned) {
    if (!allowedRe.test(ch)) {
      invalidSet.add(ch);
    }
  }

  let gcPercent: number | null = null;
  if (alphabet !== 'protein' && length > 0) {
    let gc = 0;
    let validBases = 0;
    for (const ch of cleaned) {
      if (ch === 'G' || ch === 'C') {
        gc += 1;
        validBases += 1;
      } else if (ch === 'A' || ch === 'T' || ch === 'U') {
        validBases += 1;
      }
    }
    gcPercent = validBases > 0 ? Number(((gc / validBases) * 100).toFixed(1)) : 0;
  }

  return {
    cleaned,
    length,
    gcPercent,
    invalidChars: Array.from(invalidSet),
    hasFastaHeader,
  };
}

/** Resolve which domain widget (if any) a JSON Schema property should render. */
export function resolveWidgetKind(
  key: string,
  prop: AutoUiPropertySchema,
): OsiWidgetKind | null {
  if (prop['x-osi-widget']) return prop['x-osi-widget'];
  const lower = key.toLowerCase();
  if (lower.includes('plate_map') || lower.includes('platemap')) return 'plate-map';
  if (lower.includes('roi_lanes') || lower.includes('gel_lanes')) return 'image-roi-lanes';
  if (lower === 'sequence' || lower.endsWith('_sequence') || lower.includes('fasta_seq')) {
    return 'sequence-editor';
  }
  return null;
}

/** Create deterministic initial form values from a JSON Schema without defaulting `um_per_px` to `1.0`. */
export function buildInitialFormState(schema: AutoUiSchemaSpec): Record<string, unknown> {
  const state: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(schema.properties)) {
    const widget = resolveWidgetKind(key, prop);
    if (widget === 'plate-map') {
      state[key] = {
        A1: 'Control',
        A2: 'Control',
        B1: 'Standard',
        B2: 'Standard',
        C1: 'Sample',
        C2: 'Sample',
        H12: 'Blank',
      } satisfies PlateMapValue;
      continue;
    }
    if (widget === 'image-roi-lanes') {
      state[key] = {
        calibration: {
          status: 'refused',
          um_per_px: null,
          note: 'Uncalibrated image: provide measured um_per_px or explicit bound.',
        },
        lanes: [
          { id: 'L1', label: 'Ladder', xStartPx: 20, xEndPx: 70, yStartPx: 40, yEndPx: 420 },
          { id: 'L2', label: 'Control', xStartPx: 90, xEndPx: 140, yStartPx: 40, yEndPx: 420 },
          { id: 'L3', label: 'Sample 1', xStartPx: 160, xEndPx: 210, yStartPx: 40, yEndPx: 420 },
        ],
      } satisfies ImageRoiLanesValue;
      continue;
    }
    if (prop.default !== undefined) {
      state[key] = Array.isArray(prop.default) ? [...prop.default] : prop.default;
      continue;
    }
    if (prop.type === 'boolean') state[key] = false;
    else if (prop.type === 'array') state[key] = [];
    else if (prop.type === 'number' || prop.type === 'integer') state[key] = '';
    else if (prop.enum && prop.enum.length > 0) state[key] = prop.enum[0];
    else state[key] = '';
  }
  return state;
}

const VALID_PLATE_WELL_RE = /^[A-H](?:[1-9]|1[0-2])$/;
const VALID_PLATE_ROLES: ReadonlySet<string> = new Set(['Control', 'Sample', 'Standard', 'Blank']);
const SAFE_CLI_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function safeHexColor(candidate: unknown, fallback: string): string {
  if (typeof candidate !== 'string') return fallback;
  const trimmed = candidate.trim();
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(trimmed) ? trimmed : fallback;
}

/**
 * Strict closed-schema validator (`additionalProperties: false`, required fields, types,
 * numeric bounds, enums, and spatial calibration invariants).
 */
export function validateAutoUiPayload(
  schema: AutoUiSchemaSpec,
  values: Record<string, unknown>,
): AutoUiValidationError[] {
  const errors: AutoUiValidationError[] = [];
  const allowedKeys = new Set(Object.keys(schema.properties));

  if (schema.additionalProperties === false) {
    for (const key of Object.keys(values)) {
      if (!allowedKeys.has(key)) {
        errors.push({
          field: key,
          message: `Unknown property "${key}" is disallowed by closed schema (additionalProperties: false).`,
        });
      }
    }
  }

  const requiredSet = new Set(schema.required ?? []);

  for (const [key, prop] of Object.entries(schema.properties)) {
    const val = values[key];
    const isRequired = requiredSet.has(key);
    const widget = resolveWidgetKind(key, prop);

    if (widget === 'plate-map') {
      if (val === undefined || val === null) {
        if (isRequired) {
          errors.push({ field: key, message: `${prop.title ?? key} requires at least one assigned well.` });
        }
        continue;
      }
      if (typeof val !== 'object' || Array.isArray(val)) {
        errors.push({ field: key, message: `${prop.title ?? key} must be a 96-well plate map object.` });
        continue;
      }
      const entries = Object.entries(val as Record<string, unknown>);
      if (isRequired && entries.length === 0) {
        errors.push({ field: key, message: `${prop.title ?? key} requires at least one assigned well.` });
      }
      for (const [wellId, role] of entries) {
        if (!VALID_PLATE_WELL_RE.test(wellId)) {
          errors.push({ field: key, message: `Invalid 96-well coordinate "${wellId}" (expected A1–H12).` });
          break;
        }
        if (typeof role !== 'string' || !VALID_PLATE_ROLES.has(role)) {
          errors.push({
            field: key,
            message: `Invalid well role for ${wellId} (expected Control, Sample, Standard, or Blank).`,
          });
          break;
        }
      }
      continue;
    }

    if (widget === 'image-roi-lanes') {
      if (val === undefined || val === null) {
        if (isRequired) {
          errors.push({ field: key, message: `${prop.title ?? key} is required.` });
        }
        continue;
      }
      if (typeof val !== 'object' || Array.isArray(val)) {
        errors.push({ field: key, message: `${prop.title ?? key} must be a lane ROI object.` });
        continue;
      }
      const roi = val as ImageRoiLanesValue;
      if (!roi.calibration || typeof roi.calibration !== 'object') {
        errors.push({ field: key, message: `${prop.title ?? key} requires spatial calibration metadata.` });
        continue;
      }
      if (!Array.isArray(roi.lanes) || roi.lanes.length === 0) {
        errors.push({ field: key, message: 'Define at least one gel/blot lane ROI.' });
      } else {
        for (const lane of roi.lanes) {
          const validCoords =
            lane &&
            typeof lane === 'object' &&
            typeof lane.id === 'string' &&
            lane.id.trim().length > 0 &&
            typeof lane.label === 'string' &&
            lane.label.trim().length > 0 &&
            typeof lane.xStartPx === 'number' &&
            typeof lane.xEndPx === 'number' &&
            typeof lane.yStartPx === 'number' &&
            typeof lane.yEndPx === 'number' &&
            Number.isFinite(lane.xStartPx) &&
            Number.isFinite(lane.xEndPx) &&
            Number.isFinite(lane.yStartPx) &&
            Number.isFinite(lane.yEndPx) &&
            lane.xStartPx >= 0 &&
            lane.yStartPx >= 0 &&
            lane.xEndPx > lane.xStartPx &&
            lane.yEndPx > lane.yStartPx;
          if (!validCoords) {
            errors.push({
              field: key,
              message: 'Each lane ROI requires non-empty id/label and finite pixel bounds (0 <= start < end).',
            });
            break;
          }
        }
      }
      if (!['measured', 'bound'].includes(roi.calibration.status)) {
        errors.push({
          field: key,
          message:
            'Spatial calibration is refused, so lane sizes have no physical scale. Enter a measured um_per_px or min and max bounds.',
        });
      }
      if (
        roi.calibration.status === 'measured' &&
        (roi.calibration.um_per_px === null ||
          typeof roi.calibration.um_per_px !== 'number' ||
          !Number.isFinite(roi.calibration.um_per_px) ||
          roi.calibration.um_per_px <= 0)
      ) {
        errors.push({
          field: key,
          message: 'Measured spatial calibration requires a positive um_per_px value (never defaulted to 1.0).',
        });
      }
      if (
        roi.calibration.status === 'bound' &&
        (roi.calibration.boundMinUmPerPx == null ||
          roi.calibration.boundMaxUmPerPx == null ||
          typeof roi.calibration.boundMinUmPerPx !== 'number' ||
          typeof roi.calibration.boundMaxUmPerPx !== 'number' ||
          !Number.isFinite(roi.calibration.boundMinUmPerPx) ||
          !Number.isFinite(roi.calibration.boundMaxUmPerPx) ||
          roi.calibration.boundMinUmPerPx <= 0 ||
          roi.calibration.boundMaxUmPerPx <= roi.calibration.boundMinUmPerPx)
      ) {
        errors.push({
          field: key,
          message: 'Bound spatial calibration requires positive um_per_px bounds with min < max.',
        });
      }
      continue;
    }

    if (prop.type === 'string') {
      if (val !== undefined && val !== null && typeof val !== 'string') {
        errors.push({ field: key, message: `${prop.title ?? key} must be a string.` });
        continue;
      }
      const str = typeof val === 'string' ? val.trim() : '';
      if (isRequired && str.length === 0) {
        errors.push({ field: key, message: `${prop.title ?? key} is required.` });
        continue;
      }
      if (str.length > 0 && prop.minLength && str.length < prop.minLength) {
        errors.push({
          field: key,
          message: `${prop.title ?? key} must be at least ${prop.minLength} characters.`,
        });
      }
      if (str.length > 0 && prop.enum && !prop.enum.includes(str)) {
        errors.push({
          field: key,
          message: `${prop.title ?? key} must be one of: ${prop.enum.join(', ')}.`,
        });
      }
      if (widget === 'sequence-editor' && str.length > 0) {
        const stats = analyzeSequence(str, prop['x-osi-alphabet'] ?? 'rna');
        if (stats.invalidChars.length > 0) {
          errors.push({
            field: key,
            message: `Invalid sequence characters detected: ${stats.invalidChars.join(', ')}`,
          });
        }
      }
      continue;
    }

    if (prop.type === 'number' || prop.type === 'integer') {
      if (val === '' || val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) {
        if (isRequired) {
          errors.push({ field: key, message: `${prop.title ?? key} is required.` });
        }
        continue;
      }
      if (typeof val !== 'number' && typeof val !== 'string') {
        errors.push({ field: key, message: `${prop.title ?? key} must be a finite number.` });
        continue;
      }
      const num = typeof val === 'number' ? val : Number(val.trim());
      if (!Number.isFinite(num)) {
        errors.push({ field: key, message: `${prop.title ?? key} must be a finite number.` });
        continue;
      }
      if (prop.type === 'integer' && !Number.isInteger(num)) {
        errors.push({ field: key, message: `${prop.title ?? key} must be an integer.` });
      }
      if (prop.minimum !== undefined && num < prop.minimum) {
        errors.push({ field: key, message: `${prop.title ?? key} must be >= ${prop.minimum}.` });
      }
      if (prop.maximum !== undefined && num > prop.maximum) {
        errors.push({ field: key, message: `${prop.title ?? key} must be <= ${prop.maximum}.` });
      }
      continue;
    }

    if (prop.type === 'boolean') {
      if (val === undefined || val === null) {
        if (isRequired) {
          errors.push({ field: key, message: `${prop.title ?? key} must be a boolean.` });
        }
        continue;
      }
      if (typeof val !== 'boolean') {
        errors.push({ field: key, message: `${prop.title ?? key} must be a boolean.` });
      }
      continue;
    }

    if (prop.type === 'array') {
      if (val === undefined || val === null) {
        if (isRequired) {
          errors.push({ field: key, message: `${prop.title ?? key} requires at least one item.` });
        }
        continue;
      }
      if (!Array.isArray(val)) {
        errors.push({ field: key, message: `${prop.title ?? key} must be an array.` });
        continue;
      }
      const nonBlank = val.filter((v) => !(typeof v === 'string' && v.trim().length === 0));
      if (isRequired && nonBlank.length === 0) {
        errors.push({ field: key, message: `${prop.title ?? key} requires at least one item.` });
        continue;
      }
      if (prop.items?.type === 'string') {
        if (
          nonBlank.some(
            (v) => (typeof v !== 'string' && typeof v !== 'number') || String(v).trim().length === 0,
          )
        ) {
          errors.push({ field: key, message: `${prop.title ?? key} must contain non-empty strings.` });
        }
      } else if (prop.items && (prop.items.type === 'number' || prop.items.type === 'integer')) {
        const parsedNums = nonBlank.map((v) =>
          typeof v === 'number'
            ? v
            : typeof v === 'string' && v.trim() !== ''
              ? Number(v.trim())
              : Number.NaN,
        );
        if (parsedNums.some((n) => !Number.isFinite(n))) {
          errors.push({ field: key, message: `${prop.title ?? key} must contain only numbers.` });
        } else if (prop.items.type === 'integer' && parsedNums.some((n) => !Number.isInteger(n))) {
          errors.push({ field: key, message: `${prop.title ?? key} must contain only integers.` });
        }
      }
    }
  }

  return errors;
}

/**
 * Arguments for the tool, from form values that passed {@link validateAutoUiPayload}. Text is
 * trimmed, number fields become numbers, and optional fields left blank are omitted.
 */
export function buildAutoUiArgs(
  schema: AutoUiSchemaSpec,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(schema.properties)) {
    const val = values[key];
    if (val === undefined || val === null || val === '') continue;
    if (prop.type === 'string') {
      const text = String(val).trim();
      if (text) args[key] = text;
    } else if (prop.type === 'number' || prop.type === 'integer') {
      if (typeof val === 'string' && val.trim() === '') continue;
      args[key] = typeof val === 'number' ? val : Number(String(val).trim());
    } else if (prop.type === 'array') {
      const list = (Array.isArray(val) ? val : [])
        .filter((v) => !(typeof v === 'string' && v.trim() === ''))
        .map((v) => (typeof v === 'string' ? v.trim() : v));
      if (list.length > 0) {
        args[key] = prop.items?.type === 'string' ? list.map(String) : list.map((v) => Number(v));
      }
    } else {
      args[key] = val;
    }
  }
  return args;
}

/** One POSIX shell word. Names such as `5' UTR` must not end the quoted text early. */
const shellQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** The `openscienceinfra` command that runs a tool with these arguments. */
export function buildAutoUiCliCommand(
  packId: string,
  capability: Pick<AutoUiCapabilitySpec, 'tool' | 'effect'>,
  args: Record<string, unknown>,
): string {
  if (!SAFE_CLI_IDENTIFIER_RE.test(packId)) {
    throw new Error(`Unsafe packId for CLI command: ${JSON.stringify(packId)}`);
  }
  if (!SAFE_CLI_IDENTIFIER_RE.test(capability.tool)) {
    throw new Error(`Unsafe tool identifier for CLI command: ${JSON.stringify(capability.tool)}`);
  }
  // Tools that write or send data go through the CLI's two-step `act`.
  const verb = capability.effect === 'read' || capability.effect === 'compute' ? 'run' : 'act';
  return `openscienceinfra ${verb} ${packId} ${capability.tool} --args ${shellQuote(JSON.stringify(args))}`;
}

function PlateMapWidget({
  value,
  onChange,
}: {
  value: PlateMapValue;
  onChange: (next: PlateMapValue) => void;
}) {
  const [brush, setBrush] = useState<PlateWellRole>('Sample');

  const counts = useMemo(() => {
    const out: Record<PlateWellRole, number> = { Control: 0, Sample: 0, Standard: 0, Blank: 0 };
    for (const role of Object.values(value)) {
      if (role in out) out[role] += 1;
    }
    return out;
  }, [value]);

  const paintWell = (wellId: string) => {
    const next = { ...value };
    if (next[wellId] === brush) {
      delete next[wellId];
    } else {
      next[wellId] = brush;
    }
    onChange(next);
  };

  return (
    <div
      data-testid="widget-plate-map"
      className="rounded-xl border border-white/[0.1] bg-obsidian/80 p-3"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Well role brush">
          {(['Control', 'Sample', 'Standard', 'Blank'] as const).map((role) => {
            const active = brush === role;
            const color = PLATE_WELL_COLORS[role];
            return (
              <button
                key={role}
                type="button"
                data-testid={`plate-brush-${role.toLowerCase()}`}
                aria-pressed={active}
                onClick={() => setBrush(role)}
                className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] font-medium transition"
                style={{
                  borderColor: active ? color : 'rgba(255,255,255,0.12)',
                  background: active ? `${color}30` : 'rgba(255,255,255,0.03)',
                  color: '#eef1f6',
                }}
              >
                <span
                  className="inline-block h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: color }}
                  aria-hidden="true"
                />
                {role} ({counts[role]})
              </button>
            );
          })}
        </div>
        <span className="font-mono text-[11px] text-muted">
          {Object.keys(value).length}/96 assigned · Okabe-Ito
        </span>
      </div>

      <div className="overflow-x-auto">
        <div className="inline-grid grid-cols-[22px_repeat(12,minmax(24px,1fr))] gap-1">
          <div />
          {PLATE_COLS.map((col) => (
            <div key={col} className="text-center font-mono text-[10px] text-muted">
              {col}
            </div>
          ))}
          {PLATE_ROWS.map((row) => (
            <div key={row} className="contents">
              <div className="flex items-center justify-center font-mono text-[10.5px] font-medium text-subtle">
                {row}
              </div>
              {PLATE_COLS.map((col) => {
                const wellId = `${row}${col}`;
                const role = value[wellId];
                const bg = role ? PLATE_WELL_COLORS[role] : 'rgba(255,255,255,0.04)';
                return (
                  <button
                    key={wellId}
                    type="button"
                    data-testid={`plate-well-${wellId}`}
                    data-role={role ?? 'unassigned'}
                    aria-label={`Well ${wellId}: ${role ?? 'Unassigned'}`}
                    onClick={() => paintWell(wellId)}
                    className="h-6 w-6 rounded-full border border-white/15 font-mono text-[9px] transition hover:scale-105"
                    style={{
                      backgroundColor: bg,
                      color: role ? '#050608' : '#8a94a6',
                    }}
                  >
                    {role ? role[0] : ''}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function ImageRoiLanesWidget({
  value,
  onChange,
}: {
  value: ImageRoiLanesValue;
  onChange: (next: ImageRoiLanesValue) => void;
}) {
  const { calibration, lanes } = value;

  const setStatus = (status: SpatialCalibrationStatus) => {
    if (status === 'refused') {
      onChange({
        ...value,
        calibration: {
          status: 'refused',
          um_per_px: null,
          boundMinUmPerPx: null,
          boundMaxUmPerPx: null,
          note: 'No spatial scale. Lane sizes cannot be converted to physical units.',
        },
      });
    } else if (status === 'bound') {
      onChange({
        ...value,
        calibration: {
          status: 'bound',
          um_per_px: null,
          // Only a person can supply these. A pre-filled range would pass as a real one.
          boundMinUmPerPx: null,
          boundMaxUmPerPx: null,
          note: 'Scale range entered by hand.',
        },
      });
    } else {
      onChange({
        ...value,
        calibration: {
          status: 'measured',
          um_per_px: calibration.um_per_px,
          boundMinUmPerPx: null,
          boundMaxUmPerPx: null,
          note: 'Scale entered by hand as a measured value.',
        },
      });
    }
  };

  const addLane = () => {
    const nextIdx = lanes.length + 1;
    const lastEnd = lanes[lanes.length - 1]?.xEndPx ?? 20;
    onChange({
      ...value,
      lanes: [
        ...lanes,
        {
          id: `L${nextIdx}`,
          label: `Lane ${nextIdx}`,
          xStartPx: lastEnd + 20,
          xEndPx: lastEnd + 70,
          yStartPx: 40,
          yEndPx: 420,
        },
      ],
    });
  };

  const updateLane = (index: number, patch: Partial<GelLaneRoi>) => {
    onChange({
      ...value,
      lanes: lanes.map((lane, idx) => (idx === index ? { ...lane, ...patch } : lane)),
    });
  };

  return (
    <div
      data-testid="widget-image-roi-lanes"
      className="space-y-3 rounded-xl border border-white/[0.1] bg-obsidian/80 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-ink">
          <Ruler className="h-3.5 w-3.5 text-[#E69F00]" aria-hidden="true" />
          Spatial Calibration (canonical <code className="font-mono">um_per_px</code>)
        </span>
        <select
          aria-label="Spatial calibration status"
          data-testid="calibration-status-select"
          value={calibration.status}
          onChange={(e) => setStatus(e.target.value as SpatialCalibrationStatus)}
          className="rounded-lg border border-white/15 bg-surface px-2.5 py-1 text-[12px] text-ink"
        >
          <option value="refused">refused (no scale assumption)</option>
          <option value="measured">measured (exact um_per_px)</option>
          <option value="bound">bound (min–max um_per_px)</option>
        </select>
      </div>

      {calibration.status === 'measured' && (
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-[12px] text-subtle" htmlFor="osi-um-per-px">
            um_per_px:
          </label>
          <input
            id="osi-um-per-px"
            data-testid="calibration-um-per-px"
            type="number"
            step="any"
            min="0.0001"
            placeholder="Enter measured µm/px (required)"
            value={calibration.um_per_px ?? ''}
            onChange={(e) => {
              const raw = e.target.value;
              onChange({
                ...value,
                calibration: {
                  ...calibration,
                  um_per_px: raw === '' ? null : Number(raw),
                },
              });
            }}
            className="w-52 rounded-lg border border-white/15 bg-surface px-2.5 py-1 font-mono text-[12px] text-ink"
          />
        </div>
      )}

      {calibration.status === 'bound' && (
        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <label className="text-subtle" htmlFor="osi-bound-min">
            min um_per_px:
          </label>
          <input
            id="osi-bound-min"
            data-testid="calibration-bound-min"
            type="number"
            step="any"
            placeholder="required"
            value={calibration.boundMinUmPerPx ?? ''}
            onChange={(e) =>
              onChange({
                ...value,
                calibration: {
                  ...calibration,
                  boundMinUmPerPx: e.target.value === '' ? null : Number(e.target.value),
                },
              })
            }
            className="w-24 rounded-lg border border-white/15 bg-surface px-2 py-1 font-mono text-ink"
          />
          <label className="text-subtle" htmlFor="osi-bound-max">
            max um_per_px:
          </label>
          <input
            id="osi-bound-max"
            data-testid="calibration-bound-max"
            type="number"
            step="any"
            placeholder="required"
            value={calibration.boundMaxUmPerPx ?? ''}
            onChange={(e) =>
              onChange({
                ...value,
                calibration: {
                  ...calibration,
                  boundMaxUmPerPx: e.target.value === '' ? null : Number(e.target.value),
                },
              })
            }
            className="w-24 rounded-lg border border-white/15 bg-surface px-2 py-1 font-mono text-ink"
          />
        </div>
      )}

      {calibration.status === 'refused' && (
        <p
          data-testid="calibration-refused-notice"
          className="rounded-lg border border-[#E69F00]/30 bg-[#E69F00]/10 px-2.5 py-1.5 text-[11.5px] text-[#F0E442]"
        >
          Scale status is <strong>refused</strong> (<code className="font-mono">um_per_px: null</code>). It is never set to 1.0 for you. Choose measured or bound and enter the scale before you submit.
        </p>
      )}

      {/* Visual lane overlay preview */}
      <svg
        viewBox="0 0 360 110"
        className="h-24 w-full rounded-lg border border-white/10 bg-[#07090e]"
        role="img"
        aria-label="Gel lane ROI bounds preview"
      >
        {lanes.map((lane, idx) => {
          const safeXStart = Number.isFinite(lane.xStartPx) ? lane.xStartPx : 0;
          const safeXEnd = Number.isFinite(lane.xEndPx) ? lane.xEndPx : safeXStart + 30;
          const x = Math.min(320, Math.max(4, safeXStart * 0.8));
          const w = Math.max(18, Math.min(340 - x, (safeXEnd - safeXStart) * 0.8));
          const color =
            idx === 0
              ? OKABE_ITO_PALETTE.control
              : idx % 2 === 1
                ? OKABE_ITO_PALETTE.blue
                : OKABE_ITO_PALETTE.orange;
          return (
            <g key={lane.id}>
              <rect
                x={x}
                y={14}
                width={w}
                height={82}
                rx={4}
                fill={`${color}26`}
                stroke={color}
                strokeWidth={1.5}
              />
              <text
                x={x + w / 2}
                y={28}
                textAnchor="middle"
                fill="#eef1f6"
                fontSize={9}
                fontFamily="monospace"
              >
                {lane.id}
              </text>
            </g>
          );
        })}
      </svg>

      <div className="space-y-1.5">
        {lanes.map((lane, idx) => (
          <div
            key={lane.id}
            className="grid grid-cols-[54px_1fr_72px_72px] items-center gap-2 text-[11.5px]"
          >
            <span className="font-mono text-subtle">{lane.id}</span>
            <input
              aria-label={`${lane.id} label`}
              value={lane.label}
              onChange={(e) => updateLane(idx, { label: e.target.value })}
              className="rounded border border-white/10 bg-surface px-2 py-1 text-ink"
            />
            <input
              aria-label={`${lane.id} x start`}
              type="number"
              value={lane.xStartPx}
              onChange={(e) => updateLane(idx, { xStartPx: Number(e.target.value) })}
              className="rounded border border-white/10 bg-surface px-2 py-1 font-mono text-ink"
            />
            <input
              aria-label={`${lane.id} x end`}
              type="number"
              value={lane.xEndPx}
              onChange={(e) => updateLane(idx, { xEndPx: Number(e.target.value) })}
              className="rounded border border-white/10 bg-surface px-2 py-1 font-mono text-ink"
            />
          </div>
        ))}
        <button
          type="button"
          data-testid="add-lane-btn"
          onClick={addLane}
          className="rounded-lg border border-white/15 bg-white/[0.04] px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-white/[0.08]"
        >
          + Add Lane ROI
        </button>
      </div>
    </div>
  );
}

function SequenceEditorWidget({
  value,
  alphabet = 'rna',
  onChange,
}: {
  value: string;
  alphabet?: 'dna' | 'rna' | 'protein';
  onChange: (next: string) => void;
}) {
  const stats = useMemo(() => analyzeSequence(value, alphabet), [value, alphabet]);

  return (
    <div
      data-testid="widget-sequence-editor"
      className="space-y-2 rounded-xl border border-white/[0.1] bg-obsidian/80 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div data-testid="sequence-stats" className="flex flex-wrap items-center gap-2 font-mono text-[11.5px]">
          <span className="inline-flex items-center gap-1 rounded bg-[#0072B2]/20 px-2 py-0.5 text-[#56B4E9]">
            <Dna className="h-3 w-3" aria-hidden="true" />
            {alphabet.toUpperCase()}
          </span>
          <span className="text-ink">{stats.length} {alphabet === 'protein' ? 'aa' : 'nt'}</span>
          {stats.gcPercent !== null && (
            <span className="text-[#E69F00]">GC {stats.gcPercent}%</span>
          )}
        </div>
        {stats.hasFastaHeader && (
          <button
            type="button"
            data-testid="strip-fasta-btn"
            onClick={() => onChange(stats.cleaned)}
            className="rounded-lg border border-[#56B4E9]/40 bg-[#56B4E9]/15 px-2.5 py-1 text-[11px] font-medium text-[#56B4E9]"
          >
            Strip FASTA header
          </button>
        )}
      </div>

      <textarea
        aria-label="Sequence editor"
        data-testid="sequence-textarea"
        rows={4}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder=">transcript_01&#10;AUGGCUAGCUUGACCGUAA..."
        className="w-full rounded-lg border border-white/15 bg-surface p-2.5 font-mono text-[12.5px] leading-relaxed text-ink focus:border-[#56B4E9]"
      />

      {stats.invalidChars.length > 0 && (
        <div
          role="alert"
          data-testid="sequence-warning"
          className="flex items-center gap-1.5 rounded-lg border border-[#D55E00]/40 bg-[#D55E00]/15 px-2.5 py-1.5 text-[11.5px] text-[#E69F00]"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Invalid {alphabet.toUpperCase()} residue(s): <code className="font-mono">{stats.invalidChars.join(', ')}</code>
        </div>
      )}
    </div>
  );
}

export const AUTO_UI_PREVIEW_BANNER =
  'Validates inputs and builds a local openscienceinfra CLI command without fabricating outputs.';

/** Arguments that passed validation when no runtime was there to run them. */
interface ValidatedCommand {
  argsJson: string;
  command: string;
}

function ValidatedCliPanel({ validated }: { validated: ValidatedCommand }) {
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(validated.command);
      setCopied('yes');
    } catch {
      setCopied('failed');
    }
  };
  return (
    <div
      data-testid="autoui-validated-cli"
      role="status"
      className="mt-6 space-y-3 rounded-2xl border border-white/10 bg-obsidian/80 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="inline-flex items-center gap-2 text-[13.5px] font-semibold text-white">
          <Terminal className="h-4 w-4 text-[#56B4E9]" aria-hidden="true" />
          Validated Payload & CLI Command
        </h3>
        <span className="font-mono text-[11px] text-[#E69F00]">Not run · no results</span>
      </div>
      <pre
        data-testid="autoui-validated-args"
        className="max-h-72 overflow-auto rounded-xl border border-white/10 bg-surface p-3 font-mono text-[11.5px] text-ink"
      >
        {validated.argsJson}
      </pre>
      <pre
        data-testid="autoui-cli-command"
        className="overflow-x-auto rounded-xl border border-white/10 bg-surface p-3 font-mono text-[11.5px] whitespace-pre-wrap break-all text-[#56B4E9]"
      >
        {validated.command}
      </pre>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11.5px] text-muted">
          Checked against the schema built into this page. The installed pack checks the arguments again and may refuse them.
        </p>
        <button
          type="button"
          data-testid="autoui-copy-cli"
          onClick={() => void copy()}
          className="inline-flex items-center gap-1.5 rounded-xl border border-[#56B4E9]/40 bg-[#0072B2]/20 px-3 py-1.5 text-[12.5px] font-medium text-[#56B4E9] hover:bg-[#0072B2]/30"
        >
          {copied === 'yes' ? (
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          {copied === 'yes' ? 'Copied' : copied === 'failed' ? 'Copy failed. Select the text.' : 'Copy command'}
        </button>
      </div>
    </div>
  );
}

export interface AutoUiRendererProps {
  packId?: string;
  packs?: readonly AutoUiPackSpec[];
  initialCapabilityId?: string;
  /**
   * Runs the tool and returns what it measured. Without it the renderer is a preview: it checks the
   * inputs and shows the CLI command, and there is no result to view.
   */
  onExecute?: (
    pack: AutoUiPackSpec,
    capability: AutoUiCapabilitySpec,
    payload: Record<string, unknown>,
  ) => Promise<AutoUiRunResult> | AutoUiRunResult;
  onOpenInContactSheet?: (result: AutoUiRunResult) => void;
  onClose?: () => void;
}

export function AutoUiRenderer({
  packId,
  packs = AUTO_UI_PACKS,
  initialCapabilityId,
  onExecute,
  onOpenInContactSheet,
  onClose,
}: AutoUiRendererProps) {
  const initialPack = packs.find((p) => p.id === packId) ?? packs[0];
  const [selectedPackId, setSelectedPackId] = useState<string>(initialPack.id);

  const activePack = useMemo(
    () => packs.find((p) => p.id === selectedPackId) ?? packs[0],
    [packs, selectedPackId],
  );

  const [selectedCapabilityId, setSelectedCapabilityId] = useState<string>(() => {
    const cap =
      activePack.capabilities.find((c) => c.id === initialCapabilityId) ??
      activePack.capabilities[0];
    return cap.id;
  });

  const activeCapability = useMemo(
    () =>
      activePack.capabilities.find((c) => c.id === selectedCapabilityId) ??
      activePack.capabilities[0],
    [activePack, selectedCapabilityId],
  );

  const [formState, setFormState] = useState<Record<string, unknown>>(() =>
    buildInitialFormState(activeCapability.inputSchema),
  );
  const [validationErrors, setValidationErrors] = useState<AutoUiValidationError[]>([]);
  const [result, setResult] = useState<AutoUiRunResult | null>(null);
  const [resultTab, setResultTab] = useState<'table' | 'figure' | 'contact-sheet'>('table');
  const [running, setRunning] = useState(false);
  const [validated, setValidated] = useState<ValidatedCommand | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  // A run that finishes after the form changed must not show its result next to the new inputs.
  const formVersion = useRef(0);

  /** Drop everything that described the previous inputs. */
  const clearOutcome = () => {
    formVersion.current += 1;
    setValidationErrors([]);
    setResult(null);
    setValidated(null);
    setRunError(null);
  };

  // Sync externally controlled `packId` / `initialCapabilityId` prop changes cleanly.
  const prevPropsRef = useRef({ packId, initialCapabilityId });
  useEffect(() => {
    const prev = prevPropsRef.current;
    if (prev.packId === packId && prev.initialCapabilityId === initialCapabilityId) return;
    prevPropsRef.current = { packId, initialCapabilityId };
    const nextPack = (packId ? packs.find((p) => p.id === packId) : undefined) ?? packs[0];
    if (!nextPack) return;
    const nextCap =
      (initialCapabilityId
        ? nextPack.capabilities.find((c) => c.id === initialCapabilityId)
        : undefined) ?? nextPack.capabilities[0];
    if (!nextCap) return;
    setSelectedPackId(nextPack.id);
    setSelectedCapabilityId(nextCap.id);
    setFormState(buildInitialFormState(nextCap.inputSchema));
    clearOutcome();
  }, [packId, initialCapabilityId, packs]);

  const switchPack = (nextPackId: string) => {
    const nextPack = packs.find((p) => p.id === nextPackId) ?? packs[0];
    const firstCap = nextPack.capabilities[0];
    setSelectedPackId(nextPack.id);
    setSelectedCapabilityId(firstCap.id);
    setFormState(buildInitialFormState(firstCap.inputSchema));
    clearOutcome();
  };

  const switchCapability = (cap: AutoUiCapabilitySpec) => {
    setSelectedCapabilityId(cap.id);
    setFormState(buildInitialFormState(cap.inputSchema));
    clearOutcome();
  };

  const setField = (key: string, value: unknown) => {
    setFormState((prev) => ({ ...prev, [key]: value }));
    clearOutcome();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    clearOutcome();
    const errors = validateAutoUiPayload(activeCapability.inputSchema, formState);
    setValidationErrors(errors);
    if (errors.length > 0) return;

    const args = buildAutoUiArgs(activeCapability.inputSchema, formState);
    if (!onExecute) {
      try {
        setValidated({
          argsJson: JSON.stringify(args, null, 2),
          command: buildAutoUiCliCommand(activePack.id, activeCapability, args),
        });
      } catch (error) {
        setRunError(error instanceof Error ? error.message : String(error));
      }
      return;
    }

    const version = formVersion.current;
    setRunning(true);
    try {
      const output = await onExecute(activePack, activeCapability, args);
      if (version !== formVersion.current) return;
      setResult(output);
      setResultTab('table');
    } catch (error) {
      if (version !== formVersion.current) return;
      setRunError(error instanceof Error ? error.message : String(error));
    } finally {
      setRunning(false);
    }
  };

  const maxFigureValue = useMemo(() => {
    if (!result || result.figure.series.length === 0) return 1;
    const finiteAbs = result.figure.series
      .map((s) => Math.abs(s.value))
      .filter((v) => Number.isFinite(v));
    return finiteAbs.length > 0 ? Math.max(...finiteAbs, 1) : 1;
  }, [result]);

  return (
    <section
      data-testid="auto-ui-renderer"
      aria-label="Lane 3 Schema-Driven Auto-UI Renderer"
      className="glass rounded-[22px] p-4 sm:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.06] pb-4">
        <div>
          <h2 className="text-[20px] font-semibold tracking-[-0.025em] text-white">
            {activePack.name}{' '}
            <span className="font-mono text-[12px] font-normal text-muted">v{activePack.version}</span>
          </h2>
          {!onExecute && (
            <p data-testid="autoui-preview-banner" className="mt-1 text-[12.5px] text-muted">
              {AUTO_UI_PREVIEW_BANNER}
            </p>
          )}
        </div>

        <div className="flex items-center gap-2">
          {packs.length > 1 && (
            <div className="flex rounded-xl border border-white/[0.08] bg-obsidian/70 p-1" role="tablist" aria-label="Auto-UI Packs">
              {packs.map((pack) => (
                <button
                  key={pack.id}
                  type="button"
                  role="tab"
                  data-testid={`auto-ui-pack-${pack.id}`}
                  aria-selected={pack.id === activePack.id}
                  onClick={() => switchPack(pack.id)}
                  className={`rounded-lg px-3 py-1 text-[12px] font-medium transition ${
                    pack.id === activePack.id
                      ? 'bg-white text-obsidian font-semibold'
                      : 'text-muted hover:text-white'
                  }`}
                >
                  {pack.name}
                </button>
              ))}
            </div>
          )}
          {onClose && (
            <button
              type="button"
              aria-label="Close Auto-UI"
              onClick={onClose}
              className="rounded-xl border border-white/[0.08] bg-white/[0.03] p-2 text-muted hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Capability selector */}
      <div className="mt-4 flex flex-wrap gap-1.5" role="tablist" aria-label="Pack Capabilities">
        {activePack.capabilities.map((cap) => {
          const selected = cap.id === activeCapability.id;
          return (
            <button
              key={cap.id}
              type="button"
              role="tab"
              data-testid={`auto-ui-capability-${cap.id}`}
              aria-selected={selected}
              onClick={() => switchCapability(cap)}
              className={`rounded-xl border px-3 py-1.5 text-[12.5px] font-medium transition ${
                selected
                  ? 'border-white/25 bg-white text-obsidian font-semibold'
                  : 'border-white/[0.08] bg-white/[0.025] text-muted hover:border-white/20 hover:text-white'
              }`}
            >
              {cap.title}
            </button>
          );
        })}
      </div>

      <p className="mt-3 text-[13px] text-muted">{activeCapability.description}</p>

      {/* Schema-generated form */}
      <form onSubmit={handleSubmit} className="mt-4 space-y-4">
        {Object.entries(activeCapability.inputSchema.properties).map(([key, prop]) => {
          const widget = resolveWidgetKind(key, prop);
          const required = activeCapability.inputSchema.required?.includes(key) ?? false;
          const label = prop.title ?? key;
          const val = formState[key];

          return (
            <div key={key} data-testid={`auto-ui-field-${key}`} className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label className="text-[13px] font-medium text-ink" htmlFor={`field-${key}`}>
                  {label}
                  {required && <span className="ml-1 text-muted">*</span>}
                </label>
              </div>
              {prop.description && <p className="text-[11.5px] text-muted">{prop.description}</p>}

              {widget === 'plate-map' ? (
                <PlateMapWidget
                  value={(val as PlateMapValue) ?? {}}
                  onChange={(next) => setField(key, next)}
                />
              ) : widget === 'image-roi-lanes' ? (
                <ImageRoiLanesWidget
                  value={val as ImageRoiLanesValue}
                  onChange={(next) => setField(key, next)}
                />
              ) : widget === 'sequence-editor' ? (
                <SequenceEditorWidget
                  value={String(val ?? '')}
                  alphabet={prop['x-osi-alphabet'] ?? 'rna'}
                  onChange={(next) => setField(key, next)}
                />
              ) : prop.type === 'boolean' ? (
                <label className="inline-flex items-center gap-2 text-[13px] text-ink">
                  <input
                    id={`field-${key}`}
                    type="checkbox"
                    checked={Boolean(val)}
                    onChange={(e) => setField(key, e.target.checked)}
                    className="h-4 w-4 rounded border-white/20 bg-obsidian accent-[#0072B2]"
                  />
                  <span>{Boolean(val) ? 'Enabled' : 'Disabled'}</span>
                </label>
              ) : prop.enum ? (
                <select
                  id={`field-${key}`}
                  value={String(val ?? '')}
                  onChange={(e) => setField(key, e.target.value)}
                  className="w-full rounded-xl border border-white/15 bg-obsidian px-3 py-2 text-[13px] text-ink"
                >
                  {prop.enum.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
              ) : prop.type === 'number' || prop.type === 'integer' ? (
                <input
                  id={`field-${key}`}
                  type="number"
                  step={prop.type === 'integer' ? 1 : 'any'}
                  min={prop.minimum}
                  max={prop.maximum}
                  value={val === '' || val === undefined || val === null ? '' : Number(val)}
                  onChange={(e) =>
                    setField(key, e.target.value === '' ? '' : Number(e.target.value))
                  }
                  className="w-full rounded-xl border border-white/15 bg-obsidian px-3 py-2 font-mono text-[13px] text-ink"
                />
              ) : prop.type === 'array' ? (
                <textarea
                  id={`field-${key}`}
                  rows={2}
                  value={Array.isArray(val) ? val.join('\n') : ''}
                  onChange={(e) =>
                    setField(
                      key,
                      e.target.value
                        .split(/\r?\n/)
                        .map((s) => s.trim())
                        .filter(Boolean),
                    )
                  }
                  placeholder="One item per line"
                  className="w-full rounded-xl border border-white/15 bg-obsidian px-3 py-2 font-mono text-[12.5px] text-ink"
                />
              ) : (
                <input
                  id={`field-${key}`}
                  type="text"
                  value={String(val ?? '')}
                  onChange={(e) => setField(key, e.target.value)}
                  className="w-full rounded-xl border border-white/15 bg-obsidian px-3 py-2 font-mono text-[13px] text-ink"
                />
              )}
            </div>
          );
        })}

        {validationErrors.length > 0 && (
          <div
            role="alert"
            data-testid="auto-ui-validation-errors"
            className="space-y-1 rounded-xl border border-[#D55E00]/50 bg-[#D55E00]/15 p-3 text-[12.5px] text-[#F0E442]"
          >
            {validationErrors.map((err) => (
              <div key={`${err.field}:${err.message}`} className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  <strong className="font-mono">{err.field}</strong>: {err.message}
                </span>
              </div>
            ))}
          </div>
        )}

        {runError !== null && (
          <div
            role="alert"
            data-testid="auto-ui-run-error"
            className="flex items-start gap-2 rounded-xl border border-[#D55E00]/50 bg-[#D55E00]/15 p-3 text-[12.5px] text-[#F0E442]"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{activeCapability.tool} did not finish, so there are no results: {runError}</span>
          </div>
        )}

        <div className="flex items-center justify-end gap-3 pt-1">
          <button
            type="submit"
            data-testid="auto-ui-submit"
            disabled={running}
            className="press-scale inline-flex min-h-10 items-center gap-2 rounded-xl bg-white px-4 py-2 text-[13px] font-semibold text-obsidian hover:opacity-90 disabled:opacity-50"
          >
            {onExecute ? (
              <Play className="h-4 w-4" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
            )}
            {!onExecute ? 'Validate & Build Command' : running ? 'Running…' : `Run ${activeCapability.tool}`}
          </button>
        </div>
      </form>

      {validated && <ValidatedCliPanel key={validated.command} validated={validated} />}

      {/* Unified Result Viewer: Table / Figure / Contact Sheet. Only a real run gets here. */}
      {result && (
        <div
          data-testid="auto-ui-results"
          className="mt-6 rounded-2xl border border-white/10 bg-obsidian/80 p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] pb-3">
            <div className="flex items-center gap-2">
              <CheckCircle2
                className="h-4 w-4"
                style={{
                  color:
                    result.status === 'ok'
                      ? OKABE_ITO_PALETTE.bluishGreen
                      : OKABE_ITO_PALETTE.orange,
                }}
                aria-hidden="true"
              />
              <span className="text-[13.5px] font-semibold text-white">{result.summary}</span>
            </div>

            <div className="flex items-center gap-1 rounded-xl border border-white/10 bg-surface p-1" role="tablist" aria-label="Result view">
              <button
                type="button"
                role="tab"
                data-testid="result-tab-table"
                aria-selected={resultTab === 'table'}
                onClick={() => setResultTab('table')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-medium ${
                  resultTab === 'table' ? 'bg-white/15 text-white' : 'text-muted'
                }`}
              >
                <TableIcon className="h-3.5 w-3.5" aria-hidden="true" />
                Table
              </button>
              <button
                type="button"
                role="tab"
                data-testid="result-tab-figure"
                aria-selected={resultTab === 'figure'}
                onClick={() => setResultTab('figure')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-medium ${
                  resultTab === 'figure' ? 'bg-white/15 text-white' : 'text-muted'
                }`}
              >
                <BarChart3 className="h-3.5 w-3.5" aria-hidden="true" />
                Figure
              </button>
              <button
                type="button"
                role="tab"
                data-testid="result-tab-contact-sheet"
                aria-selected={resultTab === 'contact-sheet'}
                onClick={() => setResultTab('contact-sheet')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] font-medium ${
                  resultTab === 'contact-sheet' ? 'bg-white/15 text-white' : 'text-muted'
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
                Contact Sheet
              </button>
            </div>
          </div>

          {resultTab === 'table' && (
            <div className="mt-3 overflow-x-auto" data-testid="result-view-table">
              <table className="w-full border-collapse text-left text-[12.5px]">
                <thead>
                  <tr className="border-b border-white/10 font-mono text-[11px] text-muted uppercase">
                    {result.table.columns.map((col) => (
                      <th key={col} className="px-3 py-2">
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {result.table.rows.map((row, rIdx) => (
                    <tr key={rIdx} className="border-b border-white/[0.05] text-ink">
                      {result.table.columns.map((col) => (
                        <td key={col} className="px-3 py-2 font-mono">
                          {row[col] === null || row[col] === undefined ? 'null' : String(row[col])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {resultTab === 'figure' && (
            <div className="mt-3 space-y-2" data-testid="result-view-figure">
              <div className="flex items-center justify-between">
                <div>
                  <h4 className="text-[13.5px] font-semibold text-white">{result.figure.title}</h4>
                  {result.figure.subtitle && (
                    <p className="text-[11.5px] text-muted">{result.figure.subtitle}</p>
                  )}
                </div>
                <span className="rounded-md border border-[#009E73]/40 bg-[#009E73]/15 px-2 py-0.5 font-mono text-[10.5px] text-[#009E73]">
                  palette: {result.figure.palette}
                </span>
              </div>
              <svg
                viewBox={`0 0 420 ${Math.max(90, result.figure.series.length * 36 + 24)}`}
                className="w-full rounded-xl border border-white/10 bg-[#07090e]"
                role="img"
                aria-label={result.figure.title}
              >
                {result.figure.series.map((item, idx) => {
                  const y = 18 + idx * 34;
                  const safeVal = Number.isFinite(item.value) ? Math.abs(item.value) : 0;
                  const barW = Math.max(8, Math.min(230, (safeVal / maxFigureValue) * 230));
                  const barColor = safeHexColor(item.color, OKABE_ITO_PALETTE.blue);
                  return (
                    <g key={`${item.label}:${idx}`}>
                      <text x={12} y={y + 15} fill="#eef1f6" fontSize={11} fontFamily="sans-serif">
                        {item.label}
                      </text>
                      <rect
                        x={120}
                        y={y + 2}
                        width={barW}
                        height={18}
                        rx={4}
                        fill={barColor}
                      />
                      <text
                        x={128 + barW}
                        y={y + 15}
                        fill="#b2bccf"
                        fontSize={10.5}
                        fontFamily="monospace"
                      >
                        {Number.isFinite(item.value) ? item.value : 'N/A'} {item.unit ?? ''}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          )}

          {resultTab === 'contact-sheet' && (
            <div className="mt-3 space-y-3" data-testid="result-view-contact-sheet">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                {result.contactSheetItems.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-xl border border-white/10 bg-surface p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-white">
                        <Grid3X3 className="h-3.5 w-3.5" style={{ color: safeHexColor(item.color, OKABE_ITO_PALETTE.blue) }} aria-hidden="true" />
                        {item.label}
                      </span>
                      <span className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-subtle uppercase">
                        {item.status}
                      </span>
                    </div>
                    <p className="mt-1.5 font-mono text-[11.5px] text-muted">{item.metric}</p>
                  </div>
                ))}
              </div>
              {onOpenInContactSheet && (
                <button
                  type="button"
                  data-testid="open-in-contact-sheet-btn"
                  onClick={() => onOpenInContactSheet(result)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[#56B4E9]/40 bg-[#0072B2]/20 px-3 py-1.5 text-[12.5px] font-medium text-[#56B4E9] hover:bg-[#0072B2]/30"
                >
                  <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
                  Open in Contact Sheet QC
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
