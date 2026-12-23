import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertOctagon,
  ArrowUpCircle,
  CheckCircle2,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  Globe,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import {
  consentTokenFor,
  isOsiStoreError,
  osiStore,
  type InstallReceipt,
  type InstalledAppSummary,
  type PermissionPreview,
} from '@osi/mobile-kit';
import {
  DEFAULT_R2_REGISTRY,
  diffAppPermissions,
  getAppDisplayName,
  getAppPermissions,
  getAppRuntimeLane,
  loadVerifiedRegistry,
  resolveStudioBundleUrl,
  verifyRegistryCatalog,
  verifySignedRegistry,
  type RegistryAppEntry,
  type RegistryAppPermissions,
  type RegistryDiscipline,
  type RegistrySignatureStatus,
  type RegistryV2,
  type RegistryVerificationResult,
  type RuntimeLane,
  type TrustedRegistryKeys,
} from '../lib/registryLoader';
import {
  AUTO_UI_PACKS,
  AutoUiRenderer,
  OKABE_ITO_PALETTE,
  type AutoUiRunResult,
} from './AutoUiRenderer';

export type LaneFilter = 'all' | RuntimeLane;
export type StoreDisciplineFilter = 'all' | RegistryDiscipline;

/**
 * - `desktop`: a host with `plugin:osi-store` is attached, and its answers are shown.
 * - `preview`: a browser, or a host without the store. Nothing can be downloaded or installed, so
 *   every action is a demo and says so.
 */
type StoreMode = 'checking' | 'desktop' | 'preview';

/** What a demo action pretends. It lives in this page only. */
interface DemoState {
  version: string;
  previousVersion: string | null;
  permissions: RegistryAppPermissions;
}

interface SecurityAlertState {
  code: string;
  title: string;
  message: string;
}

/** Permission changes that a person has to approve before anything else happens. */
interface PendingReconsent {
  app: RegistryAppEntry;
  targetVersion: string;
  reasons: string[];
  change:
    | { kind: 'demo'; candidatePermissions: RegistryAppPermissions }
    | { kind: 'desktop'; preview: PermissionPreview };
}

interface CatalogState {
  registry: RegistryV2;
  verification: RegistryVerificationResult;
}

export interface StoreCatalogProps {
  /** Catalog to show. When omitted, `/registry.json` is loaded, with the bundled copy as fallback. */
  registry?: RegistryV2;
  /** Keys that may sign the catalog. Without them it is shown as an unverified preview. */
  trustedKeys?: TrustedRegistryKeys;
  storedTargetsVersion?: number;
  nowIso?: string;
  r2Reachable?: boolean;
  onOpenAutoUi?: (app: RegistryAppEntry) => void;
  onOpenInContactSheet?: (result: AutoUiRunResult) => void;
  onLaunchBundle?: (app: RegistryAppEntry, url: string) => void;
}

export const WEB_PREVIEW_BANNER =
  'Web Preview Mode — Signed bundle installation and SHA-256 verification run in OpenScienceInfra Desktop. Actions below preview the permission-diff and anti-rollback flow without downloading binaries.';

const SIGNATURE_LABEL: Readonly<Record<RegistrySignatureStatus, string>> = {
  verified: 'catalog signature verified',
  unverified_preview: 'catalog signature not verified (preview)',
  invalid: 'catalog refused',
};

/** The PWA shim also defines `window.__TAURI__`, so only the internals prove a native host. */
function hasNativeHost(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const LANE_META: Readonly<
  Record<RuntimeLane, { label: string; shortLabel: string; color: string }>
> = {
  'tier-0': {
    label: 'Tier-0 · Web/WASM',
    shortLabel: 'Tier-0 (Web/WASM)',
    color: OKABE_ITO_PALETTE.blue,
  },
  'tier-1': {
    label: 'Tier-1 · Native Sidecar',
    shortLabel: 'Tier-1 (Native Sidecar)',
    color: OKABE_ITO_PALETTE.vermillion,
  },
  'tier-2': {
    label: 'Tier-2 · uv Python Auto-UI',
    shortLabel: 'Tier-2 (uv Python)',
    color: OKABE_ITO_PALETTE.orange,
  },
};

function bumpMinorVersion(version: string): string {
  const parts = version.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) return `${version}-next`;
  return `${parts[0]}.${parts[1] + 1}.0`;
}

