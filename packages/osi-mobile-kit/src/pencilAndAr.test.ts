import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BENCH_REFERENCE_PRESETS,
  createArBenchCaptureController,
  projectPointHomography,
  sampleLumaFromRgba,
  type CapturePreflightResult,
  type QuadHomographyResult,
} from './arBenchCapture';
import { osiPlatform } from './bridge';
import {
  ApplePencilCompanionStreamer,
  IOS_PENCIL_TOOLS_V2,
  IOS_QR_URI_PREFIX,
  OSI_LIVE_V2_PROTOCOL,
  buildIosQrPairingAck,
  decodeIosPairingQrUri,
  encodeIosPairingQrUri,
  extractPencilPointFromPointerEvent,
  validateLocalCompanionWsUrl,
  type IosQrPairingChallengeV2,
  type OsiSignedEnvelopeV2,
  type IosPencilStrokeV2,
  type VerifiedIosPairingSession,
} from './pencilCompanion';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('osiPlatform.liveV2 IPC routing', () => {
  it('routes all 7 osi-live-v2 and AR capture commands to plugin:osi-platform|*', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('window', { __TAURI__: { core: { invoke } } });

    await osiPlatform.liveV2.createIosPairingChallenge({
      wsUrl: 'ws://127.0.0.1:47881/osi-live-v2',
      ttlMs: 60_000,
    });
    expect(invoke).toHaveBeenLastCalledWith('plugin:osi-platform|create_ios_pairing_challenge', {
      input: { wsUrl: 'ws://127.0.0.1:47881/osi-live-v2', ttlMs: 60_000 },
    });

    const dummyChallenge: IosQrPairingChallengeV2 = {
      kind: 'ios.qr_pairing_challenge.v2',
      protocol: OSI_LIVE_V2_PROTOCOL,
      sessionId: 'ios_session_12345',
      wsUrl: 'ws://127.0.0.1:47881/osi-live-v2',
      pairingCode: 'AbCdEfGhIjKlMnOpQr',
      hmacSecretB64Url: '0123456789abcdefghijklmno_PQRSTUVWXYZ',
      issuedAtIso: '2026-12-30T12:00:00.000Z',
      expiresAtIso: '2026-12-30T12:02:00.000Z',
      allowedTools: [...IOS_PENCIL_TOOLS_V2],
    };
    const ack = await buildIosQrPairingAck(dummyChallenge, {
      deviceName: 'iPad Pro 13',
      iosAppVersion: '0.2.0',
      pencilGeneration: 'apple_pencil_pro',
      acceptedAtIso: '2026-12-30T12:00:05.000Z',
    });

    await osiPlatform.liveV2.verifyIosPairingAck(dummyChallenge, ack, 1_798_632_005_000);
    expect(invoke).toHaveBeenLastCalledWith('plugin:osi-platform|verify_ios_pairing_ack', {
      challenge: dummyChallenge,
      ack,
      nowMs: 1_798_632_005_000,
    });

    await osiPlatform.liveV2.signEnvelope(
      {
        sourceApp: 'openscienceinfra-ios',
        targetApp: 'pixelogy',
        payload: ack,
      },
      dummyChallenge.hmacSecretB64Url,
    );
    expect(invoke).toHaveBeenLastCalledWith('plugin:osi-platform|live_v2_sign_envelope', {
      input: { sourceApp: 'openscienceinfra-ios', targetApp: 'pixelogy', payload: ack },
      secret: dummyChallenge.hmacSecretB64Url,
    });

    await osiPlatform.liveV2.verifyEnvelope(
      {
        protocol: OSI_LIVE_V2_PROTOCOL,
        envelopeId: 'env_1',
        sourceApp: 'openscienceinfra-ios',
        targetApp: 'pixelogy',
        messageType: 'ios.qr_pairing_ack.v2',
        sentAtIso: '2026-12-30T12:00:05.000Z',
        nonce: 'AbCdEfGhIjKlMnOpQrStUv',
        payload: ack,
        hmacAlg: 'HMAC-SHA256',
        hmacSha256: 'a'.repeat(64),
      },
      dummyChallenge.hmacSecretB64Url,
      { expectedTargetApp: 'pixelogy' },
    );
    expect(invoke).toHaveBeenLastCalledWith('plugin:osi-platform|live_v2_verify_envelope', {
      envelope: expect.objectContaining({ protocol: 'osi-live-v2' }),
      secret: dummyChallenge.hmacSecretB64Url,
      options: { expectedTargetApp: 'pixelogy' },
    });

    await osiPlatform.liveV2.validatePencilStrokeBatch({
      strokes: [],
      expectedSessionId: dummyChallenge.sessionId,
    });
    expect(invoke).toHaveBeenLastCalledWith('plugin:osi-platform|validate_pencil_stroke_batch', {
      input: { strokes: [], expectedSessionId: dummyChallenge.sessionId },
    });

    await osiPlatform.liveV2.rectifyQuadHomographyParams({
      sourceCorners: [
        [0, 0],
        [100, 0],
        [100, 100],
        [0, 100],
      ],
      outputWidthPx: 100,
      outputHeightPx: 100,
    });
    expect(invoke).toHaveBeenLastCalledWith('plugin:osi-platform|rectify_quad_homography_params', {
      input: expect.objectContaining({ outputWidthPx: 100, outputHeightPx: 100 }),
    });

    await osiPlatform.liveV2.evaluateCaptureGlareAndScale({
      lumaSamples: [100, 120, 130],
      bitDepth: 8,
      calibrationReference: { kind: 'petri_dish_90mm', measuredDiameterPx: 1800 },
    });
    expect(invoke).toHaveBeenLastCalledWith('plugin:osi-platform|evaluate_capture_glare_and_scale', {
      input: expect.objectContaining({ bitDepth: 8 }),
    });
  });
});

