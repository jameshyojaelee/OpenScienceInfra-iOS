/**
 * Apple Pencil Companion Proofreading & QR Pairing client (`osi-live-v2`).
 *
 * Wire shapes match Pixelogy's canonical `osi-live-v2.ts` and Rust
 * `tauri-plugin-osi-platform/src/live_v2.rs` 1:1.
 *
 * Security policy: strictly local LAN/USB paired companion only — zero cloud servers.
 */

export const OSI_LIVE_V2_PROTOCOL = 'osi-live-v2' as const;
export const OSI_LIVE_V2_IOS_PORT = 47881;
export const IOS_QR_URI_PREFIX = 'pixelogy-osi://pair?v=2&payload=';

export const OSI_LIVE_V2_APPS = [
  'pixelogy',
  'flowcyto',
  'pstash',
  'figsmith',
  'sigcurve',
  'openscienceinfra-ios',
] as const;

export type OsiLiveAppId = (typeof OSI_LIVE_V2_APPS)[number];

export const IOS_PENCIL_TOOLS_V2 = [
  'sam2_box',
  'sam2_point',
  'split_knife',
  'merge_lasso',
  'neurite_trace',
  'roi_polygon',
] as const;

export type IosPencilToolV2 = (typeof IOS_PENCIL_TOOLS_V2)[number];
export type IosPencilPhaseV2 = 'began' | 'moved' | 'ended' | 'cancelled';
export type IosPencilGenerationV2 =
  | 'apple_pencil_1'
  | 'apple_pencil_2'
  | 'apple_pencil_usb_c'
  | 'apple_pencil_pro';

export type LocalTransportKind = 'loopback_usb' | 'local_lan';

export interface IosPencilPointV2 {
  xNorm: number;
  yNorm: number;
  pressure: number;
  altitudeRad: number;
  azimuthRad: number;
  timestampMs: number;
}

export interface IosPencilStrokeV2 {
  kind: 'ios.pencil_stroke.v2';
  sessionId: string;
  imageId: string;
  imageSha256: string;
  strokeId: string;
  seq: number;
  phase: IosPencilPhaseV2;
  tool: IosPencilToolV2;
  labelClassId?: number;
  points: IosPencilPointV2[];
}

export interface IosQrPairingChallengeV2 {
  kind: 'ios.qr_pairing_challenge.v2';
  protocol: typeof OSI_LIVE_V2_PROTOCOL;
  sessionId: string;
  wsUrl: string;
  pairingCode: string;
  hmacSecretB64Url: string;
  issuedAtIso: string;
  expiresAtIso: string;
  allowedTools: IosPencilToolV2[];
}

export interface IosQrPairingAckV2 {
  kind: 'ios.qr_pairing_ack.v2';
  sessionId: string;
  deviceName: string;
  iosAppVersion: string;
  pencilGeneration: IosPencilGenerationV2;
  pairingCodeSha256: string;
  acceptedAtIso: string;
}

export type OsiLiveV2Payload =
  | IosPencilStrokeV2
  | IosQrPairingChallengeV2
  | IosQrPairingAckV2
  | ({ kind: string } & Record<string, unknown>);

export interface OsiSignedEnvelopeV2<TPayload extends OsiLiveV2Payload = OsiLiveV2Payload> {
  protocol: typeof OSI_LIVE_V2_PROTOCOL;
  envelopeId: string;
  sourceApp: OsiLiveAppId;
  targetApp: OsiLiveAppId;
  messageType: TPayload['kind'];
  sentAtIso: string;
  nonce: string;
  seq?: number;
  payload: TPayload;
  hmacAlg: 'HMAC-SHA256';
  hmacSha256: string;
}

export interface SignOsiEnvelopeInput<TPayload extends OsiLiveV2Payload = OsiLiveV2Payload> {
  sourceApp: OsiLiveAppId;
  targetApp: OsiLiveAppId;
  payload: TPayload;
  envelopeId?: string;
  sentAtIso?: string;
  nonce?: string;
  seq?: number;
}

