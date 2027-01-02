import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { InstalledApps, InstallReceipt, OsiStoreError, PermissionPreview } from '@osi/mobile-kit';
import { DEFAULT_R2_REGISTRY, type RegistryV2 } from '../lib/registryLoader';
import { STUDIOS } from '../lib/studios';
import { StoreCatalog } from './StoreCatalog';

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

/** Claims that are false unless a host really installed something. */
const FALSE_CLAIM = /SHA-256 verified|verified & installed|\binstalled\b(?! in OpenScienceInfra| signed packages)/i;
const page = () => screen.getByTestId('store-catalog').textContent ?? '';

describe('StoreCatalog ("Catalog" Tab)', () => {
  it('filters apps across Web, Desktop, and CLI runtimes and disciplines', () => {
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" />);
    expect(screen.getByTestId('store-catalog')).toBeTruthy();

    expect(screen.getByTestId('store-app-card-sigcurve')).toBeTruthy();
    expect(screen.getByTestId('store-app-card-rdkit-sidecar')).toBeTruthy();
    expect(screen.getByTestId('store-app-card-lab-skills')).toBeTruthy();

    fireEvent.click(screen.getByTestId('store-filter-lane-tier-2'));
    expect(screen.getByTestId('store-app-card-lab-skills')).toBeTruthy();
    expect(screen.queryByTestId('store-app-card-sigcurve')).toBeNull();

    fireEvent.click(screen.getByTestId('store-filter-discipline-analysis'));
    expect(screen.getByTestId('store-app-card-lab-skills')).toBeTruthy();

    fireEvent.click(screen.getByTestId('store-filter-lane-tier-1'));
    fireEvent.click(screen.getByTestId('store-filter-discipline-chemistry'));
    expect(screen.getByTestId('store-app-card-rdkit-sidecar')).toBeTruthy();
  });

  it('keeps the web catalog clean without fake demo install controls or unverified claims', async () => {
    const digest = vi.spyOn(crypto.subtle, 'digest');
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" />);

    expect(screen.getByTestId('store-catalog-status').dataset.signatureStatus).toBe('unverified_preview');
    expect(screen.queryByTestId('store-install-sigcurve')).toBeNull();
    expect(screen.queryByTestId('store-upgrade-sigcurve')).toBeNull();
    expect(screen.queryByTestId('store-test-rollback-sigcurve')).toBeNull();
    expect(page()).not.toMatch(FALSE_CLAIM);
    expect(digest).not.toHaveBeenCalled();
    digest.mockRestore();
  });

  it('displays clear security alerts on expired registry catalogs', () => {
    const expiredReg: RegistryV2 = {
      ...DEFAULT_R2_REGISTRY,
      signing: { ...DEFAULT_R2_REGISTRY.signing, expiresIso: '2025-01-01T00:00:00Z' },
    };
    render(<StoreCatalog registry={expiredReg} nowIso="2026-12-23T12:00:00Z" />);
    const alert = screen.getByTestId('store-security-alert');
    expect(alert.getAttribute('data-error-code')).toBe('REGISTRY_EXPIRED');
  });

  it('provides openscienceinfra:// Desktop deep links and opens Auto-UI for CLI tools', () => {
    const onOpenAutoUi = vi.fn();
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" onOpenAutoUi={onOpenAutoUi} />);

    const desktopLink = screen.getByTestId('store-desktop-link-sigcurve') as HTMLAnchorElement;
    expect(desktopLink.getAttribute('href')).toBe('openscienceinfra://open?studio=sigcurve');

    fireEvent.click(screen.getByTestId('store-open-autoui-lab-skills'));
    expect(onOpenAutoUi).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('store-inline-autoui')).toBeTruthy();
  });
});

describe('StoreCatalog catalog loading', () => {
  const serve = (body: unknown) => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
    vi.stubGlobal('fetch', fetchFn);
    return fetchFn;
  };

  it('loads /registry.json on mount and shows what it lists', async () => {
    const fetchFn = serve({
      ...DEFAULT_R2_REGISTRY,
      apps: DEFAULT_R2_REGISTRY.apps.map((a) => (a.id === 'sigcurve' ? { ...a, version: '0.3.9' } : a)),
    });
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" />);
    await waitFor(() => expect(screen.getByTestId('store-version-sigcurve').textContent).toBe('v0.3.9'));
    expect(fetchFn).toHaveBeenCalledWith('/registry.json', { cache: 'no-cache' });
    expect(screen.getByTestId('store-catalog-status').dataset.signatureStatus).toBe('unverified_preview');
    expect(screen.queryByTestId('store-security-alert')).toBeNull();
  });

  it('refuses an older or malformed /registry.json, says so, and keeps the bundled catalog', async () => {
    serve({ ...DEFAULT_R2_REGISTRY, apps: [], signing: { ...DEFAULT_R2_REGISTRY.signing, targetsVersion: 1 } });
    const first = render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" />);
    expect((await screen.findByTestId('store-security-alert')).dataset.errorCode).toBe('ROLLBACK_REJECTED');
    expect(screen.getByTestId('store-app-card-sigcurve')).toBeTruthy();
    first.unmount();

    serve({ ...DEFAULT_R2_REGISTRY, apps: [{ id: 'sigcurve' }] });
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" />);
    expect((await screen.findByTestId('store-security-alert')).dataset.errorCode).toBe('INVALID_SCHEMA');
    expect(screen.getByTestId('store-version-sigcurve').textContent).toBe('v0.3.2');
  });

  it('refuses a placeholder signature once trusted keys are configured', async () => {
    render(
      <StoreCatalog
        registry={DEFAULT_R2_REGISTRY}
        nowIso="2026-12-23T12:00:00Z"
        trustedKeys={TRUSTED_KEYS}
      />,
    );
    expect((await screen.findByTestId('store-security-alert')).dataset.errorCode).toBe('INVALID_SIGNATURE');
    expect(screen.getByTestId('store-catalog-status').dataset.signatureStatus).toBe('invalid');
  });
});

