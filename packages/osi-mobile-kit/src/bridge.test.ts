import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  consentTokenFor,
  getHostCapabilities,
  getOsiHost,
  invokeOsiPlatform,
  invokeOsiStore,
  invokeStudio,
  isOsiMobileHost,
  isOsiStoreError,
  listenOsiEvent,
  osiPlatform,
  osiStore,
  resolveStudioBinaryUrl,
  type BrokenApp,
  type InstallReceipt,
  type InstalledAppSummary,
  type InstalledApps,
  type OsiHostContext,
  type OsiHostPlatform,
  type OsiStoreError,
  type PermissionPreview,
  type PermissionSet,
  type RollbackReceipt,
  type StudioCapability,
  type WindowIsolationPolicy,
} from './bridge';
import { attachCanvasGestures } from './gestures';

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeHost(overrides: Partial<OsiHostContext> = {}): OsiHostContext {
  return {
    schemaVersion: 1,
    hostVersion: '0.1.0',
    platform: 'ios',
    studioSlug: 'pstash',
    vaultRoot: '~/OSI-Vault',
    safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 },
    applePencilConnected: false,
    returnToHub: vi.fn(),
    openStudio: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('@osi/mobile-kit bridge', () => {
  it('reports no host and no IPC outside Tauri', async () => {
    expect(getOsiHost()).toBeNull();
    expect(isOsiMobileHost()).toBe(false);
    await expect(invokeOsiPlatform('get_system_info')).rejects.toThrow(/unavailable/);
    await expect(invokeOsiStore('list_installed')).rejects.toThrow(/unavailable/);
  });

  it('namespaces shared platform commands as plugin:osi-platform|<cmd>', async () => {
    const invoke = vi.fn(async () => true);
    vi.stubGlobal('window', { __TAURI__: { core: { invoke } } });
    await osiPlatform.setStrictOffline(true);
    expect(invoke).toHaveBeenCalledWith('plugin:osi-platform|set_strict_offline', { enabled: true });
  });

  it('namespaces studio commands only inside the OSI host', async () => {
    const invoke = vi.fn(async () => null);
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    await invokeStudio('pstash', 'open_file', { path: 'a.dna' });
    expect(invoke).toHaveBeenLastCalledWith('open_file', { path: 'a.dna' });

    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
      __OSI_HOST__: makeHost({ studioSlug: 'pstash' }),
    });
    await invokeStudio('pstash', 'open_file', { path: 'a.dna' });
    expect(invoke).toHaveBeenLastCalledWith('plugin:pstash|open_file', { path: 'a.dna' });
  });

  it('swallows haptic failures', async () => {
    await expect(osiPlatform.triggerHaptic('success')).resolves.toBeUndefined();
  });

  it('returns safe Web PWA capabilities when no host is attached', () => {
    expect(getHostCapabilities()).toEqual({
      isolatedWindow: false,
      nativeSidecars: false,
      uvPython: false,
      r2LazyBundles: true,
      strictOfflineEnforced: false,
      customProtocol: 'https',
    });
  });

  it('remains 100% backward compatible with v1 iOS and iPadOS host contexts', () => {
    for (const platform of ['ios', 'ipados'] as const) {
      vi.stubGlobal('window', {
        __OSI_HOST__: makeHost({ schemaVersion: 1, platform }),
      });
      expect(getOsiHost()?.schemaVersion).toBe(1);
      expect(getHostCapabilities()).toEqual({
        isolatedWindow: false,
        nativeSidecars: false,
        uvPython: false,
        r2LazyBundles: false,
        strictOfflineEnforced: true,
        customProtocol: 'tauri',
      });
      expect(resolveStudioBinaryUrl('pstash', './assets/enzyme.wasm')).toBe(
        '/studios/pstash/assets/enzyme.wasm',
      );
      expect(
        new URL(
          resolveStudioBinaryUrl('pstash', './assets/enzyme.wasm'),
          'tauri://localhost/studios/pstash/index.html',
        ).href,
      ).toBe('tauri://localhost/studios/pstash/assets/enzyme.wasm');
    }
  });

  it('honors runtime=pwa and bundled desktop customProtocol=tauri without doubling studio paths', () => {
    vi.stubGlobal('window', {
      __OSI_HOST__: makeHost({ schemaVersion: 1, runtime: 'pwa', platform: 'ios' }),
    });
    expect(getHostCapabilities().customProtocol).toBe('https');
    expect(getHostCapabilities().r2LazyBundles).toBe(true);
    expect(resolveStudioBinaryUrl('sigcurve', 'assets/fit.wasm', { version: '0.3.2' })).toBe(
      'https://bundles.openscienceinfra.com/sigcurve/0.3.2/assets/fit.wasm',
    );

    vi.stubGlobal('window', {
      __OSI_HOST__: makeHost({
        schemaVersion: 2,
        platform: 'macos',
        capabilities: { customProtocol: 'tauri' },
      }),
    });
    expect(resolveStudioBinaryUrl('pstash', 'assets/enzyme.wasm')).toBe(
      '/studios/pstash/assets/enzyme.wasm',
    );
  });

  it('supports v2 desktop capabilities and osiapp:// resolution across macOS, Linux, and Windows', () => {
    const desktopPlatforms: OsiHostPlatform[] = ['macos', 'linux', 'windows'];
    for (const platform of desktopPlatforms) {
      vi.stubGlobal('window', {
        __OSI_HOST__: makeHost({
          schemaVersion: 2,
          platform,
          studioSlug: 'sigcurve',
          capabilities: {
            isolatedWindow: true,
            nativeSidecars: true,
            uvPython: true,
            r2LazyBundles: false,
            strictOfflineEnforced: true,
            customProtocol: 'osiapp',
          },
        }),
      });

      expect(getHostCapabilities()).toEqual({
        isolatedWindow: true,
        nativeSidecars: true,
        uvPython: true,
        r2LazyBundles: false,
        strictOfflineEnforced: true,
        customProtocol: 'osiapp',
      });
      expect(resolveStudioBinaryUrl('sigcurve', 'assets/fit.wasm')).toBe(
        'osiapp://sigcurve/assets/fit.wasm',
      );
      expect(resolveStudioBinaryUrl('figsmith', '/packs/core.fspack')).toBe(
        'osiapp://figsmith/packs/core.fspack',
      );
    }
  });

  it('delegates to host.resolveBinaryUrl when provided for the active studio', () => {
    const resolveBinaryUrl = vi.fn((rel: string) => `osiapp://bondsmith/custom/${rel}`);
    vi.stubGlobal('window', {
      __OSI_HOST__: makeHost({
        schemaVersion: 2,
        platform: 'macos',
        studioSlug: 'bondsmith',
        resolveBinaryUrl,
      }),
    });

    expect(resolveStudioBinaryUrl('bondsmith', './rdkit/RDKit_minimal.wasm')).toBe(
      'osiapp://bondsmith/custom/rdkit/RDKit_minimal.wasm',
    );
    expect(resolveBinaryUrl).toHaveBeenCalledWith('rdkit/RDKit_minimal.wasm');

    // Different studio falls back to protocol resolution rather than leaking active studio prefix
    expect(resolveStudioBinaryUrl('flowcyto', 'assets/fcs.wasm')).toBe(
      'osiapp://flowcyto/assets/fcs.wasm',
    );
  });

  it('resolves Web PWA binary URLs to R2 CDN or GitHub Pages fallback and rejects traversal', () => {
    expect(resolveStudioBinaryUrl('sigcurve', 'index.html', { version: '0.3.2' })).toBe(
      'https://bundles.openscienceinfra.com/sigcurve/0.3.2/index.html',
    );
    expect(
      resolveStudioBinaryUrl('sigcurve', 'index.html', {
        r2BaseUrl: '',
        githubFallbackUrl: 'https://jameshyojaelee.github.io/SigCurve/',
      }),
    ).toBe('https://jameshyojaelee.github.io/SigCurve/index.html');

    expect(() => resolveStudioBinaryUrl('sigcurve', '../secret.bin')).toThrow(/traversal/i);
    expect(() => resolveStudioBinaryUrl('sigcurve', 'assets\\fit.wasm')).toThrow(/forbidden/i);
    expect(() => resolveStudioBinaryUrl('sigcurve', 'assets/%2e%2e/fit.wasm')).toThrow(/forbidden/i);
    expect(() => resolveStudioBinaryUrl('sigcurve', '.hidden/fit.wasm')).toThrow(/hidden/i);

    // Loop 12/13 P1-7: reject version traversal (`..`) and non-HTTPS base URLs
    expect(() => resolveStudioBinaryUrl('pstash', 'index.html', { version: '..' })).toThrow(/Invalid studio bundle version/);
    expect(() => resolveStudioBinaryUrl('pstash', 'index.html', { version: '1.0..2' })).toThrow(/Invalid studio bundle version/);
    expect(() => resolveStudioBinaryUrl('pstash', 'index.html', { r2BaseUrl: 'javascript:alert(1)' })).toThrow(/HTTPS/i);
    expect(() => resolveStudioBinaryUrl('pstash', 'index.html', { r2BaseUrl: 'http://evil.example' })).toThrow(/HTTPS/i);
    expect(() =>
      resolveStudioBinaryUrl('pstash', 'index.html', { r2BaseUrl: '', githubFallbackUrl: 'data:text/html,hi' }),
    ).toThrow(/HTTPS/i);
  });

  it('Loop 12/13 P1-7 & P2-4: invokeStudio validates slug/cmd, listenOsiEvent cleans up leaked callback on error, and attachCanvasGestures handles pen lift + 3->2 pinch re-anchor', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('window', {
      __OSI_HOST__: makeHost({ studioSlug: 'pstash' }),
      __TAURI__: { core: { invoke } },
    });
    for (const badSlug of ['osi-platform', 'osi-store', 'hub', '../bad', 'pstash|evil', 'a:b']) {
      await expect(invokeStudio(badSlug, 'open_file')).rejects.toThrow(/Invalid studio slug/);
    }
    await expect(invokeStudio('pstash', 'bad|cmd')).rejects.toThrow(/Invalid studio command/);
    expect(invoke).not.toHaveBeenCalled();

    // listenOsiEvent must unregister callback if plugin:event|listen rejects
    const unregisterCallback = vi.fn();
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        transformCallback: vi.fn(() => 77),
        unregisterCallback,
        invoke: vi.fn(async () => {
          throw new Error('listen denied');
        }),
      },
    });
    await expect(listenOsiEvent('osi:test', () => {})).rejects.toThrow(/listen denied/);
    expect(unregisterCallback).toHaveBeenCalledWith(77);

    // attachCanvasGestures: pen lifting outside element (on window) clears penActive; 3->2 lift re-anchors pinch
    const listeners = new Map<string, Set<(e: Event) => void>>();
    const winListeners = new Map<string, Set<(e: Event) => void>>();
    const addL = (m: Map<string, Set<(e: Event) => void>>, t: string, fn: (e: Event) => void) => {
      if (!m.has(t)) m.set(t, new Set());
      m.get(t)!.add(fn);
    };
    const delL = (m: Map<string, Set<(e: Event) => void>>, t: string, fn: (e: Event) => void) => {
      m.get(t)?.delete(fn);
    };
    const emit = (m: Map<string, Set<(e: Event) => void>>, t: string, ev: unknown) => {
      for (const fn of m.get(t) ?? []) fn(ev as Event);
    };
    vi.stubGlobal('window', {
      addEventListener: (t: string, fn: (e: Event) => void) => addL(winListeners, t, fn),
      removeEventListener: (t: string, fn: (e: Event) => void) => delL(winListeners, t, fn),
    });
    const fakeEl = {
      addEventListener: (t: string, fn: (e: Event) => void) => addL(listeners, t, fn),
      removeEventListener: (t: string, fn: (e: Event) => void) => delL(listeners, t, fn),
      setPointerCapture: vi.fn(),
      hasPointerCapture: vi.fn(() => false),
      releasePointerCapture: vi.fn(),
    } as unknown as HTMLElement;

    const pinchEvents: Array<{ scaleDelta: number; panDeltaX: number; panDeltaY: number }> = [];
    const detach = attachCanvasGestures(fakeEl, {
      onPinchZoom: (ev) => pinchEvents.push(ev),
    });

    // Pen down on element, then lifts outside (only window receives pointerup)
    emit(listeners, 'pointerdown', { pointerId: 1, pointerType: 'pen', clientX: 10, clientY: 10 });
    emit(winListeners, 'pointerup', { pointerId: 1, pointerType: 'pen', clientX: 500, clientY: 500 });

    // Touch pinch must work again (penActive was cleared!) and 3->2 finger lift must NOT jump
    emit(listeners, 'pointerdown', { pointerId: 10, pointerType: 'touch', clientX: 0, clientY: 0 });
    emit(listeners, 'pointerdown', { pointerId: 11, pointerType: 'touch', clientX: 100, clientY: 0 });
    emit(listeners, 'pointerdown', { pointerId: 12, pointerType: 'touch', clientX: 400, clientY: 400 });
    // Lift finger 10 -> fingers 11 (100,0) and 12 (400,400) remain; baseline must re-anchor!
    emit(listeners, 'pointerup', { pointerId: 10, pointerType: 'touch', clientX: 0, clientY: 0 });
    // Tiny zero-movement pointermove on finger 11 -> must yield scaleDelta === 1, panDelta === 0 (no jump!)
    emit(listeners, 'pointermove', { pointerId: 11, pointerType: 'touch', clientX: 100, clientY: 0 });
    expect(pinchEvents).toHaveLength(1);
    expect(pinchEvents[0]!.scaleDelta).toBeCloseTo(1, 6);
    expect(pinchEvents[0]!.panDeltaX).toBeCloseTo(0, 6);
    expect(pinchEvents[0]!.panDeltaY).toBeCloseTo(0, 6);
    detach();
  });

  it('routes osiStore commands through plugin:osi-store|store_* matching tauri-plugin-osi-store', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('window', { __TAURI__: { core: { invoke } } });

    await osiStore.listInstalled();
    expect(invoke).toHaveBeenLastCalledWith('plugin:osi-store|store_list_installed', undefined);

    await osiStore.previewPermissionDiff('sigcurve', '0.4.0');
    expect(invoke).toHaveBeenLastCalledWith('plugin:osi-store|store_preview_permission_diff', {
      appId: 'sigcurve',
      version: '0.4.0',
    });

    const consent = {
      appId: 'sigcurve',
      oldVersion: '0.3.2',
      newVersion: '0.4.0',
      diffSha256: 'a'.repeat(64),
    };
    await osiStore.installVerified('sigcurve', '0.4.0', consent);
    expect(invoke).toHaveBeenLastCalledWith('plugin:osi-store|store_install_verified', {
      appId: 'sigcurve',
      version: '0.4.0',
      consent,
    });

    await osiStore.rollbackApp('sigcurve');
    expect(invoke).toHaveBeenLastCalledWith('plugin:osi-store|store_rollback_app', {
      appId: 'sigcurve',
    });

    await osiStore.getWindowIsolationPolicy('sigcurve');
    expect(invoke).toHaveBeenLastCalledWith(
      'plugin:osi-store|store_get_window_isolation_policy',
      { appId: 'sigcurve' },
    );
  });
});