export interface VerifyOsiEnvelopeOptions {
  nowMs?: number;
  maxAgeMs?: number;
  maxFutureSkewMs?: number;
  expectedSourceApp?: OsiLiveAppId;
  expectedTargetApp?: OsiLiveAppId;
  originUrl?: string;
}

export interface VerifiedOsiEnvelopeResult<TPayload extends OsiLiveV2Payload = OsiLiveV2Payload> {
  valid: boolean;
  envelope: OsiSignedEnvelopeV2<TPayload>;
  verifiedAtMs: number;
  strictOffline: boolean;
}

export interface CreateIosPairingChallengeInput {
  sessionId?: string;
  wsUrl?: string;
  ttlMs?: number;
  nowMs?: number;
  allowedTools?: IosPencilToolV2[];
}

export interface CreatedIosPairingChallenge {
  challenge: IosQrPairingChallengeV2;
  qrUri: string;
  hmacSecret: string;
  transport: LocalTransportKind;
  strictOffline: boolean;
}

export interface VerifiedIosPairingSession {
  sessionId: string;
  wsUrl: string;
  hmacSecret: string;
  deviceName: string;
  iosAppVersion: string;
  pencilGeneration: IosPencilGenerationV2;
  allowedTools: IosPencilToolV2[];
  pairedAtIso: string;
  transport: LocalTransportKind;
  strictOffline: boolean;
}

export interface ValidatedStrokeMetrics {
  strokeId: string;
  seq: number;
  tool: IosPencilToolV2;
  pointCount: number;
  meanPressure: number;
  maxPressure: number;
  meanAltitudeRad: number;
  meanTiltDeg: number;
  normPathLength: number;
  normBounds: [number, number, number, number];
}

export interface PencilStrokeBatchInput {
  strokes: IosPencilStrokeV2[];
  expectedSessionId?: string;
  expectedImageSha256?: string;
  allowedTools?: IosPencilToolV2[];
  lastAcceptedSeq?: number;
  hmacSecret?: string;
}

export interface PencilStrokeBatchResult {
  acceptedStrokes: IosPencilStrokeV2[];
  droppedStaleSeqs: number[];
  lastSeq: number | null;
  metrics: ValidatedStrokeMetrics[];
  signedEnvelopes: OsiSignedEnvelopeV2<IosPencilStrokeV2>[];
}

export interface LocalWsValidationResult {
  valid: boolean;
  transport?: LocalTransportKind;
  reason?: string;
}

function parseStrictIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith('0'))) {
      return null;
    }
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/**
 * Validates that a companion WebSocket URL targets ONLY a local loopback/USB or private
 * LAN/Bonjour host. Public and cloud servers are ALWAYS rejected.
 */