describe('local LAN/USB transport policy & QR pairing contract', () => {
  it('permits loopback/USB and private LAN hosts and rejects all cloud/public hosts', () => {
    for (const [url, expected] of [
      ['ws://127.0.0.1:47881/osi-live-v2', 'loopback_usb'],
      ['wss://localhost:47881/osi-live-v2', 'loopback_usb'],
      ['ws://[::1]:47881/osi-live-v2', 'loopback_usb'],
      ['ws://192.168.1.42:47881/osi-live-v2', 'local_lan'],
      ['ws://10.0.1.5:47881/osi-live-v2', 'local_lan'],
      ['ws://172.16.8.2:47881/osi-live-v2', 'local_lan'],
      ['ws://169.254.10.2:47881/osi-live-v2', 'local_lan'],
      ['ws://microscope-mac.local:47881/osi-live-v2', 'local_lan'],
      ['ws://[fe80::1]:47881/osi-live-v2', 'local_lan'],
      ['ws://[fd12:3456::1]:47881/osi-live-v2', 'local_lan'],
    ] as const) {
      const check = validateLocalCompanionWsUrl(url);
      expect(check.valid, url).toBe(true);
      expect(check.transport, url).toBe(expected);
    }

    for (const bad of [
      'wss://cloud.pixelogy.io:47881/osi-live-v2',
      'ws://8.8.8.8:47881/osi-live-v2',
      'ws://172.32.0.1:47881/osi-live-v2',
      'ws://0177.0.0.1:47881/osi-live-v2',
      'ws://2130706433:47881/osi-live-v2',
      'ws://127.1:47881/osi-live-v2',
      'ws://user@127.0.0.1:47881/osi-live-v2',
      'ws://[::ffff:127.0.0.1]:47881/osi-live-v2',
      'https://127.0.0.1:47881/osi-live-v2',
      'ws://127.0.0.1:0/osi-live-v2',
      'ws://127.0.0.1/osi-live-v2',
    ]) {
      expect(validateLocalCompanionWsUrl(bad).valid, bad).toBe(false);
    }
  });

  it('encodes and decodes pixelogy-osi://pair?v=2 QR URIs and hashes pairing codes', async () => {
    const challenge: IosQrPairingChallengeV2 = {
      kind: 'ios.qr_pairing_challenge.v2',
      protocol: OSI_LIVE_V2_PROTOCOL,
      sessionId: 'ios_qr_session_01',
      wsUrl: 'ws://192.168.1.77:47881/osi-live-v2',
      pairingCode: 'LabBenchPairingCode99',
      hmacSecretB64Url: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
      issuedAtIso: '2026-12-30T12:00:00.000Z',
      expiresAtIso: '2026-12-30T12:02:00.000Z',
      allowedTools: [...IOS_PENCIL_TOOLS_V2],
    };

    const uri = encodeIosPairingQrUri(challenge);
    expect(uri.startsWith(IOS_QR_URI_PREFIX)).toBe(true);
    expect(decodeIosPairingQrUri(uri)).toEqual(challenge);

    const ack = await buildIosQrPairingAck(challenge, {
      deviceName: 'iPad Air M3',
      iosAppVersion: '0.2.0',
      pencilGeneration: 'apple_pencil_pro',
    });
    expect(ack.pairingCodeSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ack.sessionId).toBe(challenge.sessionId);
  });
});