const TRUSTED_KEYS = { 'osi-release-ed25519-2026': 'ab'.repeat(32) };

describe('StoreCatalog on a native desktop host', () => {
  const permissions = {
    vaultRead: ['Stats/**'],
    vaultWrite: ['Figures/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'summary_only' as const,
  };
  const preview = (over: Partial<PermissionPreview> = {}): PermissionPreview => ({
    appId: 'sigcurve',
    fromVersion: '0.3.1',
    toVersion: '0.3.2',
    firstInstall: false,
    requiresConsent: true,
    requiresReconsent: true,
    addedVaultRead: [],
    addedVaultWrite: [],
    addedNetworkAllowlist: ['api.notion.com'],
    removedVaultRead: [],
    removedVaultWrite: [],
    removedNetworkAllowlist: [],
    subprocessEscalated: false,
    privacyFloorRelaxed: false,
    reasons: ['Connects to: api.notion.com'],
    diffSha256: 'd'.repeat(64),
    ...over,
  });
  const installedAt = (version: string, previousVersion: string | null): InstalledApps => ({
    apps: [
      {
        id: 'sigcurve',
        version,
        previousVersion,
        runtime: 'web-wasm',
        sha256: 'e'.repeat(64),
        installedAtIso: '2026-12-23T00:00:00Z',
        permissions,
      },
    ],
    broken: [],
  });
  const refusal = (code: string, message: string): OsiStoreError => ({
    schemaVersion: 'error.v1',
    code,
    executed: false,
    message,
  });

  function attachHost(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
    const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
      const handler = handlers[cmd.replace('plugin:osi-store|', '')];
      if (!handler) throw new Error(`plugin osi-store not found: ${cmd}`);
      return handler(args);
    });
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    return invoke;
  }
  const calls = (invoke: ReturnType<typeof attachHost>, cmd: string) =>
    invoke.mock.calls.filter(([c]) => c === `plugin:osi-store|${cmd}`).map(([, args]) => args);

  it('installs through the host after consent, and only then says the hash was verified', async () => {
    let installed = installedAt('0.3.1', null);
    const receipt: InstallReceipt = {
      appId: 'sigcurve',
      version: '0.3.2',
      targetsVersion: 2,
      installDir: '/home/lab/.osi/apps/sigcurve/0.3.2',
      bundleSha256: 'f'.repeat(64),
      manifestSha256: 'a'.repeat(64),
      toolManifestSha256: 'b'.repeat(64),
    };
    const invoke = attachHost({
      store_list_installed: () => installed,
      store_preview_permission_diff: () => preview(),
      store_install_verified: () => {
        installed = installedAt('0.3.2', '0.3.1');
        return receipt;
      },
      store_rollback_app: () => {
        installed = installedAt('0.3.1', null);
        return { appId: 'sigcurve', activeVersion: '0.3.1' };
      },
    });
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" />);
    await waitFor(() => expect(screen.getByTestId('store-version-sigcurve').textContent).toBe('v0.3.1'));
    expect(screen.queryByTestId('store-preview-banner')).toBeNull();
    expect(screen.queryByTestId('store-upgrade-sigcurve')).toBeNull();
    expect(screen.queryByTestId('store-test-rollback-sigcurve')).toBeNull();
    expect(page()).not.toMatch(/demo|SHA-256 Verified/i);

    fireEvent.click(screen.getByTestId('store-install-sigcurve'));
    expect((await screen.findByTestId('permission-diff-list')).textContent).toContain('Connects to: api.notion.com');
    expect(calls(invoke, 'store_install_verified')).toEqual([]);

    fireEvent.click(screen.getByTestId('reconsent-approve-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('store-sha-status-sigcurve').textContent).toContain('Verified'),
    );
    expect(calls(invoke, 'store_install_verified')).toEqual([
      {
        appId: 'sigcurve',
        version: '0.3.2',
        consent: { appId: 'sigcurve', oldVersion: '0.3.1', newVersion: '0.3.2', diffSha256: 'd'.repeat(64) },
      },
    ]);
    expect(screen.getByTestId('store-version-sigcurve').textContent).toBe('v0.3.2');

    fireEvent.click(await screen.findByTestId('store-rollback-sigcurve'));
    await waitFor(() => expect(screen.getByTestId('store-version-sigcurve').textContent).toBe('v0.3.1'));
    expect(screen.queryByTestId('store-sha-status-sigcurve')).toBeNull();
  });

  it('shows the refusal, and claims nothing, when the host rejects a bundle', async () => {
    attachHost({
      store_list_installed: () => ({ apps: [], broken: [] }),
      store_preview_permission_diff: () =>
        preview({ fromVersion: null, firstInstall: true, requiresConsent: false, requiresReconsent: false, reasons: [] }),
      store_install_verified: () => {
        throw refusal('SIGNATURE_VERIFICATION_FAILED', 'Bundle hash does not match the registry');
      },
    });
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" />);
    const install = (await screen.findByTestId('store-install-sigcurve')) as HTMLButtonElement;
    await waitFor(() => expect(install.disabled).toBe(false));
    fireEvent.click(install);
    const alert = await screen.findByTestId('store-security-alert');
    expect(alert.dataset.errorCode).toBe('SIGNATURE_VERIFICATION_FAILED');
    expect(alert.textContent).toContain('Bundle hash does not match the registry');
    expect(screen.queryByTestId('store-status-banner')).toBeNull();
    expect(screen.queryByTestId('store-sha-status-sigcurve')).toBeNull();
  });

  it('falls back to web catalog mode on a native host without the store plugin', async () => {
    attachHost({});
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" />);
    await act(async () => {});
    expect(screen.queryByTestId('store-install-sigcurve')).toBeNull();
    expect(screen.getByTestId('store-desktop-link-sigcurve')).toBeTruthy();
  });

  it('opens bundled studios and Auto-UI tools directly on Desktop without requiring a signed registry', async () => {
    const invoke = attachHost({
      store_list_installed: () => ({ apps: [], broken: [] }),
      store_preview_permission_diff: () => {
        throw refusal('NOT_FOUND', 'Signed registry.v2.json or trusted_keys.json not configured');
      },
    });
    const onLaunchBundle = vi.fn();
    const onOpenAutoUi = vi.fn();

    const bundledStudios = STUDIOS.map((s) => ({ ...s, bundled: true }));

    render(
      <StoreCatalog
        nowIso="2026-12-23T12:00:00Z"
        studios={bundledStudios}
        onLaunchBundle={onLaunchBundle}
        onOpenAutoUi={onOpenAutoUi}
      />,
    );

    const openPstash = await screen.findByTestId('store-launch-desktop-pstash');
    expect(screen.getByTestId('store-bundled-status-pstash').textContent).toContain('Bundled');
    expect(screen.queryByTestId('store-install-pstash')).toBeNull();

    fireEvent.click(openPstash);
    expect(onLaunchBundle).toHaveBeenCalledTimes(1);
    expect(onLaunchBundle.mock.calls[0]?.[0]?.id).toBe('pstash');
    expect(calls(invoke, 'store_preview_permission_diff')).toEqual([]);

    fireEvent.click(screen.getByTestId('store-open-autoui-lab-skills'));
    expect(onOpenAutoUi).toHaveBeenCalledTimes(1);
    expect(onOpenAutoUi.mock.calls[0]?.[0]?.id).toBe('lab-skills');

    // Non-bundled desktop sidecar still offers Install and surfaces a clear message if no signed registry is set up.
    fireEvent.click(screen.getByTestId('store-install-rdkit-sidecar'));
    const alert = await screen.findByTestId('store-security-alert');
    expect(alert.dataset.errorCode).toBe('NOT_FOUND');
    expect(alert.textContent).toContain('requires a signed registry');
    expect(alert.textContent).toContain('Bundled studios open directly offline');
  });

  it('disables launching revoked apps and makes zero /registry.json network fetches when strictOffline is true', async () => {
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const onLaunchBundle = vi.fn();
    const revokedRegistry = {
      ...DEFAULT_R2_REGISTRY,
      apps: DEFAULT_R2_REGISTRY.apps.map((a) => (a.id === 'sigcurve' ? { ...a, revoked: true } : a)),
    };

    const { unmount } = render(
      <StoreCatalog
        registry={revokedRegistry}
        nowIso="2026-12-23T12:00:00Z"
        strictOffline
        onLaunchBundle={onLaunchBundle}
      />,
    );
    const launchBtn = screen.getByTestId('store-launch-web-sigcurve') as HTMLButtonElement;
    expect(launchBtn.disabled).toBe(true);
    fireEvent.click(launchBtn);
    expect(onLaunchBundle).not.toHaveBeenCalled();
    unmount();

    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" strictOffline />);
    await act(async () => {});
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