export function validateLocalCompanionWsUrl(rawUrl: string): LocalWsValidationResult {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) {
    return { valid: false, reason: 'Empty or oversized URL' };
  }
  if (/[\s\x00-\x1f\x7f\\]/.test(rawUrl)) {
    return { valid: false, reason: 'Malformed whitespace or control characters in URL' };
  }
  const schemeMatch = rawUrl.match(/^(wss?):\/\//i);
  if (!schemeMatch) {
    return { valid: false, reason: 'Companion URL must use ws:// or wss://' };
  }
  const afterScheme = rawUrl.slice(schemeMatch[0].length);
  const authority = afterScheme.split(/[/?#]/)[0] ?? '';
  if (!authority || authority.includes('@')) {
    return { valid: false, reason: 'Invalid authority or embedded credentials' };
  }

  let hostPart = authority;
  let portPart: string | null = null;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close < 0) return { valid: false, reason: 'Unclosed IPv6 host bracket' };
    hostPart = authority.slice(0, close + 1);
    const rest = authority.slice(close + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return { valid: false, reason: 'Invalid IPv6 authority suffix' };
      portPart = rest.slice(1);
    }
  } else {
    const colon = authority.indexOf(':');
    if (colon >= 0) {
      if (authority.indexOf(':', colon + 1) >= 0) {
        return { valid: false, reason: 'Invalid host:port authority' };
      }
      hostPart = authority.slice(0, colon);
      portPart = authority.slice(colon + 1);
    }
  }

  if (
    portPart === null ||
    !/^\d{1,5}$/.test(portPart) ||
    (portPart.length > 1 && portPart.startsWith('0'))
  ) {
    return { valid: false, reason: 'Explicit valid port 1..65535 is required' };
  }
  const portNum = Number(portPart);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return { valid: false, reason: 'Port out of range 1..65535' };
  }

  const lower = hostPart.toLowerCase();
  if (lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]') {
    return { valid: true, transport: 'loopback_usb' };
  }
  if (lower.startsWith('[') && lower.endsWith(']')) {
    const inner = lower.slice(1, -1);
    if (inner.includes('.') || inner.includes('ffff')) {
      return { valid: false, reason: 'IPv4-mapped IPv6 addresses are forbidden' };
    }
    if (/^fe[89ab][0-9a-f]:/i.test(inner) || /^f[cd][0-9a-f]{2}:/i.test(inner)) {
      return { valid: true, transport: 'local_lan' };
    }
    return { valid: false, reason: 'Non-local IPv6 host rejected (local LAN/USB only)' };
  }

  const ipv4 = parseStrictIpv4(lower);
  if (ipv4) {
    const [a, b] = ipv4;
    const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
    const isLinkLocal = a === 169 && b === 254;
    if (isPrivate || isLinkLocal) {
      return { valid: true, transport: 'local_lan' };
    }
    return { valid: false, reason: `Non-local IPv4 host "${lower}" rejected (zero cloud servers)` };
  }

  if (lower.endsWith('.local')) {
    const label = lower.slice(0, -'.local'.length);
    if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      return { valid: true, transport: 'local_lan' };
    }
  }

  return {
    valid: false,
    reason: `Non-local/cloud host "${hostPart}" rejected (local LAN/USB paired companion only)`,
  };
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(b64u: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(b64u)) {
    throw new Error('Invalid base64url QR payload');
  }
  const padded = b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64u.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/** RFC 8785 deterministic canonical JSON for object keys (matching Rust `serde_json_canonicalizer`). */
