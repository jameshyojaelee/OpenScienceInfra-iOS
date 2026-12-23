import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { InstalledApps, InstallReceipt, OsiStoreError, PermissionPreview } from '@osi/mobile-kit';
import { DEFAULT_R2_REGISTRY, type RegistryV2 } from '../lib/registryLoader';
import { StoreCatalog, WEB_PREVIEW_BANNER } from './StoreCatalog';

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

/** Claims that are false unless a host really installed something. */
const FALSE_CLAIM = /SHA-256 verified|verified & installed|\binstalled\b(?! in OpenScienceInfra)|verified packages/i;
const page = () => screen.getByTestId('store-catalog').textContent ?? '';

describe('StoreCatalog ("Browse All" Store Tab)', () => {
  it('filters apps across Tier-0, Tier-1, Tier-2 runtime lanes and disciplines', () => {
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" />);
    expect(screen.getByTestId('store-catalog')).toBeTruthy();

    // All apps visible initially
    expect(screen.getByTestId('store-app-card-sigcurve')).toBeTruthy();
    expect(screen.getByTestId('store-app-card-rdkit-sidecar')).toBeTruthy();
    expect(screen.getByTestId('store-app-card-lab-skills')).toBeTruthy();
    expect(screen.getByTestId('store-app-card-chrona')).toBeTruthy();

    // Filter to Tier-2 (uv Python)
    fireEvent.click(screen.getByTestId('store-filter-lane-tier-2'));
    expect(screen.getByTestId('store-app-card-lab-skills')).toBeTruthy();
    expect(screen.getByTestId('store-app-card-chrona')).toBeTruthy();
    expect(screen.queryByTestId('store-app-card-sigcurve')).toBeNull();

    // Combine with Biology discipline -> only CHRONA
    fireEvent.click(screen.getByTestId('store-filter-discipline-biology'));
    expect(screen.getByTestId('store-app-card-chrona')).toBeTruthy();
    expect(screen.queryByTestId('store-app-card-lab-skills')).toBeNull();

    // Filter to Tier-1 + Chemistry -> rdkit-sidecar
    fireEvent.click(screen.getByTestId('store-filter-lane-tier-1'));
    fireEvent.click(screen.getByTestId('store-filter-discipline-chemistry'));
    expect(screen.getByTestId('store-app-card-rdkit-sidecar')).toBeTruthy();
  });

  it('labels Web Preview honestly: nothing is downloaded, hashed or installed', async () => {
    const digest = vi.spyOn(crypto.subtle, 'digest');
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" />);

    expect(screen.getByTestId('store-preview-banner').textContent).toBe(WEB_PREVIEW_BANNER);
    expect(WEB_PREVIEW_BANNER).toBe(
      'Web Preview Mode — Signed bundle installation and SHA-256 verification run in OpenScienceInfra Desktop. Actions below preview the permission-diff and anti-rollback flow without downloading binaries.',
    );
    expect(screen.getByTestId('store-catalog-status').dataset.signatureStatus).toBe('unverified_preview');
    const install = screen.getByTestId('store-install-sigcurve');
    expect(install.textContent).toBe('Preview Install Flow (Demo)');
    expect(screen.getByTestId('store-sha-status-sigcurve').textContent).toContain('Listed SHA-256 (not checked)');

    fireEvent.click(install);
    expect(screen.getByTestId('store-sha-status-sigcurve').textContent).toContain('Preview only · not downloaded');
    expect(screen.getByTestId('store-status-banner').textContent).toContain('was not downloaded or installed');
    fireEvent.click(screen.getByTestId('store-upgrade-sigcurve'));
    fireEvent.click(screen.getByTestId('reconsent-approve-btn'));
    expect(screen.getByTestId('store-sha-status-sigcurve').textContent).toContain('Preview only · not downloaded');

    expect(page().replace(/was not downloaded or installed|nothing was (downloaded|installed)/gi, '')).not.toMatch(FALSE_CLAIM);
    expect(digest).not.toHaveBeenCalled();
    digest.mockRestore();
  });

  it('previews the Permission-Diff Re-Consent Modal and Rollback to Previous as a demo', () => {
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" />);
    fireEvent.click(screen.getByTestId('store-install-sigcurve'));

    fireEvent.click(screen.getByTestId('store-upgrade-sigcurve'));
    const modal = screen.getByTestId('permission-reconsent-modal');
    expect(modal.textContent).toContain('Permission Escalation Requires Re-Consent');
    expect(screen.getByTestId('reconsent-demo-note').textContent).toContain('made up');
    expect(screen.getByTestId('permission-diff-list').textContent).toContain('Relaxes privacy floor');

    // Cancelling changes nothing.
    fireEvent.click(screen.getByTestId('reconsent-cancel-btn'));
    expect(screen.getByTestId('store-version-sigcurve').textContent).toBe('v0.3.2');

    fireEvent.click(screen.getByTestId('store-upgrade-sigcurve'));
    fireEvent.click(screen.getByTestId('reconsent-approve-btn'));
    expect(screen.queryByTestId('permission-reconsent-modal')).toBeNull();
    expect(screen.getByTestId('store-version-sigcurve').textContent).toBe('v0.4.0 (demo)');

    fireEvent.click(screen.getByTestId('store-rollback-sigcurve'));
    expect(screen.getByTestId('store-version-sigcurve').textContent).toBe('v0.3.2');
  });

  it('displays clear security alerts on rollback rejection and expired registry catalogs', () => {
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" />);

    fireEvent.click(screen.getByTestId('store-test-rollback-pstash'));
    const alert = screen.getByTestId('store-security-alert');
    expect(alert.getAttribute('data-error-code')).toBe('ROLLBACK_REJECTED');
    expect(alert.textContent).toContain('ROLLBACK_REJECTED');

    // Expired catalog renders REGISTRY_EXPIRED immediately
    const expiredReg: RegistryV2 = {
      ...DEFAULT_R2_REGISTRY,
      signing: { ...DEFAULT_R2_REGISTRY.signing, expiresIso: '2025-01-01T00:00:00Z' },
    };
    render(<StoreCatalog registry={expiredReg} nowIso="2026-12-23T12:00:00Z" />);
    const alerts = screen.getAllByTestId('store-security-alert');
    expect(alerts.some((a) => a.getAttribute('data-error-code') === 'REGISTRY_EXPIRED')).toBe(true);
  });

  it('provides openscienceinfra:// Open in Desktop deep links and opens Lane 3 Auto-UI for Tier-2 packs', () => {
    const onOpenAutoUi = vi.fn();
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" onOpenAutoUi={onOpenAutoUi} />);

    const desktopLink = screen.getByTestId('store-desktop-link-sigcurve') as HTMLAnchorElement;
    expect(desktopLink.getAttribute('href')).toBe('openscienceinfra://open?studio=sigcurve');

    fireEvent.click(screen.getByTestId('store-open-autoui-chrona'));
    expect(onOpenAutoUi).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('store-inline-autoui')).toBeTruthy();
    expect(screen.getByTestId('widget-sequence-editor')).toBeTruthy();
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
      expect(screen.getByTestId('store-sha-status-sigcurve').textContent).toContain('SHA-256 Verified by Desktop'),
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
    expect(screen.getByTestId('store-sha-status-sigcurve').textContent).not.toContain('Verified');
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
    const install = screen.getByTestId('store-install-sigcurve') as HTMLButtonElement;
    await waitFor(() => expect(install.disabled).toBe(false));
    fireEvent.click(install);
    const alert = await screen.findByTestId('store-security-alert');
    expect(alert.dataset.errorCode).toBe('SIGNATURE_VERIFICATION_FAILED');
    expect(alert.textContent).toContain('Bundle hash does not match the registry');
    expect(screen.queryByTestId('store-status-banner')).toBeNull();
    expect(screen.getByTestId('store-sha-status-sigcurve').textContent).toContain('not checked');
  });

  it('falls back to the labelled preview on a native host without the store plugin', async () => {
    attachHost({});
    render(<StoreCatalog nowIso="2026-12-23T12:00:00Z" />);
    expect(await screen.findByTestId('store-preview-banner')).toBeTruthy();
    await act(async () => {});
    expect(screen.getByTestId('store-install-sigcurve').textContent).toBe('Preview Install Flow (Demo)');
  });
});
