/**
 * Bench-Native iPhone/iPad AR Capture Geometry & Glare Pre-Flight (`osi-live-v2`).
 *
 * Wire shapes mirror `tauri-plugin-osi-platform/src/live_v2.rs` (`rectify_quad_homography_params`
 * and `evaluate_capture_glare_and_scale`). Enforces OSI v2 calibration invariance: missing
 * physical reference scale ALWAYS stays `null` / `"refused"` (never fabricates `1.0 um/px`).
 */

export type QuadCornersPx = [
  [number, number],
  [number, number],
  [number, number],
  [number, number],
];

export interface QuadHomographyInput {
  /** Clockwise corners `[topLeft, topRight, bottomRight, bottomLeft]` in image pixels. */
  sourceCorners: QuadCornersPx;
  outputWidthPx: number;
  outputHeightPx: number;
  physicalWidthMm?: number;
  physicalHeightMm?: number;
}

export interface QuadHomographyResult {
  /** Row-major 3x3 homography mapping crooked source `(x, y)` -> rectified `(u, v)`. */
  homographySrcToDst: number[];
  /** Row-major 3x3 inverse homography mapping rectified `(u, v)` -> source `(x, y)`. */
  homographyDstToSrc: number[];
  outputWidthPx: number;
  outputHeightPx: number;
  reprojectionRmsePx: number;
  quadAreaPx2: number;
  aspectRatioSrc: number;
  aspectRatioDst: number;
  maxTiltRatio: number;
  conditionOk: boolean;
  rectifiedUmPerPx: number | null;
  calibrationStatus: 'measured' | 'refused';
  warnings: string[];
}

export type Plate96SpanAxis =
  | 'outer_length'
  | 'outer_width'
  | 'well_span_12_cols'
  | 'well_span_8_rows'
  | 'well_pitch';

export type CaptureCalibrationReference =
  | {
      kind: 'petri_dish_90mm';
      measuredDiameterPx: number;
      diameterMm?: number;
    }
  | {
      kind: 'plate_96_well';
      measuredSpanPx: number;
      spanAxis?: Plate96SpanAxis;
    }
  | {
      kind: 'fiducial_ruler';
      measuredSpanPx: number;
      knownLengthMm: number;
    };

export interface CapturePreflightInput {
  lumaSamples?: number[];
  bitDepth?: 8 | 10 | 12 | 14 | 16;
  rgbaBase64?: string;
  width?: number;
  height?: number;
  glareWarnThresholdPct?: number;
  clippedWarnThresholdPct?: number;
  calibrationReference?: CaptureCalibrationReference | null;
}

export type CapturePreflightSeverity = 'ok' | 'warn' | 'block';

export interface CapturePreflightResult {
  sampleCount: number;
  bitDepth: number;
  glarePct: number;
  clippedPct: number;
  underexposedPct: number;
  meanLumaNorm: number;
  p99LumaNorm: number;
  dynamicRangeUsed: number;
  glareWarning: boolean;
  clippedWarning: boolean;
  severity: CapturePreflightSeverity;
  warnings: string[];
  umPerPx: number | null;
  mmPerPx: number | null;
  pxPerMm: number | null;
  calibrationStatus: 'measured' | 'refused';
  calibrationSource: 'petri_dish_90mm' | 'plate_96_well' | 'fiducial_ruler' | 'uncalibrated';
  referencePhysicalMm: number | null;
}

export const BENCH_REFERENCE_PRESETS = {
  PETRI_DISH_90MM_MM: 90.0,
  PLATE_96_OUTER_LENGTH_MM: 127.76,
  PLATE_96_OUTER_WIDTH_MM: 85.48,
  PLATE_96_WELL_SPAN_12_COLS_MM: 99.0,
  PLATE_96_WELL_SPAN_8_ROWS_MM: 63.0,
  PLATE_96_WELL_PITCH_MM: 9.0,
} as const;

export interface ArBenchCapturePreflightState {
  readyToCapture: boolean;
  severity: CapturePreflightSeverity;
  glare: CapturePreflightResult | null;
  homography: QuadHomographyResult | null;
  umPerPx: number | null;
  calibrationStatus: 'measured' | 'refused';
  warnings: string[];
  updatedAtIso: string | null;
}