export function canonicalJsonString(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalJsonString(v)).join(',') + ']';
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonString(rec[k])}`).join(',') + '}';
}

export function encodeIosPairingQrUri(challenge: IosQrPairingChallengeV2): string {
  const wsCheck = validateLocalCompanionWsUrl(challenge.wsUrl);
  if (!wsCheck.valid) {
    throw new Error(`OSI_NON_LOCAL_HOST: ${wsCheck.reason}`);
  }
  const encoded = bytesToBase64Url(new TextEncoder().encode(canonicalJsonString(challenge)));
  return `${IOS_QR_URI_PREFIX}${encoded}`;
}

export function decodeIosPairingQrUri(qrUri: string): IosQrPairingChallengeV2 {
  if (!qrUri.startsWith(IOS_QR_URI_PREFIX)) {
    throw new Error(`OSI_PAIRING_MISMATCH: expected QR URI starting with "${IOS_QR_URI_PREFIX}"`);
  }
  const encoded = qrUri.slice(IOS_QR_URI_PREFIX.length);
  const jsonText = new TextDecoder('utf-8', { fatal: true }).decode(base64UrlToBytes(encoded));
  const parsed = JSON.parse(jsonText) as IosQrPairingChallengeV2;
  if (
    !parsed ||
    parsed.kind !== 'ios.qr_pairing_challenge.v2' ||
    parsed.protocol !== OSI_LIVE_V2_PROTOCOL ||
    typeof parsed.sessionId !== 'string' ||
    typeof parsed.wsUrl !== 'string' ||
    typeof parsed.pairingCode !== 'string' ||
    typeof parsed.hmacSecretB64Url !== 'string' ||
    !Array.isArray(parsed.allowedTools) ||
    parsed.allowedTools.length === 0
  ) {
    throw new Error('OSI_PAIRING_MISMATCH: malformed IosQrPairingChallengeV2 payload');
  }
  const wsCheck = validateLocalCompanionWsUrl(parsed.wsUrl);
  if (!wsCheck.valid) {
    throw new Error(`OSI_NON_LOCAL_HOST: ${wsCheck.reason}`);
  }
  return parsed;
}

export async function sha256HexAsync(input: string | Uint8Array): Promise<string> {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', copy);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  throw new Error('Web Crypto SHA-256 unavailable');
}

export async function buildIosQrPairingAck(
  challenge: IosQrPairingChallengeV2,
  options: {
    deviceName: string;
    iosAppVersion: string;
    pencilGeneration: IosPencilGenerationV2;
    acceptedAtIso?: string;
  },
): Promise<IosQrPairingAckV2> {
  const pairingCodeSha256 = await sha256HexAsync(challenge.pairingCode);
  return {
    kind: 'ios.qr_pairing_ack.v2',
    sessionId: challenge.sessionId,
    deviceName: options.deviceName,
    iosAppVersion: options.iosAppVersion,
    pencilGeneration: options.pencilGeneration,
    pairingCodeSha256,
    acceptedAtIso: options.acceptedAtIso ?? new Date().toISOString(),
  };
}

/**
 * Minimal PointerEvent-compatible interface supporting W3C Pointer Events Level 3
 * Apple Pencil fields (`altitudeAngle`, `azimuthAngle`, `pressure`, `tiltX`, `tiltY`).
 */
export interface PencilPointerEventLike {
  pointerType: string;
  pointerId: number;
  clientX: number;
  clientY: number;
  pressure: number;
  timeStamp: number;
  altitudeAngle?: number;
  azimuthAngle?: number;
  tiltX?: number;
  tiltY?: number;
  getCoalescedEvents?: () => PencilPointerEventLike[];
}

export interface CanvasBoundsLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function deriveAltitudeAndAzimuth(ev: PencilPointerEventLike): {
  altitudeRad: number;
  azimuthRad: number;
} {
  const maxAlt = Math.PI / 2;
  const twoPi = Math.PI * 2;
  if (typeof ev.altitudeAngle === 'number' && Number.isFinite(ev.altitudeAngle)) {
    const altitudeRad = clamp(ev.altitudeAngle, 0, maxAlt);
    let az =
      typeof ev.azimuthAngle === 'number' && Number.isFinite(ev.azimuthAngle)
        ? ev.azimuthAngle
        : 0;
    az = ((az % twoPi) + twoPi) % twoPi;
    return { altitudeRad, azimuthRad: az };
  }

  // Fallback from W3C Pointer Events Level 2 tiltX / tiltY (degrees in [-90, 90])
  const tx = typeof ev.tiltX === 'number' && Number.isFinite(ev.tiltX) ? ev.tiltX : 0;
  const ty = typeof ev.tiltY === 'number' && Number.isFinite(ev.tiltY) ? ev.tiltY : 0;
  if (tx === 0 && ty === 0) {
    return { altitudeRad: maxAlt, azimuthRad: 0 };
  }
  const txRad = (clamp(tx, -89.9, 89.9) * Math.PI) / 180;
  const tyRad = (clamp(ty, -89.9, 89.9) * Math.PI) / 180;
  const tanX = Math.tan(txRad);
  const tanY = Math.tan(tyRad);
  const altitudeRad = clamp(Math.atan(1 / Math.hypot(tanX, tanY)), 0, maxAlt);
  let azimuthRad = Math.atan2(tanY, tanX);
  if (azimuthRad < 0) azimuthRad += twoPi;
  return { altitudeRad, azimuthRad };
}

/**
 * Extracts a normalized `IosPencilPointV2` from a DOM `PointerEvent`.
 * Strictly filters for `pointerType === 'pen'` by default (Apple Pencil palm rejection).
 */
export function extractPencilPointFromPointerEvent(
  ev: PencilPointerEventLike,
  rect: CanvasBoundsLike,
  options?: { allowTouchFallback?: boolean },
): IosPencilPointV2 | null {
  const isPen = ev.pointerType === 'pen';
  if (!isPen && !(options?.allowTouchFallback && ev.pointerType === 'touch')) {
    return null;
  }
  if (!Number.isFinite(rect.width) || rect.width <= 0 || !Number.isFinite(rect.height) || rect.height <= 0) {
    return null;
  }
  const xNorm = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
  const yNorm = clamp((ev.clientY - rect.top) / rect.height, 0, 1);
  const pressure = clamp(ev.pressure > 0 ? ev.pressure : 0.5, 0, 1);
  const { altitudeRad, azimuthRad } = deriveAltitudeAndAzimuth(ev);
  const timestampMs = Math.max(0, Number.isFinite(ev.timeStamp) ? ev.timeStamp : 0);

  return {
    xNorm,
    yNorm,
    pressure,
    altitudeRad,
    azimuthRad,
    timestampMs,
  };
}

export type PencilCompanionStatus = 'idle' | 'pairing' | 'paired' | 'streaming' | 'error';

export interface PencilCompanionSnapshot {
  status: PencilCompanionStatus;
  sessionId: string | null;
  wsUrl: string | null;
  transport: LocalTransportKind | null;
  activeTool: IosPencilToolV2;
  strokesSent: number;
  pointsSent: number;
  lastSeq: number;
  lastError: string | null;
}

export interface PencilCompanionTransport {
  sendEnvelope(envelope: OsiSignedEnvelopeV2<IosPencilStrokeV2>): Promise<void> | void;
  close?: () => void;
}

export interface PencilCompanionSigner {
  validateAndSignBatch(input: PencilStrokeBatchInput): Promise<PencilStrokeBatchResult>;
}

export interface ApplePencilCompanionStreamerOptions {
  session: VerifiedIosPairingSession;
  imageId: string;
  imageSha256: string;
  initialTool?: IosPencilToolV2;
  labelClassId?: number;
  signer: PencilCompanionSigner;
  transport?: PencilCompanionTransport;
  /** Number of buffered move points before auto-flushing a `moved` chunk (default: 8). */
  batchSize?: number;
  onStatusChange?: (snapshot: PencilCompanionSnapshot) => void;
}

/**
 * Streams Apple Pencil pointer events (`pointerType === 'pen'`, pressure, altitudeAngle,
 * azimuthAngle) from iPadOS/iOS to Pixelogy Desktop Studio as signed `osi-live-v2` envelopes
 * over a local-only LAN/USB WebSocket or custom transport.
 */
export class ApplePencilCompanionStreamer {
  private readonly session: VerifiedIosPairingSession;
  private readonly imageId: string;
  private readonly imageSha256: string;
  private readonly signer: PencilCompanionSigner;
  private readonly transport: PencilCompanionTransport | null;
  private readonly batchSize: number;
  private readonly onStatusChange?: (snapshot: PencilCompanionSnapshot) => void;

  private activeTool: IosPencilToolV2;
  private labelClassId?: number;
  private status: PencilCompanionStatus = 'paired';
  private activePointerId: number | null = null;
  private activeStrokeId: string | null = null;
  private bufferedPoints: IosPencilPointV2[] = [];
  private seq = 0;
  private strokesSent = 0;
  private pointsSent = 0;
  private lastError: string | null = null;
  private strokeCounter = 0;
  private detachFn: (() => void) | null = null;

  constructor(options: ApplePencilCompanionStreamerOptions) {
    const wsCheck = validateLocalCompanionWsUrl(options.session.wsUrl);
    if (!wsCheck.valid) {
      throw new Error(`OSI_NON_LOCAL_HOST: ${wsCheck.reason}`);
    }
    this.session = options.session;
    this.imageId = options.imageId;
    this.imageSha256 = options.imageSha256;
    this.signer = options.signer;
    this.transport = options.transport ?? null;
    this.batchSize = Math.max(1, Math.floor(options.batchSize ?? 8));
    this.onStatusChange = options.onStatusChange;
    this.labelClassId = options.labelClassId;

    const preferred = options.initialTool ?? options.session.allowedTools[0] ?? 'sam2_point';
    if (!options.session.allowedTools.includes(preferred)) {
      throw new Error(`Tool "${preferred}" is not enabled in pairing session "${options.session.sessionId}"`);
    }
    this.activeTool = preferred;
  }

  getSnapshot(): PencilCompanionSnapshot {
    return {
      status: this.status,
      sessionId: this.session.sessionId,
      wsUrl: this.session.wsUrl,
      transport: this.session.transport,
      activeTool: this.activeTool,
      strokesSent: this.strokesSent,
      pointsSent: this.pointsSent,
      lastSeq: this.seq,
      lastError: this.lastError,
    };
  }

  setTool(tool: IosPencilToolV2): void {
    if (!this.session.allowedTools.includes(tool)) {
      throw new Error(`Tool "${tool}" is not allowed in pairing session "${this.session.sessionId}"`);
    }
    this.activeTool = tool;
    this.emitStatus();
  }

  setLabelClassId(labelClassId?: number): void {
    this.labelClassId = labelClassId;
  }

  private emitStatus(): void {
    this.onStatusChange?.(this.getSnapshot());
  }

  async handlePointerEvent(
    phase: IosPencilPhaseV2,
    ev: PencilPointerEventLike,
    rect: CanvasBoundsLike,
  ): Promise<OsiSignedEnvelopeV2<IosPencilStrokeV2> | null> {
    if (ev.pointerType !== 'pen') {
      return null;
    }

    if (phase === 'began') {
      const pt = extractPencilPointFromPointerEvent(ev, rect);
      if (!pt) return null;
      this.activePointerId = ev.pointerId;
      this.strokeCounter += 1;
      this.activeStrokeId = `pencil_${this.session.sessionId.slice(0, 8)}_${this.strokeCounter}`;
      this.bufferedPoints = [];
      this.status = 'streaming';
      this.emitStatus();
      return this.flushChunk('began', [pt]);
    }

    if (this.activePointerId !== ev.pointerId || !this.activeStrokeId) {
      return null;
    }

    const rawEvents =
      phase === 'moved' && typeof ev.getCoalescedEvents === 'function'
        ? ev.getCoalescedEvents()
        : [ev];
    const eventsToProcess = rawEvents.length > 0 ? rawEvents : [ev];

    for (const item of eventsToProcess) {
      const pt = extractPencilPointFromPointerEvent(item, rect);
      if (pt) this.bufferedPoints.push(pt);
    }

    if (phase === 'moved') {
      if (this.bufferedPoints.length >= this.batchSize) {
        const pts = this.bufferedPoints.splice(0, this.bufferedPoints.length);
        return this.flushChunk('moved', pts);
      }
      return null;
    }

    // `ended` or `cancelled`
    const pts = this.bufferedPoints.splice(0, this.bufferedPoints.length);
    if (pts.length === 0) {
      const fallbackPt = extractPencilPointFromPointerEvent(ev, rect);
      if (fallbackPt) pts.push(fallbackPt);
    }
    const env = pts.length > 0 ? await this.flushChunk(phase, pts) : null;
    this.activePointerId = null;
    this.activeStrokeId = null;
    this.status = 'paired';
    this.emitStatus();
    return env;
  }

  private async flushChunk(
    phase: IosPencilPhaseV2,
    points: IosPencilPointV2[],
  ): Promise<OsiSignedEnvelopeV2<IosPencilStrokeV2> | null> {
    if (!this.activeStrokeId || points.length === 0) return null;
    const nextSeq = this.seq + 1;
    const stroke: IosPencilStrokeV2 = {
      kind: 'ios.pencil_stroke.v2',
      sessionId: this.session.sessionId,
      imageId: this.imageId,
      imageSha256: this.imageSha256,
      strokeId: this.activeStrokeId,
      seq: nextSeq,
      phase,
      tool: this.activeTool,
      ...(this.labelClassId !== undefined ? { labelClassId: this.labelClassId } : {}),
      points,
    };

    try {
      const batch = await this.signer.validateAndSignBatch({
        strokes: [stroke],
        expectedSessionId: this.session.sessionId,
        expectedImageSha256: this.imageSha256,
        allowedTools: this.session.allowedTools,
        lastAcceptedSeq: this.seq,
        hmacSecret: this.session.hmacSecret,
      });
      const signed = batch.signedEnvelopes[0] ?? null;
      if (signed) {
        this.seq = batch.lastSeq ?? nextSeq;
        this.strokesSent += 1;
        this.pointsSent += points.length;
        this.lastError = null;
        if (this.transport) {
          await this.transport.sendEnvelope(signed);
        }
        this.emitStatus();
      }
      return signed;
    } catch (err) {
      this.status = 'error';
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emitStatus();
      throw err;
    }
  }

  /**
   * Attaches live Apple Pencil pointer listeners to a canvas/overlay element and returns
   * a cleanup detach function.
   */
  attachToElement(element: HTMLElement): () => void {
    this.detach();
    const getRect = () => element.getBoundingClientRect();
    const onDown = (e: PointerEvent) => {
      void this.handlePointerEvent('began', e as unknown as PencilPointerEventLike, getRect()).catch(
        () => {},
      );
    };
    const onMove = (e: PointerEvent) => {
      void this.handlePointerEvent('moved', e as unknown as PencilPointerEventLike, getRect()).catch(
        () => {},
      );
    };
    const onUp = (e: PointerEvent) => {
      void this.handlePointerEvent('ended', e as unknown as PencilPointerEventLike, getRect()).catch(
        () => {},
      );
    };
    const onCancel = (e: PointerEvent) => {
      void this.handlePointerEvent(
        'cancelled',
        e as unknown as PencilPointerEventLike,
        getRect(),
      ).catch(() => {});
    };

    element.addEventListener('pointerdown', onDown, { passive: true });
    element.addEventListener('pointermove', onMove, { passive: true });
    element.addEventListener('pointerup', onUp, { passive: true });
    element.addEventListener('pointercancel', onCancel, { passive: true });

    this.detachFn = () => {
      element.removeEventListener('pointerdown', onDown);
      element.removeEventListener('pointermove', onMove);
      element.removeEventListener('pointerup', onUp);
      element.removeEventListener('pointercancel', onCancel);
      this.detachFn = null;
    };
    return this.detachFn;
  }

  detach(): void {
    this.detachFn?.();
    this.transport?.close?.();
  }
}

/**
 * Creates a strictly local-only WebSocket transport targeting a paired Pixelogy Desktop
 * Studio instance (`ws://127.0.0.1:47881/osi-live-v2` or private LAN/USB address).
 */
export function createLocalWebSocketTransport(wsUrl: string): PencilCompanionTransport {
  const check = validateLocalCompanionWsUrl(wsUrl);
  if (!check.valid) {
    throw new Error(`OSI_NON_LOCAL_HOST: ${check.reason}`);
  }
  if (typeof WebSocket === 'undefined') {
    throw new Error('WebSocket API is unavailable in this runtime');
  }
  const socket = new WebSocket(wsUrl);
  return {
    sendEnvelope(envelope) {
      if (socket.readyState !== WebSocket.OPEN) {
        throw new Error(`Local companion WebSocket is not open (state=${socket.readyState})`);
      }
      socket.send(JSON.stringify(envelope));
    },
    close() {
      socket.close();
    },
  };
}