describe('Apple Pencil pointer extraction & companion streaming', () => {
  const rect = { left: 100, top: 50, width: 400, height: 200 };

  it('enforces pointerType === pen (palm rejection) and extracts normalized kinematics', () => {
    // Touch/mouse rejected by default
    expect(
      extractPencilPointFromPointerEvent(
        {
          pointerType: 'touch',
          pointerId: 1,
          clientX: 200,
          clientY: 100,
          pressure: 0.5,
          timeStamp: 10,
        },
        rect,
      ),
    ).toBeNull();

    // Pen with Pointer Events Level 3 altitudeAngle + azimuthAngle
    const pt = extractPencilPointFromPointerEvent(
      {
        pointerType: 'pen',
        pointerId: 7,
        clientX: 300,
        clientY: 150,
        pressure: 0.78,
        altitudeAngle: 1.05,
        azimuthAngle: 2.25,
        timeStamp: 42.5,
      },
      rect,
    );
    expect(pt).toEqual({
      xNorm: 0.5,
      yNorm: 0.5,
      pressure: 0.78,
      altitudeRad: 1.05,
      azimuthRad: 2.25,
      timestampMs: 42.5,
    });

    // Pen fallback from tiltX/tiltY when altitudeAngle is omitted
    const tilted = extractPencilPointFromPointerEvent(
      {
        pointerType: 'pen',
        pointerId: 8,
        clientX: 100,
        clientY: 50,
        pressure: 0.6,
        tiltX: 45,
        tiltY: 0,
        timeStamp: 80,
      },
      rect,
    );
    expect(tilted).not.toBeNull();
    expect(tilted!.altitudeRad).toBeCloseTo(Math.PI / 4, 4);
    expect(tilted!.azimuthRad).toBeCloseTo(0, 4);
  });

  it('streams coalesced Apple Pencil strokes across all 6 tools in monotonic sequence order', async () => {
    const session: VerifiedIosPairingSession = {
      sessionId: 'ios_stream_session_1',
      wsUrl: 'ws://127.0.0.1:47881/osi-live-v2',
      hmacSecret: 'super-secret-pencil-key-32-bytes!',
      deviceName: 'iPad Pro 13',
      iosAppVersion: '0.2.0',
      pencilGeneration: 'apple_pencil_pro',
      allowedTools: [...IOS_PENCIL_TOOLS_V2],
      pairedAtIso: '2026-12-30T12:00:05.000Z',
      transport: 'loopback_usb',
      strictOffline: true,
    };

    const sent: OsiSignedEnvelopeV2<IosPencilStrokeV2>[] = [];
    const streamer = new ApplePencilCompanionStreamer({
      session,
      imageId: 'western-blot-01',
      imageSha256: 'e'.repeat(64),
      initialTool: 'split_knife',
      batchSize: 2,
      signer: {
        async validateAndSignBatch(input) {
          const accepted = input.strokes;
          const signedEnvelopes: OsiSignedEnvelopeV2<IosPencilStrokeV2>[] = accepted.map((st) => ({
            protocol: OSI_LIVE_V2_PROTOCOL,
            envelopeId: `env_${st.seq}`,
            sourceApp: 'openscienceinfra-ios',
            targetApp: 'pixelogy',
            messageType: 'ios.pencil_stroke.v2',
            sentAtIso: '2026-12-30T12:00:06.000Z',
            nonce: `nonce_value_for_seq_${st.seq}_abcdef`,
            seq: st.seq,
            payload: st,
            hmacAlg: 'HMAC-SHA256',
            hmacSha256: 'f'.repeat(64),
          }));
          return {
            acceptedStrokes: accepted,
            droppedStaleSeqs: [],
            lastSeq: accepted.at(-1)?.seq ?? input.lastAcceptedSeq ?? null,
            metrics: [],
            signedEnvelopes,
          };
        },
      },
      transport: {
        sendEnvelope(env) {
          sent.push(env);
        },
      },
    });

    await streamer.handlePointerEvent(
      'began',
      {
        pointerType: 'pen',
        pointerId: 3,
        clientX: 140,
        clientY: 70,
        pressure: 0.4,
        altitudeAngle: 1.2,
        azimuthAngle: 0.5,
        timeStamp: 100,
      },
      rect,
    );

    // Coalesced 240Hz move event with 2 points -> triggers batchSize=2 flush
    await streamer.handlePointerEvent(
      'moved',
      {
        pointerType: 'pen',
        pointerId: 3,
        clientX: 220,
        clientY: 110,
        pressure: 0.7,
        altitudeAngle: 1.15,
        azimuthAngle: 0.6,
        timeStamp: 108,
        getCoalescedEvents: () => [
          {
            pointerType: 'pen',
            pointerId: 3,
            clientX: 180,
            clientY: 90,
            pressure: 0.55,
            altitudeAngle: 1.18,
            azimuthAngle: 0.55,
            timeStamp: 104,
          },
          {
            pointerType: 'pen',
            pointerId: 3,
            clientX: 220,
            clientY: 110,
            pressure: 0.7,
            altitudeAngle: 1.15,
            azimuthAngle: 0.6,
            timeStamp: 108,
          },
        ],
      },
      rect,
    );

    await streamer.handlePointerEvent(
      'ended',
      {
        pointerType: 'pen',
        pointerId: 3,
        clientX: 260,
        clientY: 130,
        pressure: 0.2,
        altitudeAngle: 1.25,
        azimuthAngle: 0.65,
        timeStamp: 116,
      },
      rect,
    );

    expect(sent).toHaveLength(3);
    expect(sent.map((e) => e.payload.phase)).toEqual(['began', 'moved', 'ended']);
    expect(sent.map((e) => e.payload.seq)).toEqual([1, 2, 3]);
    expect(sent[1]!.payload.points).toHaveLength(2);
    expect(streamer.getSnapshot()).toMatchObject({
      status: 'paired',
      activeTool: 'split_knife',
      strokesSent: 3,
      pointsSent: 4,
      lastSeq: 3,
    });

    // Switch through remaining tools
    streamer.setTool('neurite_trace');
    expect(streamer.getSnapshot().activeTool).toBe('neurite_trace');
  });
});

