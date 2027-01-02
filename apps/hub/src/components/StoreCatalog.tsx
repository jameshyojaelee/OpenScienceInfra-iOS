import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertOctagon,
  ArrowUpRight,
  CheckCircle2,
  Download,
  ExternalLink,
  RotateCcw,
  ShieldAlert,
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
  getAppAccentHex,
  getAppDisplayName,
  getAppRuntimeLane,
  loadVerifiedRegistry,
  resolveStudioBundleUrl,
  verifyRegistryCatalog,
  verifySignedRegistry,
  type RegistryAppEntry,
  type RegistryDiscipline,
  type RegistryV2,
  type RegistryVerificationResult,
  type RuntimeLane,
  type TrustedRegistryKeys,
} from '../lib/registryLoader';
import { findStudio, hexToRgba, STUDIOS, type StudioEntry } from '../lib/studios';
import {
  AUTO_UI_PACKS,
  AutoUiRenderer,
  type AutoUiRunResult,
} from './AutoUiRenderer';

export type LaneFilter = 'all' | RuntimeLane;
export type StoreDisciplineFilter = 'all' | RegistryDiscipline;

type StoreMode = 'checking' | 'desktop' | 'preview';

interface SecurityAlertState {
  code: string;
  title: string;
  message: string;
}

interface PendingReconsent {
  app: RegistryAppEntry;
  targetVersion: string;
  reasons: string[];
  preview: PermissionPreview;
}

interface CatalogState {
  registry: RegistryV2;
  verification: RegistryVerificationResult;
}

export interface StoreCatalogProps {
  /** Catalog to show. When omitted, `/registry.json` is loaded, with the bundled copy as fallback. */
  registry?: RegistryV2;
  /** Studio entries used to determine bundled status and accent colors. Defaults to generated `STUDIOS`. */
  studios?: readonly StudioEntry[];
  /** Keys that may sign the catalog. Without them it is shown without signature verification. */
  trustedKeys?: TrustedRegistryKeys;
  storedTargetsVersion?: number;
  nowIso?: string;
  r2Reachable?: boolean;
  strictOffline?: boolean;
  onOpenAutoUi?: (app: RegistryAppEntry) => void;
  onOpenInContactSheet?: (result: AutoUiRunResult) => void;
  onLaunchBundle?: (app: RegistryAppEntry, url: string) => void;
}