export interface ArBenchCaptureEvaluator {
  rectifyQuadHomographyParams(input: QuadHomographyInput): Promise<QuadHomographyResult>;
  evaluateCaptureGlareAndScale(input: CapturePreflightInput): Promise<CapturePreflightResult>;
}

/**
 * Projects a 2D point `(x, y)` through a row-major 3x3 homography matrix.
 */
export function projectPointHomography(
  h: readonly number[],
  x: number,
  y: number,
): [number, number] | null {
  if (h.length !== 9) return null;
  const w = h[6]! * x + h[7]! * y + h[8]!;
  if (!Number.isFinite(w) || Math.abs(w) < 1e-12) return null;
  const u = (h[0]! * x + h[1]! * y + h[2]!) / w;
  const v = (h[3]! * x + h[4]! * y + h[5]!) / w;
  return Number.isFinite(u) && Number.isFinite(v) ? [u, v] : null;
}

/**
 * Samples Rec.709 8-bit luma values `[0..255]` from an RGBA canvas buffer at an optional
 * pixel stride for fast real-time glare pre-flight.
 */
export function sampleLumaFromRgba(
  rgba: Uint8Array | Uint8ClampedArray,
  pixelStride = 1,
): number[] {
  const step = Math.max(1, Math.floor(pixelStride)) * 4;
  const out: number[] = [];
  for (let i = 0; i + 3 < rgba.length; i += step) {
    const luma = Math.round(0.2126 * rgba[i]! + 0.7152 * rgba[i + 1]! + 0.0722 * rgba[i + 2]!);
    out.push(Math.max(0, Math.min(255, luma)));
  }
  return out;
}

export interface ArBenchCaptureController {
  getState(): ArBenchCapturePreflightState;
  evaluateFrame(input: CapturePreflightInput): Promise<ArBenchCapturePreflightState>;
  evaluateQuad(input: QuadHomographyInput): Promise<ArBenchCapturePreflightState>;
  reset(): ArBenchCapturePreflightState;
  subscribe(listener: (state: ArBenchCapturePreflightState) => void): () => void;
}

function derivePreflightState(
  glare: CapturePreflightResult | null,
  homography: QuadHomographyResult | null,
): ArBenchCapturePreflightState {
  const warnings = [...(glare?.warnings ?? []), ...(homography?.warnings ?? [])];
  const severity: CapturePreflightSeverity =
    glare?.severity === 'block' || (homography !== null && !homography.conditionOk)
      ? 'block'
      : glare?.severity === 'warn' || warnings.length > 0
        ? 'warn'
        : 'ok';

  const umPerPx = glare?.umPerPx ?? homography?.rectifiedUmPerPx ?? null;
  const calibrationStatus = umPerPx !== null ? 'measured' : 'refused';
  const readyToCapture =
    glare !== null &&
    glare.severity !== 'block' &&
    (homography === null || homography.conditionOk);

  return {
    readyToCapture,
    severity,
    glare,
    homography,
    umPerPx,
    calibrationStatus,
    warnings,
    updatedAtIso: glare || homography ? new Date().toISOString() : null,
  };
}

/**
 * Stateful live AR bench capture pre-flight controller that tracks real-time glare/clipping
 * telemetry, 4-corner homography rectification quality, and physical `um_per_px` calibration.
 */
export function createArBenchCaptureController(
  evaluator: ArBenchCaptureEvaluator,
): ArBenchCaptureController {
  let glare: CapturePreflightResult | null = null;
  let homography: QuadHomographyResult | null = null;
  let state = derivePreflightState(glare, homography);
  const listeners = new Set<(next: ArBenchCapturePreflightState) => void>();

  const notify = () => {
    state = derivePreflightState(glare, homography);
    for (const listener of listeners) {
      listener(state);
    }
    return state;
  };

  return {
    getState: () => state,
    async evaluateFrame(input) {
      glare = await evaluator.evaluateCaptureGlareAndScale(input);
      return notify();
    },
    async evaluateQuad(input) {
      homography = await evaluator.rectifyQuadHomographyParams(input);
      return notify();
    },
    reset() {
      glare = null;
      homography = null;
      return notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