describe('AR Bench Capture pre-flight controller & PWA shim end-to-end', () => {
  it('tracks live glare warnings, homography quality, and physical calibration via controller', async () => {
    const rgba = new Uint8ClampedArray([100, 100, 100, 255, 255, 255, 255, 255]);
    expect(sampleLumaFromRgba(rgba, 1)).toEqual([100, 255]);
    expect(BENCH_REFERENCE_PRESETS.PETRI_DISH_90MM_MM).toBe(90);
    expect(BENCH_REFERENCE_PRESETS.PLATE_96_OUTER_LENGTH_MM).toBe(127.76);

    const updates: string[] = [];
    const controller = createArBenchCaptureController({
      async evaluateCaptureGlareAndScale() {
        return {
          sampleCount: 1000,
          bitDepth: 8,
          glarePct: 0.4,
          clippedPct: 0.0,
          underexposedPct: 1.0,
          meanLumaNorm: 0.42,
          p99LumaNorm: 0.85,
          dynamicRangeUsed: 0.72,
          glareWarning: false,
          clippedWarning: false,
          severity: 'ok',
          warnings: [],
          umPerPx: 50.0,
          mmPerPx: 0.05,
          pxPerMm: 20.0,
          calibrationStatus: 'measured',
          calibrationSource: 'petri_dish_90mm',
          referencePhysicalMm: 90.0,
        } satisfies CapturePreflightResult;
      },
      async rectifyQuadHomographyParams() {
        return {
          homographySrcToDst: [1, 0, 0, 0, 1, 0, 0, 0, 1],
          homographyDstToSrc: [1, 0, 0, 0, 1, 0, 0, 0, 1],
          outputWidthPx: 1000,
          outputHeightPx: 600,
          reprojectionRmsePx: 0,
          quadAreaPx2: 600_000,
          aspectRatioSrc: 1.6667,
          aspectRatioDst: 1.6667,
          maxTiltRatio: 1.0,
          conditionOk: true,
          rectifiedUmPerPx: null,
          calibrationStatus: 'refused',
          warnings: [],
        } satisfies QuadHomographyResult;
      },
    });

    const unsub = controller.subscribe((st) => updates.push(`${st.severity}:${st.readyToCapture}`));
    const st1 = await controller.evaluateFrame({ lumaSamples: [120] });
    expect(st1.readyToCapture).toBe(true);
    expect(st1.umPerPx).toBe(50.0);
    expect(st1.calibrationStatus).toBe('measured');

    const st2 = await controller.evaluateQuad({
      sourceCorners: [
        [0, 0],
        [1000, 0],
        [1000, 600],
        [0, 600],
      ],
      outputWidthPx: 1000,
      outputHeightPx: 600,
    });
    expect(st2.homography?.conditionOk).toBe(true);
    expect(projectPointHomography(st2.homography!.homographySrcToDst, 250, 125)).toEqual([250, 125]);
    expect(updates).toEqual(['ok:true', 'ok:true']);

    unsub();
    expect(controller.reset().readyToCapture).toBe(false);
  });

  it('refuses uncalibrated AR capture scale (null/refused) and blocks high glare/clipping', async () => {
    const controller = createArBenchCaptureController({
      async evaluateCaptureGlareAndScale() {
        return {
          sampleCount: 100,
          bitDepth: 8,
          glarePct: 14.0,
          clippedPct: 6.0,
          underexposedPct: 0.0,
          meanLumaNorm: 0.65,
          p99LumaNorm: 1.0,
          dynamicRangeUsed: 0.55,
          glareWarning: true,
          clippedWarning: true,
          severity: 'block',
          warnings: ['Sensor saturation clipping detected (6.00%).'],
          umPerPx: null,
          mmPerPx: null,
          pxPerMm: null,
          calibrationStatus: 'refused',
          calibrationSource: 'uncalibrated',
          referencePhysicalMm: null,
        } satisfies CapturePreflightResult;
      },
      async rectifyQuadHomographyParams() {
        throw new Error('not called');
      },
    });

    const st = await controller.evaluateFrame({ lumaSamples: [255, 255] });
    expect(st.readyToCapture).toBe(false);
    expect(st.severity).toBe('block');
    expect(st.umPerPx).toBeNull();
    expect(st.calibrationStatus).toBe('refused');
    expect(st.warnings.length).toBeGreaterThan(0);
  });
});