function hasNativeHost(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const LANE_LABEL: Readonly<Record<RuntimeLane, string>> = {
  'tier-0': 'Web',
  'tier-1': 'Desktop',
  'tier-2': 'CLI',
};

const DISCIPLINE_LABELS: Readonly<Record<StoreDisciplineFilter, string>> = {
  all: 'All',
  biology: 'Biology',
  chemistry: 'Chemistry',
  analysis: 'Analysis',
};

function sanitizeStoreAccentHex(raw: string | undefined): string {
  if (!raw) return '#60a5fa';
  const trimmed = raw.trim();
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(trimmed) ? trimmed : '#60a5fa';
}

export function StoreCatalog({
  registry: registryProp,
  studios = STUDIOS,
  trustedKeys,
  storedTargetsVersion = DEFAULT_R2_REGISTRY.signing.targetsVersion,
  nowIso,
  r2Reachable = true,
  strictOffline = false,
  onOpenAutoUi,
  onOpenInContactSheet,
  onLaunchBundle,
}: StoreCatalogProps) {
  const [laneFilter, setLaneFilter] = useState<LaneFilter>('all');
  const [disciplineFilter, setDisciplineFilter] = useState<StoreDisciplineFilter>('all');
  const [mode, setMode] = useState<StoreMode>(() => (hasNativeHost() ? 'checking' : 'preview'));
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
      const loaded = await loadVerifiedRegistry('/registry.json', { ...options, strictOffline });
      if (loaded.source === 'default' && loaded.verification.ok) return null;
      return { registry: loaded.registry, verification: loaded.verification };
    };
    void load().then((next) => {
      if (next && !cancelled) {
        setCatalog(next);
        setCatalogAlertDismissed(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [registryProp, trustedKeys, storedTargetsVersion, nowIso, strictOffline]);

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
    if (!hasNativeHost()) {
      setMode('preview');
      return;
    }
    let cancelled = false;
    setMode('checking');
    void refreshDesktopApps()
      .then(() => {
        if (!cancelled) setMode('desktop');
      })
      .catch((error: unknown) => {
        if (cancelled) return;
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

  const catalogAlert: SecurityAlertState | null = useMemo(() => {
    if (catalogAlertDismissed || verification.ok || !verification.code) return null;
    return {
      code: verification.code,
      title: `Catalog verification failed (${verification.code})`,
      message: verification.message ?? 'The registry catalog failed integrity checks.',
    };
  }, [catalogAlertDismissed, verification]);

  const securityAlert = actionAlert ?? catalogAlert;

  const visibleApps = useMemo(() => {
    return registry.apps.filter((app) => {
      if (laneFilter !== 'all' && getAppRuntimeLane(app) !== laneFilter) return false;
      if (disciplineFilter !== 'all' && app.discipline !== disciplineFilter) return false;
      return true;
    });
  }, [registry.apps, laneFilter, disciplineFilter]);

  const runDesktop = async (app: RegistryAppEntry, failedTitle: string, work: () => Promise<void>) => {
    setActionAlert(null);
    setStatusMessage(null);
    setBusyAppId(app.id);
    try {
      await work();
    } catch (err) {
      if (isOsiStoreError(err)) {
        const unconfiguredRegistry =
          err.code === 'NOT_FOUND' && /registry\.v2\.json|trusted_keys\.json/i.test(err.message);
        setActionAlert(
          unconfiguredRegistry
            ? {
                code: err.code,
                title: `${getAppDisplayName(app)} requires a signed registry`,
                message:
                  'Dynamic package installs need ~/.osi/registry.v2.json and trusted_keys.json. Bundled studios open directly offline.',
              }
            : { code: err.code, title: `${failedTitle} (${err.code})`, message: err.message },
        );
      } else {
        setActionAlert({
          code: 'STORE_ERROR',
          title: failedTitle,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      setBusyAppId(null);
    }
  };

  const installOnDesktop = async (app: RegistryAppEntry, preview: PermissionPreview) => {
    const receipt = await osiStore.installVerified(app.id, preview.toVersion, consentTokenFor(preview));
    setReceipts((prev) => ({ ...prev, [app.id]: receipt }));
    setStatusMessage(`Installed ${getAppDisplayName(app)} v${receipt.version}.`);
    await refreshDesktopApps();
  };

  const handleDesktopInstall = (app: RegistryAppEntry) => {
    if (app.revoked) {
      setActionAlert({
        code: 'APP_REVOKED',
        title: `${getAppDisplayName(app)} is revoked (APP_REVOKED)`,
        message: `App "${app.id}" is marked as revoked in the registry and cannot be installed.`,
      });
      return Promise.resolve();
    }
    return runDesktop(app, `Could not install ${getAppDisplayName(app)}`, async () => {
      const preview = await osiStore.previewPermissionDiff(app.id, app.version);
      if (preview.requiresConsent || preview.reasons.length > 0) {
        setPendingReconsent({
          app,
          targetVersion: preview.toVersion,
          reasons: preview.reasons,
          preview,
        });
        return;
      }
      await installOnDesktop(app, preview);
    });
  };

  const handleDesktopRollback = (app: RegistryAppEntry) =>
    runDesktop(app, `Could not roll back ${getAppDisplayName(app)}`, async () => {
      const receipt = await osiStore.rollbackApp(app.id);
      setReceipts(({ [app.id]: _dropped, ...rest }) => rest);
      setStatusMessage(`Rolled back ${getAppDisplayName(app)} to v${receipt.activeVersion}.`);
      await refreshDesktopApps();
    });

  const handleApprove = () => {
    if (!pendingReconsent) return;
    const { app, preview } = pendingReconsent;
    setPendingReconsent(null);
    void runDesktop(app, `Could not install ${getAppDisplayName(app)}`, () => installOnDesktop(app, preview));
  };

  const handleOpenAutoUi = (app: RegistryAppEntry) => {
    if (app.revoked) {
      setActionAlert({
        code: 'APP_REVOKED',
        title: `${getAppDisplayName(app)} is revoked (APP_REVOKED)`,
        message: `App "${app.id}" is marked as revoked in the registry and cannot be launched.`,
      });
      return;
    }
    if (onOpenAutoUi) {
      onOpenAutoUi(app);
    }
    if (AUTO_UI_PACKS.some((p) => p.id === app.id)) {
      setActiveAutoUiPackId(app.id);
    }
  };

  return (
    <section data-testid="store-catalog" aria-label="Catalog" className="space-y-6">
      {/* Minimal Header */}
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-[28px] leading-[1.08] font-bold tracking-[-0.035em] text-white sm:text-[36px]">
            Catalog
          </h1>
          <p className="mt-1.5 text-[14px] text-muted">
            {mode === 'desktop'
              ? 'Bundled studios open offline. Add sidecars and tools from a signed registry.'
              : 'Run web studios directly, or install signed packages in Desktop.'}
          </p>
        </div>
        <span
          data-testid="store-catalog-status"
          data-signature-status={verification.signatureStatus}
          className="font-mono text-[11px] text-muted"
        >
          {visibleApps.length} of {registry.apps.length} tools
        </span>
      </div>

      {/* Single Clean Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.06] pb-4">
        <div
          className="flex flex-wrap items-center gap-1 rounded-2xl border border-white/[0.08] bg-white/[0.025] p-1"
          role="group"
          aria-label="Filter by discipline"
        >
          {(['all', 'biology', 'chemistry', 'analysis'] as const).map((disc) => {
            const active = disciplineFilter === disc;
            return (
              <button
                key={disc}
                type="button"
                data-testid={`store-filter-discipline-${disc}`}
                aria-pressed={active}
                onClick={() => setDisciplineFilter(disc)}
                className={`rounded-xl px-3 py-1.5 text-[12.5px] font-medium transition ${
                  active ? 'bg-white text-obsidian font-semibold' : 'text-muted hover:text-white'
                }`}
              >
                {DISCIPLINE_LABELS[disc]}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter by runtime">
          {(['all', 'tier-0', 'tier-1', 'tier-2'] as const).map((lane) => {
            const active = laneFilter === lane;
            const label = lane === 'all' ? 'All runtimes' : LANE_LABEL[lane];
            return (
              <button
                key={lane}
                type="button"
                data-testid={`store-filter-lane-${lane}`}
                aria-pressed={active}
                onClick={() => setLaneFilter(lane)}
                className={`rounded-full border px-3 py-1 text-[11.5px] font-medium transition ${
                  active
                    ? 'border-white/30 bg-white/10 text-white'
                    : 'border-white/[0.08] bg-transparent text-muted hover:border-white/20 hover:text-ink'
                }`}
              >
                {label}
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
          className="flex items-start justify-between gap-3 rounded-2xl border border-rose-400/35 bg-rose-500/10 p-4 text-rose-100"
        >
          <div className="flex items-start gap-2.5">
            <AlertOctagon className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" aria-hidden="true" />
            <div>
              <h3 className="text-[13.5px] font-semibold text-white">{securityAlert.title}</h3>
              <p className="mt-0.5 font-mono text-[11.5px] text-rose-200">{securityAlert.message}</p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Dismiss alert"
            onClick={() => (actionAlert ? setActionAlert(null) : setCatalogAlertDismissed(true))}
            className="rounded-lg p-1 text-subtle hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Status Banner (Desktop install feedback) */}
      {statusMessage && (
        <div
          role="status"
          data-testid="store-status-banner"
          className="flex items-center justify-between gap-3 rounded-2xl border border-emerald-400/25 bg-emerald-400/[0.08] px-4 py-3 text-[13px] text-emerald-100"
        >
          <span className="inline-flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-300" aria-hidden="true" />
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

      {/* Clean Studio-Matched App Grid */}
      <div className="studio-grid">
        {visibleApps.map((app) => {
          const lane = getAppRuntimeLane(app);
          const installed = mode === 'desktop' ? desktopApps[app.id] : undefined;
          const receipt = installed && receipts[app.id]?.version === installed.version ? receipts[app.id] : undefined;
          const busy = busyAppId === app.id;
          const displayName = getAppDisplayName(app);
          const matchedStudio = findStudio(studios, app.id);
          const accent = sanitizeStoreAccentHex(matchedStudio?.accentHex ?? getAppAccentHex(app));
          const isRevoked = Boolean(app.revoked);
          let resolution: { url: string; desktopDeepLink: string };
          try {
            resolution = resolveStudioBundleUrl(app, { registry, r2Reachable });
          } catch {
            resolution = {
              url: '',
              desktopDeepLink: `openscienceinfra://open?studio=${encodeURIComponent(app.id)}`,
            };
          }
          const hasAutoUi = lane === 'tier-2' || AUTO_UI_PACKS.some((p) => p.id === app.id);
          const canOpenBundledDesktop = Boolean(mode === 'desktop' && matchedStudio?.bundled && onLaunchBundle);
          const canOpenDesktopAutoUi = Boolean(mode === 'desktop' && hasAutoUi && onOpenAutoUi);

          return (
            <article
              key={app.id}
              data-testid={`store-app-card-${app.id}`}
              data-lane={lane}
              data-discipline={app.discipline}
              className="studio-card glass group relative flex flex-col overflow-hidden rounded-[20px] p-5"
            >
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -top-24 -left-16 h-52 w-64 rounded-full opacity-55 blur-3xl transition-opacity duration-300 group-hover:opacity-85"
                style={{ background: hexToRgba(accent, 0.16) }}
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-6 top-0 h-px"
                style={{ background: `linear-gradient(90deg, transparent, ${hexToRgba(accent, 0.65)}, transparent)` }}
              />

              <div className="relative flex items-center gap-3">
                {matchedStudio?.icon ? (
                  <img
                    src={matchedStudio.icon}
                    alt=""
                    width={40}
                    height={40}
                    className="h-10 w-10 shrink-0 rounded-xl"
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-[15px] font-semibold tracking-[-0.03em]"
                    style={{
                      color: accent,
                      background: `linear-gradient(145deg, ${hexToRgba(accent, 0.2)}, ${hexToRgba(accent, 0.05)})`,
                      boxShadow: `inset 0 0 0 1px ${hexToRgba(accent, 0.3)}`,
                    }}
                  >
                    {displayName.slice(0, 2)}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <h3 className="truncate text-[16px] font-semibold tracking-[-0.02em] text-white">
                      {displayName}
                    </h3>
                    <span data-testid={`store-version-${app.id}`} className="font-mono text-[10.5px] text-muted">
                      v{installed?.version ?? app.version}
                    </span>
                  </div>
                  <div className="mt-1 flex items-center gap-2 font-mono text-[10px] tracking-wider uppercase">
                    <span style={{ color: accent }}>{app.discipline}</span>
                    <span className="text-white/20">·</span>
                    <span className="text-muted">{LANE_LABEL[lane]}</span>
                    {canOpenBundledDesktop && !installed && (
                      <span data-testid={`store-bundled-status-${app.id}`} className="text-emerald-300">
                        · Bundled
                      </span>
                    )}
                    {receipt && (
                      <span data-testid={`store-sha-status-${app.id}`} className="text-emerald-300">
                        · Verified
                      </span>
                    )}
                    {app.revoked && <span className="text-rose-300">· Revoked</span>}
                  </div>
                </div>
              </div>

              <p className="mt-3.5 text-[13.5px] leading-relaxed text-subtle">{app.description}</p>

              {/* Clean Actions (1–2 real actions only) */}
              <div className="mt-auto flex items-center gap-2 pt-5">
                {mode === 'desktop' ? (
                  canOpenBundledDesktop && onLaunchBundle ? (
                    <>
                      <button
                        type="button"
                        data-testid={`store-launch-desktop-${app.id}`}
                        disabled={busyAppId !== null || isRevoked}
                        onClick={() => {
                          if (!isRevoked) onLaunchBundle(app, resolution.url);
                        }}
                        className="press-scale flex min-h-10 flex-1 items-center justify-between rounded-xl border border-white/[0.1] bg-white/[0.04] px-3.5 text-[13px] font-medium text-white hover:border-white/[0.22] hover:bg-white/[0.09] disabled:opacity-50"
                      >
                        <span>{isRevoked ? 'Revoked' : 'Open'}</span>
                        <ArrowUpRight className="h-4 w-4 text-muted group-hover:text-white" aria-hidden="true" />
                      </button>
                      {installed && installed.version !== app.version && (
                        <button
                          type="button"
                          data-testid={`store-install-${app.id}`}
                          disabled={busyAppId !== null || isRevoked}
                          onClick={() => void handleDesktopInstall(app)}
                          className="press-scale inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-white px-3 text-[12.5px] font-semibold text-obsidian disabled:opacity-50"
                        >
                          <Download className="h-3.5 w-3.5" aria-hidden="true" />
                          {busy ? 'Updating…' : `v${app.version}`}
                        </button>
                      )}
                      {installed?.previousVersion && (
                        <button
                          type="button"
                          data-testid={`store-rollback-${app.id}`}
                          disabled={busyAppId !== null}
                          onClick={() => void handleDesktopRollback(app)}
                          className="press-scale inline-flex min-h-10 items-center gap-1 rounded-xl border border-white/[0.12] bg-white/[0.04] px-3 text-[12.5px] font-medium text-subtle hover:text-white disabled:opacity-50"
                        >
                          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                          v{installed.previousVersion}
                        </button>
                      )}
                    </>
                  ) : canOpenDesktopAutoUi ? (
                    <button
                      type="button"
                      data-testid={`store-open-autoui-${app.id}`}
                      disabled={isRevoked}
                      onClick={() => handleOpenAutoUi(app)}
                      className="press-scale flex min-h-10 flex-1 items-center justify-between rounded-xl border border-white/[0.1] bg-white/[0.04] px-3.5 text-[13px] font-medium text-white hover:border-white/[0.22] hover:bg-white/[0.09] disabled:opacity-50"
                    >
                      <span>{isRevoked ? 'Revoked' : 'Open Tool'}</span>
                      <ArrowUpRight className="h-4 w-4 text-muted group-hover:text-white" aria-hidden="true" />
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        data-testid={`store-install-${app.id}`}
                        disabled={busyAppId !== null || isRevoked}
                        onClick={() => void handleDesktopInstall(app)}
                        className="press-scale inline-flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-xl bg-white px-3.5 text-[13px] font-semibold text-obsidian disabled:opacity-50"
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden="true" />
                        {isRevoked
                          ? 'Revoked'
                          : busy
                            ? 'Installing…'
                            : installed && installed.version !== app.version
                              ? `Update to v${app.version}`
                              : installed
                                ? 'Reinstall'
                                : 'Install'}
                      </button>
                      {installed?.previousVersion && (
                        <button
                          type="button"
                          data-testid={`store-rollback-${app.id}`}
                          disabled={busyAppId !== null}
                          onClick={() => void handleDesktopRollback(app)}
                          className="press-scale inline-flex min-h-10 items-center gap-1 rounded-xl border border-white/[0.12] bg-white/[0.04] px-3 text-[12.5px] font-medium text-subtle hover:text-white disabled:opacity-50"
                        >
                          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                          v{installed.previousVersion}
                        </button>
                      )}
                      {hasAutoUi && (
                        <button
                          type="button"
                          data-testid={`store-open-autoui-${app.id}`}
                          disabled={isRevoked}
                          onClick={() => handleOpenAutoUi(app)}
                          className="press-scale inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-white/[0.12] bg-white/[0.04] px-3 text-[12.5px] font-medium text-ink hover:border-white/25 hover:text-white disabled:opacity-50"
                        >
                          <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                          Open
                        </button>
                      )}
                    </>
                  )
                ) : (
                  <>
                    {lane === 'tier-0' && onLaunchBundle ? (
                      <button
                        type="button"
                        data-testid={`store-launch-web-${app.id}`}
                        disabled={isRevoked || !resolution.url}
                        onClick={() => {
                          if (!isRevoked && resolution.url) onLaunchBundle(app, resolution.url);
                        }}
                        className="press-scale flex min-h-10 flex-1 items-center justify-between rounded-xl border border-white/[0.1] bg-white/[0.04] px-3.5 text-[13px] font-medium text-white hover:border-white/[0.22] hover:bg-white/[0.09] disabled:opacity-50"
                      >
                        <span>{isRevoked ? 'Revoked' : 'Open'}</span>
                        <ArrowUpRight className="h-4 w-4 text-muted group-hover:text-white" aria-hidden="true" />
                      </button>
                    ) : hasAutoUi ? (
                      <button
                        type="button"
                        data-testid={`store-open-autoui-${app.id}`}
                        disabled={isRevoked}
                        onClick={() => handleOpenAutoUi(app)}
                        className="press-scale flex min-h-10 flex-1 items-center justify-between rounded-xl border border-white/[0.1] bg-white/[0.04] px-3.5 text-[13px] font-medium text-white hover:border-white/[0.22] hover:bg-white/[0.09] disabled:opacity-50"
                      >
                        <span>{isRevoked ? 'Revoked' : 'Open Tool'}</span>
                        <ArrowUpRight className="h-4 w-4 text-muted group-hover:text-white" aria-hidden="true" />
                      </button>
                    ) : null}

                    <a
                      href={resolution.desktopDeepLink}
                      data-testid={`store-desktop-link-${app.id}`}
                      className={`press-scale inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-white/[0.1] bg-transparent px-3 text-[12.5px] font-medium text-muted hover:border-white/20 hover:text-white ${
                        lane === 'tier-1' ? 'flex-1' : ''
                      }`}
                    >
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                      Desktop
                    </a>
                  </>
                )}
              </div>
            </article>
          );
        })}
      </div>

      {/* Inline Auto-UI Renderer */}
      {activeAutoUiPackId && (
        <div data-testid="store-inline-autoui">
          <AutoUiRenderer
            key={activeAutoUiPackId}
            packId={activeAutoUiPackId}
            onOpenInContactSheet={onOpenInContactSheet}
            onClose={() => setActiveAutoUiPackId(null)}
          />
        </div>
      )}

      {/* Desktop Permission-Diff Re-Consent Modal */}
      {pendingReconsent && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="reconsent-modal-title"
          data-testid="permission-reconsent-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
        >
          <div className="glass w-full max-w-lg rounded-2xl bg-[#0b0d12]/95 p-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-amber-300" aria-hidden="true" />
                <h3 id="reconsent-modal-title" className="text-[15px] font-semibold text-white">
                  Confirm Permissions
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
              {pendingReconsent.preview.firstInstall ? 'Installing ' : 'Updating '}
              <strong className="text-white">{getAppDisplayName(pendingReconsent.app)}</strong> to{' '}
              <code className="font-mono text-white">v{pendingReconsent.targetVersion}</code> requests:
            </p>

            <ul
              data-testid="permission-diff-list"
              className="mt-3 space-y-1.5 rounded-xl border border-white/[0.1] bg-obsidian/80 p-3 font-mono text-[12px] text-subtle"
            >
              {pendingReconsent.reasons.map((reason) => (
                <li key={reason}>· {reason}</li>
              ))}
            </ul>

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                data-testid="reconsent-cancel-btn"
                onClick={() => setPendingReconsent(null)}
                className="rounded-xl border border-white/12 bg-white/[0.04] px-3.5 py-2 text-[12.5px] font-medium text-subtle hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="reconsent-approve-btn"
                onClick={handleApprove}
                className="rounded-xl bg-white px-3.5 py-2 text-[12.5px] font-semibold text-obsidian hover:opacity-90"
              >
                Approve &amp; Install
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