/**
 * Payloads that `serde_json` wrote from the real Rust structs, after a real signed install,
 * upgrade preview and rollback of a test bundle. Temporary paths, the tool and command lists and
 * the initialization script are shortened; no key was added, removed or renamed.
 */
describe('osiStore responses match the Rust serde structs 1:1', () => {
  const installedApps: InstalledApps = {
    apps: [
      {
        id: 'sigcurve',
        installedAtIso: '2026-12-23T20:35:56.896883154Z',
        permissions: {
          networkAllowlist: ['api.notion.com'],
          privacyFloor: 'summary_only',
          subprocess: true,
          vaultRead: ['Chemistry/**', 'Cytometry/**', 'Imaging/**', 'Raw/**', 'Stats/**'],
          vaultWrite: ['Figures/**', 'Handoff/**', 'Stats/**'],
        },
        previousVersion: '0.3.2',
        runtime: 'mcp-stdio',
        sha256: 'fd6de320fe3623a76dbaefcc2213c05ce47fe5ac6308ea9ba3bc6ba98085e97b',
        version: '0.4.0',
      },
    ],
    broken: [
      {
        error: {
          code: 'NOT_FOUND',
          executed: false,
          message: 'App is not installed',
          schemaVersion: 'error.v1',
        },
        id: 'brokenapp',
      },
    ],
  };
  const firstInstall: PermissionPreview = {
    addedNetworkAllowlist: ['api.notion.com'],
    addedVaultRead: ['Chemistry/**', 'Cytometry/**', 'Imaging/**', 'Raw/**', 'Stats/**'],
    addedVaultWrite: ['Figures/**', 'Handoff/**', 'Stats/**'],
    appId: 'sigcurve',
    diffSha256: '04643155e602c3cbf5de9e63fa1d0a40ef28d443bdf7c362549d40d08f4fb3a3',
    firstInstall: true,
    fromVersion: null,
    privacyFloorRelaxed: true,
    reasons: ['Reads vault files: Chemistry/**, Cytometry/**, Imaging/**, Raw/**, Stats/**', 'Writes vault files: Figures/**, Handoff/**, Stats/**', 'Connects to: api.notion.com', 'Lowers its privacy floor from strict_offline to summary_only'],
    removedNetworkAllowlist: [],
    removedVaultRead: [],
    removedVaultWrite: [],
    requiresConsent: false,
    requiresReconsent: true,
    subprocessEscalated: false,
    toVersion: '0.3.2',
  };
  const upgrade: PermissionPreview = {
    addedNetworkAllowlist: [],
    addedVaultRead: [],
    addedVaultWrite: [],
    appId: 'sigcurve',
    diffSha256: '406800169cd48c7436c9a98b7829ef2f027d97ba5f0d37fff089c6d12f815d91',
    firstInstall: false,
    fromVersion: '0.3.2',
    privacyFloorRelaxed: false,
    reasons: ['Starts other programs on this computer'],
    removedNetworkAllowlist: [],
    removedVaultRead: [],
    removedVaultWrite: [],
    requiresConsent: true,
    requiresReconsent: true,
    subprocessEscalated: true,
    toVersion: '0.4.0',
  };
  const installReceipt: InstallReceipt = {
    appId: 'sigcurve',
    bundleSha256: 'e07d70f8ea529e9d2b814e519025e73ec1d7cbd9acc0917c770392853921d0f8',
    installDir: '/home/lab/.osi/apps/sigcurve/0.3.2',
    manifestSha256: '71773b61f7e20561fdc2403e28f2f6c2d38378feb2c97c540892ef9b6e964198',
    targetsVersion: 1,
    toolManifestSha256: '9f5c3abc42d71bf5f52d9edf663132f61e4565089d05e1b9f1c8115637e2dac4',
    version: '0.3.2',
  };
  const rollbackReceipt: RollbackReceipt = {
    activeVersion: '0.3.2',
    appId: 'sigcurve',
  };
  const isolationPolicy: WindowIsolationPolicy = {
    appId: 'sigcurve',
    capability: {
      commands: ['osi-store:proxy_eln_request', 'osi:accept_handoff', 'osi:get_job_status'],
      identifier: 'studio-sigcurve',
      networkAllowlist: ['api.notion.com'],
      tools: ['apply_ai_patch', 'apply_transform', 'audit_peer_review'],
      windowLabel: 'studio-sigcurve',
    },
    dataStoreIdentifier: [26, 57, 56, 151, 223, 229, 175, 234, 108, 222, 249, 71, 94, 10, 33, 187],
    initializationScript: '(() => { /* host context */ })();',
    label: 'studio-sigcurve',
    profileDir: '/home/lab/.osi/profiles/sigcurve',
    strictOffline: false,
    url: 'osiapp://sigcurve/index.html',
    version: '0.4.0',
    withGlobalTauri: false,
  };
  const refusal: OsiStoreError = {
    code: 'APPROVAL_REQUIRED',
    executed: false,
    message: 'This version asks for new permissions; review the permission diff and consent to it',
    schemaVersion: 'error.v1',
  };

  /** `fields` must name every key of `T`, so a type that drifts from the payload fails either here or in tsc. */
  const expectFields = <T extends object>(payload: T, fields: Record<keyof T, true>) => {
    expect(Object.keys(payload).sort()).toEqual(Object.keys(fields).sort());
    for (const key of Object.keys(fields) as Array<keyof T>) {
      expect(payload[key], String(key)).not.toBeUndefined();
    }
  };

  const reply = (payload: unknown) => {
    // Through JSON, as Tauri sends it.
    const invoke = vi.fn(async () => JSON.parse(JSON.stringify(payload)));
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
  };

  const PREVIEW_FIELDS: Record<keyof PermissionPreview, true> = {
    appId: true,
    fromVersion: true,
    toVersion: true,
    firstInstall: true,
    requiresConsent: true,
    requiresReconsent: true,
    addedVaultRead: true,
    addedVaultWrite: true,
    addedNetworkAllowlist: true,
    removedVaultRead: true,
    removedVaultWrite: true,
    removedNetworkAllowlist: true,
    subprocessEscalated: true,
    privacyFloorRelaxed: true,
    reasons: true,
    diffSha256: true,
  };

  it('store_list_installed -> InstalledApps { apps, broken }', async () => {
    reply(installedApps);
    const listed = await osiStore.listInstalled();
    expectFields<InstalledApps>(listed, { apps: true, broken: true });
    expectFields<InstalledAppSummary>(listed.apps[0]!, {
      id: true,
      version: true,
      previousVersion: true,
      runtime: true,
      sha256: true,
      installedAtIso: true,
      permissions: true,
    });
    expectFields<PermissionSet>(listed.apps[0]!.permissions, {
      vaultRead: true,
      vaultWrite: true,
      networkAllowlist: true,
      subprocess: true,
      privacyFloor: true,
    });
    expectFields<BrokenApp>(listed.broken[0]!, { id: true, error: true });
    expect(isOsiStoreError(listed.broken[0]!.error)).toBe(true);
    expect(listed).toEqual(installedApps);
  });

  it('store_preview_permission_diff -> flat PermissionPreview with a top-level diffSha256', async () => {
    reply(firstInstall);
    const first = await osiStore.previewPermissionDiff('sigcurve', '0.3.2');
    expectFields<PermissionPreview>(first, PREVIEW_FIELDS);
    expect(first).toMatchObject({ fromVersion: null, firstInstall: true, requiresConsent: false });
    expect(consentTokenFor(first)).toBeNull();

    reply(upgrade);
    const next = await osiStore.previewPermissionDiff('sigcurve', '0.4.0');
    expectFields<PermissionPreview>(next, PREVIEW_FIELDS);
    expect(next.diffSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(next).not.toHaveProperty('diff');
    expect(next).not.toHaveProperty('consentToken');
    expect(consentTokenFor(next)).toEqual({
      appId: 'sigcurve',
      oldVersion: '0.3.2',
      newVersion: '0.4.0',
      diffSha256: upgrade.diffSha256,
    });
  });

  it('store_install_verified -> InstallReceipt', async () => {
    reply(installReceipt);
    expectFields<InstallReceipt>(await osiStore.installVerified('sigcurve', '0.3.2'), {
      appId: true,
      version: true,
      targetsVersion: true,
      installDir: true,
      bundleSha256: true,
      manifestSha256: true,
      toolManifestSha256: true,
    });
  });

  it('store_rollback_app -> RollbackReceipt { appId, activeVersion }', async () => {
    reply(rollbackReceipt);
    const receipt = await osiStore.rollbackApp('sigcurve');
    expectFields<RollbackReceipt>(receipt, { appId: true, activeVersion: true });
    expect(receipt.activeVersion).toBe('0.3.2');
  });

  it('store_get_window_isolation_policy -> WindowIsolationPolicy', async () => {
    reply(isolationPolicy);
    const policy = await osiStore.getWindowIsolationPolicy('sigcurve');
    expectFields<WindowIsolationPolicy>(policy, {
      appId: true,
      version: true,
      label: true,
      url: true,
      profileDir: true,
      dataStoreIdentifier: true,
      withGlobalTauri: true,
      strictOffline: true,
      capability: true,
      initializationScript: true,
    });
    expectFields<StudioCapability>(policy.capability, {
      identifier: true,
      windowLabel: true,
      commands: true,
      tools: true,
      networkAllowlist: true,
    });
    expect(policy.dataStoreIdentifier).toHaveLength(16);
  });

  it('recognizes the error.v1 object that a refused command rejects with', async () => {
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke: vi.fn(() => Promise.reject(refusal)) },
    });
    const error: unknown = await osiStore.installVerified('sigcurve', '0.4.0').catch((e: unknown) => e);
    expect(isOsiStoreError(error) && error.code).toBe('APPROVAL_REQUIRED');
    expect(isOsiStoreError(new Error('plugin osi-store not found'))).toBe(false);
    expect(isOsiStoreError('plugin osi-store not found')).toBe(false);
  });
});