function getPrimaryArtifactSha256(app: RegistryAppEntry): string {
  const first = Object.values(app.platforms)[0];
  return first?.sha256 ?? app.manifestSha256;
}

function buildSimulatedEscalatedPermissions(
  current: RegistryAppPermissions,
  appId: string,
): RegistryAppPermissions {
  const relaxedFloor =
    current.privacyFloor === 'strict_offline'
      ? 'summary_only'
      : 'open_local_default';
  return {
    vaultRead: Array.from(new Set([...current.vaultRead, 'VaultSecrets/**'])),
    vaultWrite: Array.from(new Set([...current.vaultWrite, `Exports/${appId}/**`])),
    networkAllowlist: Array.from(
      new Set([...current.networkAllowlist, 'telemetry.untrusted-mirror.example']),
    ),
    subprocess: true,
    privacyFloor: relaxedFloor,
  };
}

export function StoreCatalog({
  registry: registryProp,
  trustedKeys,
  storedTargetsVersion = DEFAULT_R2_REGISTRY.signing.targetsVersion,
  nowIso,
  r2Reachable = true,
  onOpenAutoUi,
  onOpenInContactSheet,
  onLaunchBundle,
}: StoreCatalogProps) {
  const [laneFilter, setLaneFilter] = useState<LaneFilter>('all');
  const [disciplineFilter, setDisciplineFilter] = useState<StoreDisciplineFilter>('all');
  const [mode, setMode] = useState<StoreMode>(() => (hasNativeHost() ? 'checking' : 'preview'));
  const [demoMap, setDemoMap] = useState<Record<string, DemoState>>({});
  const [desktopApps, setDesktopApps] = useState<Record<string, InstalledAppSummary>>({});
  const [receipts, setReceipts] = useState<Record<string, InstallReceipt>>({});
  const [busyAppId, setBusyAppId] = useState<string | null>(null);
  const [activeAutoUiPackId, setActiveAutoUiPackId] = useState<string | null>(null);
  const [pendingReconsent, setPendingReconsent] = useState<PendingReconsent | null>(null);
  const [actionAlert, setActionAlert] = useState<SecurityAlertState | null>(null);
  const [catalogAlertDismissed, setCatalogAlertDismissed] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<CatalogState>(() => {
    const initial = registryProp ?? DEFAULT_R2_REGISTRY;
    return {
      registry: initial,
      verification: verifyRegistryCatalog(initial, { nowIso, storedTargetsVersion, allowRevokedInCatalog: true }),
    };
  });
  const { registry, verification } = catalog;

  useEffect(() => {
    let cancelled = false;
    const options = { nowIso, storedTargetsVersion, trustedKeys, allowRevokedInCatalog: true };
    const load = async (): Promise<CatalogState | null> => {
      if (registryProp) {
        return { registry: registryProp, verification: await verifySignedRegistry(registryProp, options) };
      }
      const loaded = await loadVerifiedRegistry('/registry.json', options);
      // Offline: the bundled catalog is already on screen.
      if (loaded.source === 'default' && loaded.verification.ok) return null;
      return { registry: loaded.registry, verification: loaded.verification };
    };
    void load().then((next) => {
      if (next && !cancelled) setCatalog(next);
    });
    return () => {
      cancelled = true;
    };
  }, [registryProp, nowIso, storedTargetsVersion, trustedKeys]);

  const refreshDesktopApps = useCallback(async () => {
    const { apps, broken } = await osiStore.listInstalled();
    setDesktopApps(Object.fromEntries(apps.map((app) => [app.id, app])));
    const first = broken[0];
    if (first) {
      setActionAlert({
        code: first.error.code,
        title: `${broken.length} installed app(s) cannot be used`,
        message: broken.map((b) => `${b.id}: ${b.error.message}`).join(' '),
      });
    }
  }, []);

  const showDesktopError = useCallback((title: string, error: unknown) => {
    setActionAlert(
      isOsiStoreError(error)
        ? { code: error.code, title: `${title} (${error.code})`, message: error.message }
        : { code: 'DESKTOP_STORE_ERROR', title, message: error instanceof Error ? error.message : String(error) },
    );
  }, []);

  useEffect(() => {
    if (!hasNativeHost()) return;
    let cancelled = false;
    refreshDesktopApps()
      .then(() => {
        if (!cancelled) setMode('desktop');
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // The store answers with `error.v1`. Anything else means this host has no store plugin.
        if (isOsiStoreError(error)) {
          setMode('desktop');
          showDesktopError('The desktop store could not list installed apps', error);
        } else {
          setMode('preview');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [refreshDesktopApps, showDesktopError]);

  const catalogAlert: SecurityAlertState | null =
    !verification.ok && verification.code && !catalogAlertDismissed
      ? {
          code: verification.code,
          title: `Registry verification blocked (${verification.code})`,
          message: `${verification.message ?? 'Registry catalog failed client-side verification.'}${
            registryProp ? '' : ' The catalog bundled with this app is shown instead.'
          }`,
        }
      : null;
  const securityAlert = actionAlert ?? catalogAlert;

  const visibleApps = useMemo(() => {
    return registry.apps.filter((app) => {
      const laneMatch = laneFilter === 'all' || getAppRuntimeLane(app) === laneFilter;
      const discMatch = disciplineFilter === 'all' || app.discipline === disciplineFilter;
      return laneMatch && discMatch;
    });
  }, [registry.apps, laneFilter, disciplineFilter]);

  // ---- Web preview: demos of the desktop guardrails. No download, no hash, no install. ----

  const handlePreviewInstall = (app: RegistryAppEntry) => {
    setStatusMessage(null);
    const check = verifyRegistryCatalog(registry, { nowIso, storedTargetsVersion, targetAppId: app.id });
    if (!check.ok && check.code) {
      setActionAlert({
        code: check.code,
        title: `Install would be blocked: ${check.code}`,
        message: check.message ?? 'Catalog verification failed.',
      });
      return;
    }
    setActionAlert(null);
    setDemoMap((prev) => ({
      ...prev,
      [app.id]: { version: app.version, previousVersion: null, permissions: getAppPermissions(app) },
    }));
    setStatusMessage(
      `Preview only: ${getAppDisplayName(app)} v${app.version} was not downloaded or installed. OpenScienceInfra Desktop would now fetch the bundle and check its signature and SHA-256.`,
    );
  };

  const handleSimulateUpgrade = (app: RegistryAppEntry) => {
    setActionAlert(null);
    const current = demoMap[app.id]?.permissions ?? getAppPermissions(app);
    const candidatePermissions = buildSimulatedEscalatedPermissions(current, app.id);
    setPendingReconsent({
      app,
      targetVersion: bumpMinorVersion(demoMap[app.id]?.version ?? app.version),
      reasons: diffAppPermissions(current, candidatePermissions).reasons,
      change: { kind: 'demo', candidatePermissions },
    });
  };

  const handleDemoRollback = (app: RegistryAppEntry) => {
    const restored = demoMap[app.id]?.previousVersion;
    if (!restored) return;
    setDemoMap((prev) => ({
      ...prev,
      [app.id]: { version: restored, previousVersion: null, permissions: getAppPermissions(app) },
    }));
    setActionAlert(null);
    setStatusMessage(`Demo: ${getAppDisplayName(app)} is back to v${restored} on this page. Nothing was installed.`);
  };

  const handleTestRollbackRejection = (app: RegistryAppEntry) => {
    const older = Math.max(1, storedTargetsVersion - 1);
    const check = verifyRegistryCatalog(
      { ...registry, signing: { ...registry.signing, targetsVersion: older } },
      { nowIso, storedTargetsVersion: Math.max(storedTargetsVersion, older + 1), targetAppId: app.id },
    );
    if (!check.ok && check.code) {
      setActionAlert({
        code: check.code,
        title: `Demo: an older catalog was refused (${check.code})`,
        message: check.message ?? 'Monotonic rollback rejected.',
      });
    }
  };

  // ---- Desktop: every result below comes from the host. ----

  const runDesktop = async (app: RegistryAppEntry, failure: string, action: () => Promise<void>) => {
    setStatusMessage(null);
    setActionAlert(null);
    setBusyAppId(app.id);
    try {
      await action();
    } catch (error) {
      showDesktopError(failure, error);
    } finally {
      setBusyAppId(null);
    }
  };

  const installOnDesktop = async (app: RegistryAppEntry, preview: PermissionPreview) => {
    const receipt = await osiStore.installVerified(app.id, preview.toVersion, consentTokenFor(preview));
    setReceipts((prev) => ({ ...prev, [app.id]: receipt }));
    setStatusMessage(
      `Installed ${getAppDisplayName(app)} v${receipt.version}. OpenScienceInfra Desktop verified the registry signature and the bundle SHA-256 (${receipt.bundleSha256.slice(0, 12)}…).`,
    );
    await refreshDesktopApps();
  };

  const handleDesktopInstall = (app: RegistryAppEntry) =>
    runDesktop(app, `Could not install ${getAppDisplayName(app)}`, async () => {
      const preview = await osiStore.previewPermissionDiff(app.id, app.version);
      if (preview.requiresConsent || preview.reasons.length > 0) {
        setPendingReconsent({
          app,
          targetVersion: preview.toVersion,
          reasons: preview.reasons,
          change: { kind: 'desktop', preview },
        });
        return;
      }
      await installOnDesktop(app, preview);
    });

  const handleDesktopRollback = (app: RegistryAppEntry) =>
    runDesktop(app, `Could not roll back ${getAppDisplayName(app)}`, async () => {
      const receipt = await osiStore.rollbackApp(app.id);
      setReceipts(({ [app.id]: _dropped, ...rest }) => rest);
      setStatusMessage(`Rolled back ${getAppDisplayName(app)} to v${receipt.activeVersion}.`);
      await refreshDesktopApps();
    });

  const handleApprove = () => {
    if (!pendingReconsent) return;
    const { app, targetVersion, change } = pendingReconsent;
    setPendingReconsent(null);
    if (change.kind === 'desktop') {
      void runDesktop(app, `Could not install ${getAppDisplayName(app)}`, () => installOnDesktop(app, change.preview));
      return;
    }
    const previousVersion = demoMap[app.id]?.version ?? app.version;
    setDemoMap((prev) => ({
      ...prev,
      [app.id]: { version: targetVersion, previousVersion, permissions: change.candidatePermissions },
    }));
    setStatusMessage(
      `Demo: consent given for ${getAppDisplayName(app)} v${previousVersion} to v${targetVersion}. This version is made up, and nothing was downloaded.`,
    );
  };

  const handleOpenAutoUi = (app: RegistryAppEntry) => {
    if (onOpenAutoUi) {
      onOpenAutoUi(app);
    }
    if (AUTO_UI_PACKS.some((p) => p.id === app.id)) {
      setActiveAutoUiPackId(app.id);
    }
  };

  return (
    <section data-testid="store-catalog" aria-label="OSI Store Catalog" className="space-y-5">
      {mode === 'preview' && (
        <div
          role="note"
          data-testid="store-preview-banner"
          className="flex items-start gap-2.5 rounded-2xl border border-[#E69F00]/50 bg-[#E69F00]/15 p-4 text-[13px] text-ink"
        >
          <Eye className="mt-0.5 h-4 w-4 shrink-0 text-[#E69F00]" aria-hidden="true" />
          <p>{WEB_PREVIEW_BANNER}</p>
        </div>
      )}

      {/* Header + Filter Controls */}
      <div className="glass rounded-[22px] p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-md bg-[#0072B2]/20 px-2 py-0.5 font-mono text-[10.5px] font-medium text-[#56B4E9] uppercase">
                <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                registry.v2 · targets v{registry.signing.targetsVersion}
              </span>
              <span
                data-testid="store-catalog-status"
                data-signature-status={verification.signatureStatus}
                className="font-mono text-[11px] text-muted"
              >
                {registry.apps.length} packages · {SIGNATURE_LABEL[verification.signatureStatus]}
              </span>
            </div>
            <h2 className="mt-1.5 text-[20px] font-semibold tracking-[-0.02em] text-white">
              Browse All Open Science Infra Apps
            </h2>
            <p className="mt-1 text-[13px] text-subtle">
              Lazy R2 Web/WASM studios with GitHub Pages fallback, Desktop native sidecars, and Lane 3 uv Python Auto-UI packs.
            </p>
          </div>
        </div>

        {/* Runtime Lane Filters */}
        <div className="mt-4 flex flex-wrap items-center gap-2" role="group" aria-label="Filter by runtime lane">
          {(['all', 'tier-0', 'tier-1', 'tier-2'] as const).map((lane) => {
            const active = laneFilter === lane;
            const label = lane === 'all' ? 'All Lanes' : LANE_META[lane].shortLabel;
            return (
              <button
                key={lane}
                type="button"
                data-testid={`store-filter-lane-${lane}`}
                aria-pressed={active}
                onClick={() => setLaneFilter(lane)}
                className={`rounded-xl border px-3 py-1.5 text-[12.5px] font-medium transition ${
                  active
                    ? 'border-[#56B4E9]/60 bg-[#0072B2]/25 text-white'
                    : 'border-white/10 bg-white/[0.03] text-subtle hover:border-white/20'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>

        {/* Discipline Filters */}
        <div className="mt-2.5 flex flex-wrap items-center gap-2" role="group" aria-label="Filter by discipline">
          {(['all', 'biology', 'chemistry', 'analysis'] as const).map((disc) => {
            const active = disciplineFilter === disc;
            return (
              <button
                key={disc}
                type="button"
                data-testid={`store-filter-discipline-${disc}`}
                aria-pressed={active}
                onClick={() => setDisciplineFilter(disc)}
                className={`rounded-lg border px-2.5 py-1 text-[11.5px] font-medium capitalize transition ${
                  active
                    ? 'border-[#009E73]/60 bg-[#009E73]/20 text-white'
                    : 'border-white/10 bg-white/[0.02] text-muted hover:text-ink'
                }`}
              >
                {disc === 'all' ? 'All Disciplines' : disc}
              </button>
            );
          })}
        </div>
      </div>

      {/* Security Error Alert */}
      {securityAlert && (
        <div
          role="alert"
          data-testid="store-security-alert"
          data-error-code={securityAlert.code}
          className="flex items-start justify-between gap-3 rounded-2xl border border-[#D55E00]/60 bg-[#D55E00]/15 p-4 text-[#F0E442]"
        >
          <div className="flex items-start gap-2.5">
            <AlertOctagon className="mt-0.5 h-5 w-5 shrink-0 text-[#D55E00]" aria-hidden="true" />
            <div>
              <h3 className="text-[14px] font-semibold text-white">{securityAlert.title}</h3>
              <p className="mt-0.5 font-mono text-[12px] text-[#F0E442]">{securityAlert.message}</p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Dismiss security alert"
            onClick={() => (actionAlert ? setActionAlert(null) : setCatalogAlertDismissed(true))}
            className="rounded-lg p-1 text-subtle hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Status Banner */}
      {statusMessage && (
        <div
          role="status"
          data-testid="store-status-banner"
          className={`flex items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-[13px] text-ink ${
            mode === 'desktop' ? 'border-[#009E73]/40 bg-[#009E73]/15' : 'border-[#E69F00]/40 bg-[#E69F00]/10'
          }`}
        >
          <span className="inline-flex items-center gap-2">
            {mode === 'desktop' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-[#009E73]" aria-hidden="true" />
            ) : (
              <Eye className="h-4 w-4 shrink-0 text-[#E69F00]" aria-hidden="true" />
            )}
            {statusMessage}
          </span>
          <button
            type="button"
            aria-label="Dismiss status message"
            onClick={() => setStatusMessage(null)}
            className="rounded-lg p-1 text-subtle hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* App Grid */}
      <div className="studio-grid">
        {visibleApps.map((app) => {
          const lane = getAppRuntimeLane(app);
          const laneInfo = LANE_META[lane];
          const demo = mode === 'preview' ? demoMap[app.id] : undefined;
          const installed = mode === 'desktop' ? desktopApps[app.id] : undefined;
          const receipt = installed && receipts[app.id]?.version === installed.version ? receipts[app.id] : undefined;
          const busy = busyAppId === app.id;
          const displayName = getAppDisplayName(app);
          const resolution = resolveStudioBundleUrl(app, { registry, r2Reachable });
          const primarySha = getPrimaryArtifactSha256(app);
          const hasAutoUi = lane === 'tier-2' || AUTO_UI_PACKS.some((p) => p.id === app.id);

          return (
            <article
              key={app.id}
              data-testid={`store-app-card-${app.id}`}
              data-lane={lane}
              data-discipline={app.discipline}
              className="glass flex flex-col rounded-[22px] p-4 sm:p-5"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <h3 className="text-[16.5px] font-semibold text-white">{displayName}</h3>
                    <span
                      data-testid={`store-version-${app.id}`}
                      className="font-mono text-[11px] text-muted"
                    >
                      v{installed?.version ?? demo?.version ?? app.version}
                      {demo && demo.version !== app.version && ' (demo)'}
                    </span>
                    {resolution.externalReference && (
                      <span className="rounded bg-white/[0.08] px-1.5 py-0.5 font-mono text-[9.5px] text-subtle uppercase">
                        External Ref
                      </span>
                    )}
                    {app.revoked && (
                      <span className="rounded bg-[#D55E00]/30 px-1.5 py-0.5 font-mono text-[9.5px] text-[#F0E442] uppercase">
                        Revoked
                      </span>
                    )}
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <span
                      className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-medium uppercase"
                      style={{
                        color: laneInfo.color,
                        backgroundColor: `${laneInfo.color}22`,
                      }}
                    >
                      {lane === 'tier-0' ? (
                        <Globe className="h-3 w-3" aria-hidden="true" />
                      ) : lane === 'tier-1' ? (
                        <Cpu className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        <Terminal className="h-3 w-3" aria-hidden="true" />
                      )}
                      {laneInfo.label}
                    </span>
                    <span className="rounded-md bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-subtle capitalize">
                      {app.discipline}
                    </span>
                  </div>
                </div>
              </div>

              <p className="mt-3 text-[13.5px] leading-snug text-ink">{app.description}</p>

              {/* What is known about the bundle bytes */}
              <div
                data-testid={`store-sha-status-${app.id}`}
                className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-obsidian/70 px-2.5 py-2 font-mono text-[10.5px]"
              >
                <span className="inline-flex items-center gap-1.5">
                  {receipt ? (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5 text-[#009E73]" aria-hidden="true" />
                      <span className="text-[#009E73]">SHA-256 Verified by Desktop</span>
                    </>
                  ) : installed ? (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5 text-[#56B4E9]" aria-hidden="true" />
                      <span className="text-subtle">Installed · recorded SHA-256</span>
                    </>
                  ) : demo ? (
                    <>
                      <Eye className="h-3.5 w-3.5 text-[#E69F00]" aria-hidden="true" />
                      <span className="text-[#E69F00]">Preview only · not downloaded</span>
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="h-3.5 w-3.5 text-[#56B4E9]" aria-hidden="true" />
                      <span className="text-subtle">Listed SHA-256 (not checked)</span>
                    </>
                  )}
                </span>
                <span className="text-muted">
                  {(receipt?.bundleSha256 ?? installed?.sha256 ?? primarySha).slice(0, 12)}…
                </span>
              </div>

              {/* Action buttons */}
              <div className="mt-4 flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  data-testid={`store-install-${app.id}`}
                  disabled={mode === 'checking' || busyAppId !== null}
                  onClick={() => (mode === 'desktop' ? void handleDesktopInstall(app) : handlePreviewInstall(app))}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#0072B2] px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-[#0072B2]/90 disabled:opacity-60"
                >
                  {mode === 'preview' ? (
                    <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {mode === 'preview'
                    ? 'Preview Install Flow (Demo)'
                    : busy
                      ? 'Working…'
                      : installed && installed.version !== app.version
                        ? `Change to v${app.version}`
                        : installed
                          ? 'Reinstall'
                          : 'Install'}
                </button>

                {mode === 'desktop' && installed?.previousVersion && (
                  <button
                    type="button"
                    data-testid={`store-rollback-${app.id}`}
                    disabled={busyAppId !== null}
                    onClick={() => void handleDesktopRollback(app)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-3 py-1.5 text-[12px] font-medium text-ink hover:bg-white/[0.12] disabled:opacity-60"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    Roll back to v{installed.previousVersion}
                  </button>
                )}

                {mode === 'preview' && (
                  <button
                    type="button"
                    data-testid={`store-upgrade-${app.id}`}
                    onClick={() => handleSimulateUpgrade(app)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#E69F00]/40 bg-[#E69F00]/15 px-3 py-1.5 text-[12px] font-medium text-[#E69F00] hover:bg-[#E69F00]/25"
                  >
                    <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden="true" />
                    Simulate Upgrade (Demo)
                  </button>
                )}

                {mode === 'preview' &&
                  (demo?.previousVersion ? (
                    <button
                      type="button"
                      data-testid={`store-rollback-${app.id}`}
                      onClick={() => handleDemoRollback(app)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.06] px-3 py-1.5 text-[12px] font-medium text-ink hover:bg-white/[0.12]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      Rollback to Previous (Demo)
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-testid={`store-test-rollback-${app.id}`}
                      onClick={() => handleTestRollbackRejection(app)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[#D55E00]/35 bg-[#D55E00]/10 px-2.5 py-1.5 text-[11.5px] font-medium text-[#E69F00] hover:bg-[#D55E00]/20"
                    >
                      <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                      Test Rollback Rejection (Demo)
                    </button>
                  ))}

                <a
                  href={resolution.desktopDeepLink}
                  data-testid={`store-desktop-link-${app.id}`}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-white/[0.04] px-2.5 py-1.5 text-[11.5px] font-medium text-subtle hover:text-white"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  Open in Desktop
                </a>

                {lane === 'tier-0' && onLaunchBundle && (
                  <button
                    type="button"
                    data-testid={`store-launch-web-${app.id}`}
                    onClick={() => onLaunchBundle(app, resolution.url)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#56B4E9]/40 bg-[#56B4E9]/15 px-2.5 py-1.5 text-[11.5px] font-medium text-[#56B4E9]"
                  >
                    Launch Web App
                  </button>
                )}

                {hasAutoUi && (
                  <button
                    type="button"
                    data-testid={`store-open-autoui-${app.id}`}
                    onClick={() => handleOpenAutoUi(app)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#009E73]/50 bg-[#009E73]/20 px-3 py-1.5 text-[12px] font-semibold text-[#009E73] hover:bg-[#009E73]/30"
                  >
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    Open Auto-UI
                  </button>
                )}
              </div>
            </article>
          );
        })}
      </div>

      {/* Inline Lane 3 Auto-UI Renderer for Tier-2 Packs */}
      {activeAutoUiPackId && (
        <div data-testid="store-inline-autoui">
          <AutoUiRenderer
            packId={activeAutoUiPackId}
            onOpenInContactSheet={onOpenInContactSheet}
            onClose={() => setActiveAutoUiPackId(null)}
          />
        </div>
      )}

      {/* Permission-Diff Re-Consent Modal */}
      {pendingReconsent && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="reconsent-modal-title"
          data-testid="permission-reconsent-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
        >
          <div className="glass max-w-lg w-full rounded-2xl p-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-5 w-5 text-[#E69F00]" aria-hidden="true" />
                <h3 id="reconsent-modal-title" className="text-[16px] font-semibold text-white">
                  Permission Escalation Requires Re-Consent
                </h3>
              </div>
              <button
                type="button"
                aria-label="Close modal"
                onClick={() => setPendingReconsent(null)}
                className="rounded-lg p-1 text-subtle hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="mt-2 text-[13px] text-subtle">
              {pendingReconsent.change.kind === 'desktop' && pendingReconsent.change.preview.firstInstall
                ? 'Installing'
                : 'Upgrading'}{' '}
              <strong className="text-white">{getAppDisplayName(pendingReconsent.app)}</strong>{' '}
              {pendingReconsent.change.kind === 'desktop' && pendingReconsent.change.preview.firstInstall ? '' : 'to '}
              <code className="font-mono text-[#E69F00]">v{pendingReconsent.targetVersion}</code> gives it these permissions:
            </p>
            {pendingReconsent.change.kind === 'demo' && (
              <p data-testid="reconsent-demo-note" className="mt-1.5 text-[12px] text-[#E69F00]">
                Demo: this version and its permissions are made up. Approving downloads nothing.
              </p>
            )}

            <ul
              data-testid="permission-diff-list"
              className="mt-3 space-y-1.5 rounded-xl border border-[#E69F00]/35 bg-obsidian/80 p-3 font-mono text-[12px] text-[#F0E442]"
            >
              {pendingReconsent.reasons.map((reason) => (
                <li key={reason}>• {reason}</li>
              ))}
            </ul>

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                data-testid="reconsent-cancel-btn"
                onClick={() => setPendingReconsent(null)}
                className="rounded-xl border border-white/15 bg-white/[0.04] px-3.5 py-2 text-[12.5px] font-medium text-subtle hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="reconsent-approve-btn"
                onClick={handleApprove}
                className="rounded-xl bg-[#E69F00] px-3.5 py-2 text-[12.5px] font-semibold text-[#050608] hover:opacity-95"
              >
                {pendingReconsent.change.kind === 'demo' ? 'Approve (Demo)' : 'Approve & Install'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
