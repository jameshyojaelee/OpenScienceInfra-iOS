import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { HandoffPayload, PickedFile } from '@osi/mobile-kit';
import { Inbox, Plug, Sparkles, X } from 'lucide-react';
import {
  AUTO_UI_PACKS,
  AutoUiRenderer,
  OKABE_ITO_PALETTE,
  type AutoUiCapabilitySpec,
  type AutoUiPackSpec,
  type AutoUiRunResult,
} from './components/AutoUiRenderer';
import { CommandPalette } from './components/CommandPalette';
import { ConnectAiWizard } from './components/ConnectAiWizard';
import { ContactSheetQc } from './components/ContactSheetQc';
import { DisciplineTabs } from './components/DisciplineTabs';
import { DropZoneHome } from './components/DropZoneHome';
import { HandoffInbox, type LoadState } from './components/HandoffInbox';
import { CommandPaletteTrigger, ImportMenu, ProjectSwitcher, StrictOfflineToggle, Wordmark } from './components/HubHeader';
import { ImportSheet, type ImportItem } from './components/ImportSheet';
import { LabPartnerDrawer } from './components/LabPartnerDrawer';
import { LedgerView } from './components/LedgerView';
import { MissionControlView } from './components/MissionControlView';
import {
  HeaderInstallButton,
  InstallAppSheet,
  PwaInstallBanner,
  usePwaInstall,
} from './components/PwaInstallBanner';
import { RecipeShareDrawer } from './components/RecipeShareDrawer';
import { StoreCatalog } from './components/StoreCatalog';
import { StudioCard } from './components/StudioCard';
import { VaultBrowser } from './components/VaultBrowser';
import { createHubAgentClient, type AgentClient } from './lib/agent';
import {
  createHubPlatform,
  invokeOpenDesktopStudioWindow,
  isOsiDesktopHost,
  type ClientStatusInfo,
  type HubPlatform,
  type LedgerEntriesResponse,
  type OpenFileEvent,
  type ProjectInfo,
  type VaultRunRecord,
} from './lib/platform';
import { getAppDisplayName, probeAndResolveStudioBundleUrl, type RegistryAppEntry } from './lib/registryLoader';
import {
  batchManifestRelativeName,
  buildBatchRefsManifest,
  buildStudioLaunchUrl,
  createBatchRunId,
  defaultNavigate,
  isRemoteUrl,
  openStudio,
  routeFileToStudio,
  type LaunchOptions,
  type Navigate,
} from './lib/routing';
import {
  makeFlag,
  needsScale,
  seedFrom,
  type HubRun,
  type ReviewWrite,
  type RunSampleItem,
  type SampleOverride,
} from './lib/runs';
import type { StarterPack } from './lib/starterPacks';
import {
  STUDIOS,
  allSupportedExtensions,
  countByDiscipline,
  filterStudios,
  findStudio,
  type DisciplineFilter,
  type StudioEntry,
} from './lib/studios';
import { groupVaultFiles, type VaultFileView } from './lib/vault';

interface Notice {
  id: number;
  tone: 'info' | 'error';
  title: string;
  body?: string;
}

type HubView = 'home' | 'contact-sheet' | 'store' | 'autoui' | 'ledger' | 'mission-control';

interface PendingBrokerAct {
  planId: string;
  app: string;
  tool: string;
  effect: string;
  args: Record<string, unknown>;
  argsSha256: string;
  resolve: (approved: boolean) => void;
}

const DISCIPLINE_AURA: Record<DisciplineFilter, string> = {
  all: 'radial-gradient(closest-side, rgba(96,165,250,0.20), rgba(167,139,250,0.10) 55%, transparent)',
  biology: 'radial-gradient(closest-side, rgba(167,139,250,0.24), rgba(56,189,248,0.10) 55%, transparent)',
  chemistry: 'radial-gradient(closest-side, rgba(251,113,133,0.24), rgba(56,189,248,0.09) 55%, transparent)',
  analysis: 'radial-gradient(closest-side, rgba(96,165,250,0.24), rgba(222,116,84,0.11) 55%, transparent)',
};

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

/** Native builds bundle their studios, so only a browser has to look for a working remote copy. */
const isNativeHost = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/** Numbers come only from `numericValue`. An item without one keeps its text and has no value. */
export function runFromAutoUiResult(result: AutoUiRunResult): HubRun {
  const runId = createBatchRunId();
  const nowIso = new Date().toISOString();
  const cal = result.calibration
    ? { status: result.calibration.status, umPerPx: result.calibration.um_per_px }
    : null;
  const items: RunSampleItem[] = result.contactSheetItems.map((entry, idx) => {
    const sampleId = `S${String(idx + 1).padStart(2, '0')}`;
    const numericValue = typeof entry.numericValue === 'number' && Number.isFinite(entry.numericValue) ? entry.numericValue : null;
    const unit = entry.unit ?? '';
    return {
      sampleId,
      // Not the tool's own ID, which may hold characters that `Reviews/<artifactId>/` refuses.
      artifactId: `${runId}_${sampleId}`,
      fileName: `${entry.label.replace(/\s+/g, '_')}.json`,
      path: `OSI-Vault/Stats/${runId}/${entry.id || sampleId}.json`,
      sizeBytes: 0,
      sha256: null,
      clinical: result.privacyMode === 'strict_offline',
      calibration: cal,
      metrics: [
        {
          key: 'summary',
          label: entry.label,
          value: numericValue,
          unit,
          text: entry.metric,
          requiresCalibration: cal !== null && needsScale(unit),
        },
      ],
      flags:
        entry.status === 'pass'
          ? []
          : [makeFlag(entry.status === 'refused' ? 'uncalibrated_scale' : 'flagged_by_tool', `${entry.label}: ${entry.metric}`)],
      params: { capabilityId: result.capabilityId },
      manualOverride: false,
      decision: 'pending',
      decisionReason: null,
      recomputePending: false,
      thumbnailDataUrl: null,
    };
  });
  return {
    runId,
    title: `${result.packId} · ${result.capabilityId}`,
    studioSlug: result.packId === 'lab-skills' ? 'lab-skills' : 'sigcurve',
    source: 'pulled',
    createdAtIso: nowIso,
    studyState: 'EXPLORATORY',
    privacyTier: result.privacyMode,
    clinicalStrictOffline: result.privacyMode === 'strict_offline',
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
        unitId: '',
        condition: '',
        role: 'test',
      })),
    },
    ledgerEvents: [],
    reviews: [],
    palette: 'okabe-ito',
  };
}

/** Convert a disk-hydrated `Runs/<runId>/osi-run.json` or `osi-refs.json` record into a HubRun. */
export function hubRunFromVaultRecord(rec: VaultRunRecord): HubRun {
  const payload = rec.payload ?? {};
  const measurements = Array.isArray(payload.measurements) ? payload.measurements : [];
  const items: RunSampleItem[] = measurements.slice(0, 50).map((m, idx) => {
    const obj = (m && typeof m === 'object' ? m : {}) as Record<string, unknown>;
    const sampleId = `S${String(idx + 1).padStart(2, '0')}`;
    const rawVal = typeof obj.value === 'number' && Number.isFinite(obj.value) ? obj.value : null;
    const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label : typeof obj.name === 'string' ? obj.name : sampleId;
    const unit = typeof obj.unit === 'string' ? obj.unit : '';
    return {
      sampleId,
      artifactId: `${rec.runId}_${sampleId}`,
      fileName: `${label.replace(/\s+/g, '_')}.json`,
      path: rec.relativePath || `Runs/${rec.runId}/osi-run.json`,
      sizeBytes: 0,
      sha256: null,
      clinical: rec.privacyTier === 'strict_offline',
      calibration: null,
      metrics: [
        {
          key: 'summary',
          label,
          value: rawVal,
          unit,
          text: rawVal !== null ? `${rawVal}${unit ? ` ${unit}` : ''}` : label,
          requiresCalibration: needsScale(unit),
        },
      ],
      flags: rec.status === 'ok' ? [] : [makeFlag('flagged_by_tool', `${rec.app}.${rec.tool}: ${rec.status}`)],
      params: { tool: rec.tool },
      manualOverride: false,
      decision: 'pending',
      decisionReason: null,
      recomputePending: false,
      thumbnailDataUrl: null,
    };
  });
  const studyState =
    rec.studyState === 'LOCKED' || rec.studyState === 'UNBLINDED' ? rec.studyState : 'EXPLORATORY';
  return {
    runId: rec.runId,
    title: `${rec.app} · ${rec.tool}`,
    studioSlug: rec.app,
    source: 'pulled',
    createdAtIso: rec.createdAtIso || new Date().toISOString(),
    studyState,
    privacyTier: rec.privacyTier,
    clinicalStrictOffline: rec.privacyTier === 'strict_offline',
    blinded: true,
    blindSeed: seedFrom(rec.runId),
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
        unitId: '',
        condition: '',
        role: 'test',
      })),
    },
    ledgerEvents: [],
    reviews: [],
    palette: 'okabe-ito',
  };
}

/** Map a live `OsiRunEnvelope` from `hub_broker_run` / `hub_broker_act_approve` into an AutoUiRunResult. */
export function autoUiResultFromBrokerEnvelope(
  pack: AutoUiPackSpec,
  capability: AutoUiCapabilitySpec,
  envelope: Record<string, unknown>,
  privacyMode: 'summary_only' | 'strict_offline' | 'open_local_default',
): AutoUiRunResult {
  const calRaw = (envelope.calibration && typeof envelope.calibration === 'object'
    ? envelope.calibration
    : null) as Record<string, unknown> | null;
  const umPerPx =
    calRaw && typeof calRaw.umPerPx === 'number' && Number.isFinite(calRaw.umPerPx) && calRaw.umPerPx > 0
      ? calRaw.umPerPx
      : null;
  const calStatus =
    calRaw?.status === 'measured' && umPerPx !== null
      ? 'measured'
      : calRaw?.status === 'bound'
        ? 'bound'
        : 'refused';
  const measurements = Array.isArray(envelope.measurements) ? envelope.measurements : [];
  const paletteCycle = [
    OKABE_ITO_PALETTE.blue,
    OKABE_ITO_PALETTE.orange,
    OKABE_ITO_PALETTE.bluishGreen,
    OKABE_ITO_PALETTE.skyBlue,
    OKABE_ITO_PALETTE.reddishPurple,
    OKABE_ITO_PALETTE.vermillion,
  ];
  const rows: Array<Record<string, string | number | null>> = [];
  const series: AutoUiRunResult['figure']['series'] = [];
  const contactSheetItems: AutoUiRunResult['contactSheetItems'] = [];
  measurements.slice(0, 64).forEach((entry, idx) => {
    const obj = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const label = String(obj.label ?? obj.name ?? obj.key ?? `Item ${idx + 1}`);
    const numericValue = typeof obj.value === 'number' && Number.isFinite(obj.value) ? obj.value : null;
    const unit = typeof obj.unit === 'string' ? obj.unit : '';
    const color = paletteCycle[idx % paletteCycle.length]!;
    rows.push({
      item: label,
      value: numericValue,
      unit: unit || '—',
      status: String(obj.status ?? 'pass'),
    });
    if (numericValue !== null) {
      series.push({ label, value: numericValue, color, unit: unit || undefined });
    }
    contactSheetItems.push({
      id: `m_${idx + 1}`,
      label,
      metric: numericValue !== null ? `${numericValue}${unit ? ` ${unit}` : ''}` : String(obj.summary ?? 'Recorded'),
      numericValue,
      unit: unit || undefined,
      status: obj.status === 'refused' ? 'refused' : obj.status === 'flag' ? 'flag' : 'pass',
      color,
    });
  });

  if (rows.length === 0) {
    const runId = typeof envelope.runId === 'string' ? envelope.runId : 'run';
    rows.push({
      item: `${pack.id}.${capability.tool}`,
      value: null,
      unit: '—',
      status: String(envelope.status ?? 'ok'),
    });
    contactSheetItems.push({
      id: runId,
      label: `${pack.id}.${capability.tool}`,
      metric: `Completed (${runId})`,
      numericValue: null,
      status: 'pass',
      color: OKABE_ITO_PALETTE.bluishGreen,
    });
  }

  return {
    packId: pack.id,
    capabilityId: capability.id,
    status: envelope.status === 'flagged' ? 'qc_flagged' : envelope.status === 'error' ? 'failed' : 'ok',
    privacyMode,
    calibration: calRaw ? { status: calStatus, um_per_px: umPerPx } : undefined,
    summary: `${pack.name} · ${capability.tool} completed (${String(envelope.runId ?? 'live')})`,
    table: { columns: ['item', 'value', 'unit', 'status'], rows },
    figure: {
      title: `${capability.title} Summary`,
      subtitle: `Run ${String(envelope.runId ?? 'live')}`,
      palette: 'okabe-ito',
      series,
    },
    contactSheetItems,
  };
}

export interface AppProps {
  studios?: readonly StudioEntry[];
  platform?: HubPlatform;
  agentClient?: AgentClient;
  navigate?: Navigate;
}

export default function App({
  studios = STUDIOS,
  platform: platformProp,
  agentClient: agentClientProp,
  navigate = defaultNavigate,
}: AppProps) {
  const platform = useMemo(() => platformProp ?? createHubPlatform(), [platformProp]);
  const agentClient = useMemo(() => agentClientProp ?? createHubAgentClient(), [agentClientProp]);
  const pwaInstall = usePwaInstall();

  const [view, setView] = useState<HubView>('home');
  const [filter, setFilter] = useState<DisciplineFilter>('all');
  const [strictOffline, setStrictOffline] = useState(false);
  const [offlineBusy, setOfflineBusy] = useState(true);
  const [importBusy, setImportBusy] = useState(false);
  const [importItems, setImportItems] = useState<ImportItem[] | null>(null);
  const [launchingStudio, setLaunchingStudio] = useState<StudioEntry | null>(null);
  const [handoffs, setHandoffs] = useState<HandoffPayload[]>([]);
  const [handoffState, setHandoffState] = useState<LoadState>('loading');
  const [vaultFiles, setVaultFiles] = useState<PickedFile[]>([]);
  const [vaultState, setVaultState] = useState<LoadState>('loading');
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeSeq = useRef(0);

  // Phase 2 Wet-Lab Hub state: start clean (no fake example runs cluttering first load)
  const [runs, setRuns] = useState<HubRun[]>([]);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [recipeRunId, setRecipeRunId] = useState<string | null>(null);
  const [connectAiOpen, setConnectAiOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [pendingAiFix, setPendingAiFix] = useState<SampleOverride | null>(null);
  const [autoUiPackId, setAutoUiPackId] = useState<string | undefined>(undefined);
  const [autoUiCapabilityId, setAutoUiCapabilityId] = useState<string | undefined>(undefined);

  // Layer 1 Desktop persistence: Study Vault projects, hash-chained ledger, AI client statuses, and 2-step act approval
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [activeProject, setActiveProject] = useState<string | null>(null);
  const [ledgerData, setLedgerData] = useState<LedgerEntriesResponse | null>(null);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [clientStatuses, setClientStatuses] = useState<ClientStatusInfo[]>([]);
  const [pendingAct, setPendingAct] = useState<PendingBrokerAct | null>(null);

  // Layer 2 AI Lab Partner Drawer & Layer 3 Mission Control state
  const [labPartnerOpen, setLabPartnerOpen] = useState(false);
  const [missionControlThreadId, setMissionControlThreadId] = useState<string | null>(null);
  const [pendingApprovalsCount, setPendingApprovalsCount] = useState(0);

  const activeRun = useMemo(
    () => runs.find((r) => r.runId === activeRunId) ?? null,
    [runs, activeRunId],
  );
  const recipeRun = useMemo(
    () => runs.find((r) => r.runId === recipeRunId) ?? null,
    [runs, recipeRunId],
  );

  const visibleStudios = useMemo(() => filterStudios(studios, filter), [studios, filter]);
  const counts = useMemo(() => countByDiscipline(studios), [studios]);
  const extensions = useMemo(() => allSupportedExtensions(studios), [studios]);
  const vaultGroups = useMemo(() => groupVaultFiles(vaultFiles, studios), [vaultFiles, studios]);

  const showNotice = useCallback((n: Omit<Notice, 'id'>) => {
    noticeSeq.current += 1;
    setNotice({ ...n, id: noticeSeq.current });
  }, []);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice((cur) => (cur?.id === notice.id ? null : cur)), 6500);
    return () => clearTimeout(t);
  }, [notice]);

  const upsertRun = useCallback((updated: HubRun) => {
    setRuns((prev) => {
      const idx = prev.findIndex((r) => r.runId === updated.runId);
      if (idx === -1) return [updated, ...prev];
      const next = [...prev];
      next[idx] = updated;
      return next;
    });
  }, []);

  const handleStartRuns = useCallback((newRuns: HubRun[]) => {
    if (newRuns.length === 0) return;
    setRuns((prev) => {
      const existingIds = new Set(newRuns.map((r) => r.runId));
      return [...newRuns, ...prev.filter((r) => !existingIds.has(r.runId))];
    });
    setActiveRunId(newRuns[0]!.runId);
    setPendingAiFix(null);
    setView('contact-sheet');
  }, []);

  const handleOpenContactSheet = useCallback((run: HubRun) => {
    upsertRun(run);
    setActiveRunId(run.runId);
    setPendingAiFix(null);
    setView('contact-sheet');
  }, [upsertRun]);

  const handleOpenRecipe = useCallback((run: HubRun) => {
    upsertRun(run);
    setRecipeRunId(run.runId);
  }, [upsertRun]);

  const handleOpenPack = useCallback(
    (pack: StarterPack) => {
      if (pack.apps.some((a) => a.slug === 'lab-skills')) {
        setAutoUiPackId('lab-skills');
        setAutoUiCapabilityId(undefined);
      }
      setView('store');
      showNotice({
        tone: 'info',
        title: `${pack.name} starter pack`,
        body: `Includes ${pack.apps.map((a) => a.name).join(', ')}. Install or verify tools from the Store catalog.`,
      });
    },
    [showNotice],
  );

  const handleRecordReview = useCallback(
    async (review: ReviewWrite) => {
      if (platform.vaultWriteBytes) {
        const rel = review.path.replace(/^Reviews\//, '');
        await platform.vaultWriteBytes(
          'reviews',
          rel,
          utf8ToBase64(JSON.stringify(review.record, null, 2)),
        );
      }
    },
    [platform],
  );

  const handleOpenAutoUiResultInContactSheet = useCallback(
    (result: AutoUiRunResult) => {
      const created = runFromAutoUiResult(result);
      upsertRun(created);
      setActiveRunId(created.runId);
      setPendingAiFix(null);
      setView('contact-sheet');
    },
    [upsertRun],
  );

  /** 1-tap launch into a studio, forwarding a file or handoff with zero-flash curtain on real runtime. */
  const launch = useCallback(
    (slug: string, options: LaunchOptions = {}) => {
      const useAnimatedCurtain = navigate === defaultNavigate;
      const target = findStudio(studios, slug);
      // On Desktop, studios MUST NEVER run inside the Hub's `main` window (prevents
      // `history.replaceState` Hub impersonation). Always open an isolated `studio-<slug>` window.
      if (isOsiDesktopHost()) {
        platform.haptic('selection');
        void invokeOpenDesktopStudioWindow(slug, options).catch(() => {
          showNotice({
            tone: 'error',
            title: `Couldn’t open ${target?.name ?? slug} in an isolated window`,
            body: 'Install the studio from the Store or verify it is bundled for desktop.',
          });
        });
        if (target) {
          return {
            status: 'launched' as const,
            studio: target,
            url: `osiapp://${encodeURIComponent(slug)}/index.html`,
          };
        }
        return { status: 'unknown' as const, slug };
      }
      const isRemoteLaunch = Boolean(
        target?.bundled &&
          ((target.deliveryMode === 'r2-lazy' && !isNativeHost()) || isRemoteUrl(target.entry)),
      );
      if (isRemoteLaunch && target) {
        if (strictOffline) {
          platform.haptic('warning');
          showNotice({
            tone: 'error',
            title: `Strict Offline Mode blocked loading ${target.name}`,
            body: 'Remote studio bundles cannot be fetched while Strict Offline Mode is active. Open in OpenScienceInfra Desktop or disable Strict Offline Mode.',
          });
          return { status: 'pending' as const, studio: target, url: target.entry };
        }
        platform.haptic(useAnimatedCurtain ? 'medium' : 'selection');
        if (useAnimatedCurtain) setLaunchingStudio(target);
        if (options.filePath || options.handoffId || options.runId) {
          showNotice({
            tone: 'info',
            title: `Opening ${target.name} without sending local paths`,
            body: 'Your local file path stays on this device and is never placed in a remote URL.',
          });
        }
        // R2 first, then the studio's GitHub Pages copy when R2 does not answer.
        // Remote URLs never receive local file/handoff/run query parameters.
        void probeAndResolveStudioBundleUrl(slug)
          .then((bundle) => bundle.url)
          .catch(() => target.entry)
          .then((entry) => navigate(buildStudioLaunchUrl({ slug: target.slug, entry }, {})));
        return { status: 'launched' as const, studio: target, url: buildStudioLaunchUrl(target, {}) };
      }
      if (target?.bundled && useAnimatedCurtain) {
        platform.haptic('medium');
        setLaunchingStudio(target);
        const delayedNavigate: Navigate = (url) => {
          window.setTimeout(() => defaultNavigate(url), 170);
        };
        return openStudio(slug, studios, options, delayedNavigate);
      }
      platform.haptic('selection');
      const result = openStudio(slug, studios, options, navigate);
      if (result.status === 'pending') {
        const carried = options.handoffId ? 'The handoff stays in your inbox.' : options.filePath ? 'Your file stays in the Vault.' : '';
        showNotice({
          tone: 'info',
          title: `${result.studio.name} isn’t bundled in this build yet`,
          body: `Build its iOS module, then run npm run sync:studios. ${carried}`.trim(),
        });
      } else if (result.status === 'unknown') {
        showNotice({ tone: 'error', title: `No studio named “${slug}” is installed` });
      }
      return result;
    },
    [navigate, platform, showNotice, strictOffline, studios],
  );

  /** Store "Launch Web App": the Hub's own copy when it has one, otherwise the bundle the catalog lists. */
  const launchFromStore = useCallback(
    (app: RegistryAppEntry) => {
      if (app.revoked) {
        platform.haptic('warning');
        showNotice({
          tone: 'error',
          title: `${getAppDisplayName(app)} has been revoked`,
          body: 'Revoked packages cannot be launched from the Catalog.',
        });
        return;
      }
      if (isOsiDesktopHost() || findStudio(studios, app.id)?.bundled || isNativeHost()) {
        launch(app.id);
        return;
      }
      if (strictOffline) {
        platform.haptic('warning');
        showNotice({
          tone: 'error',
          title: `Strict Offline Mode blocked loading ${app.id}`,
          body: 'Remote web bundles cannot be fetched while Strict Offline Mode is active.',
        });
        return;
      }
      void probeAndResolveStudioBundleUrl(app)
        .then((bundle) => navigate(bundle.url))
        .catch((err: unknown) => {
          showNotice({
            tone: 'error',
            title: `Blocked untrusted bundle URL for ${app.id}`,
            body: err instanceof Error ? err.message : 'Catalog bundle URL failed origin verification.',
          });
        });
    },
    [launch, navigate, platform, showNotice, strictOffline, studios],
  );

  const loadHandoffs = useCallback(async () => {
    setHandoffState('loading');
    try {
      const list = await platform.listHandoffs();
      setHandoffs(Array.isArray(list) ? list : []);
      setHandoffState('ready');
    } catch {
      setHandoffs([]);
      setHandoffState('error');
    }
  }, [platform]);

  const loadVault = useCallback(async () => {
    setVaultState('loading');
    try {
      const list = await platform.vaultList();
      setVaultFiles(Array.isArray(list) ? list : []);
      setVaultState('ready');
    } catch {
      setVaultFiles([]);
      setVaultState('error');
    }
  }, [platform]);

  const loadProjects = useCallback(async () => {
    if (!platform.listProjects) return;
    try {
      const res = await platform.listProjects();
      setProjects(Array.isArray(res.projects) ? res.projects : []);
    } catch {
      /* ignore when vault root has not been initialized yet */
    }
  }, [platform]);

  const loadRunsFromDisk = useCallback(async (projectId: string | null) => {
    if (!platform.listRuns) return;
    try {
      const records = await platform.listRuns(projectId, 100);
      if (Array.isArray(records) && records.length > 0) {
        const hydrated = records.map(hubRunFromVaultRecord);
        setRuns((prev) => {
          const ids = new Set(hydrated.map((r) => r.runId));
          return [...hydrated, ...prev.filter((r) => !ids.has(r.runId))];
        });
      }
    } catch {
      /* keep current in-memory runs on error */
    }
  }, [platform]);

  const loadLedger = useCallback(async (projectId: string | null) => {
    if (!platform.readLedgerEntries) return;
    setLedgerLoading(true);
    try {
      const res = await platform.readLedgerEntries(projectId, 200);
      setLedgerData(res);
    } catch {
      setLedgerData(null);
    } finally {
      setLedgerLoading(false);
    }
  }, [platform]);

  const loadClientStatuses = useCallback(async () => {
    if (!platform.inspectClients) return;
    try {
      const list = await platform.inspectClients();
      setClientStatuses(Array.isArray(list) ? list : []);
    } catch {
      setClientStatuses([]);
    }
  }, [platform]);

  // Initial load: strict-offline flag, inbox, vault, and desktop Study projects/runs/ledger/clients.
  useEffect(() => {
    let cancelled = false;
    platform
      .getSystemInfo()
      .then((info) => {
        if (!cancelled) setStrictOffline(Boolean(info.strictOffline));
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setOfflineBusy(false);
      });
    void loadHandoffs();
    void loadVault();
    void loadProjects();
    void loadClientStatuses();
    return () => {
      cancelled = true;
    };
  }, [platform, loadHandoffs, loadVault, loadProjects, loadClientStatuses]);

  // Hydrate disk runs and ledger whenever the selected Study Vault project changes.
  useEffect(() => {
    void loadRunsFromDisk(activeProject);
    void loadLedger(activeProject);
  }, [activeProject, loadRunsFromDisk, loadLedger]);

  // Global `⌘J` / `Ctrl+J` shortcut to toggle the AI Lab Partner Drawer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        setLabPartnerOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Refresh AI client statuses whenever the Connect AI modal opens.
  useEffect(() => {
    if (connectAiOpen) {
      void loadClientStatuses();
    }
  }, [connectAiOpen, loadClientStatuses]);

  const handleCreateProject = useCallback(
    async (name: string) => {
      if (!platform.initProject) return;
      const created = await platform.initProject(name, strictOffline);
      await loadProjects();
      setActiveProject(created.id);
      showNotice({
        tone: 'info',
        title: `Study Vault “${created.id}” initialized`,
        body: `Privacy policy: ${created.privacyTier}`,
      });
    },
    [loadProjects, platform, showNotice, strictOffline],
  );

  const handleDesktopAutoUiExecute = useMemo(() => {
    if (!platform.brokerRun) return undefined;
    const brokerRun = platform.brokerRun;
    return async (
      pack: AutoUiPackSpec,
      capability: AutoUiCapabilitySpec,
      args: Record<string, unknown>,
    ): Promise<AutoUiRunResult> => {
      const privacyMode = strictOffline ? 'strict_offline' : 'summary_only';
      let envelope: Record<string, unknown>;
      if (capability.effect === 'write' || capability.effect === 'egress') {
        if (!platform.brokerActPlan || !platform.brokerActApprove) {
          throw new Error('Two-step approval bridge is unavailable on this host.');
        }
        const planned = await platform.brokerActPlan({
          project: activeProject,
          app: pack.id,
          tool: capability.tool,
          args,
        });
        const plan = (planned.plan ?? {}) as Record<string, unknown>;
        const planId = String(plan.planId ?? '');
        const argsSha256 = String(planned.argsSha256 ?? plan.argsSha256 ?? '');
        if (!planId || !argsSha256) {
          throw new Error('Broker did not return a valid approval plan.');
        }
        const approved = await new Promise<boolean>((resolve) => {
          setPendingAct({
            planId,
            app: pack.id,
            tool: capability.tool,
            effect: capability.effect,
            args,
            argsSha256,
            resolve,
          });
        });
        if (!approved) {
          throw new Error('Action cancelled before execution.');
        }
        const executed = await platform.brokerActApprove({
          project: activeProject,
          planId,
          app: pack.id,
          tool: capability.tool,
          args,
          argsSha256,
        });
        envelope = (executed.envelope ?? executed) as Record<string, unknown>;
      } else {
        envelope = await brokerRun({
          project: activeProject,
          app: pack.id,
          tool: capability.tool,
          args,
        });
      }
      void loadRunsFromDisk(activeProject);
      void loadLedger(activeProject);
      return autoUiResultFromBrokerEnvelope(pack, capability, envelope, privacyMode);
    };
  }, [activeProject, loadLedger, loadRunsFromDisk, platform, strictOffline]);

  // Host events: new handoffs refresh the inbox; files opened from Files.app / AirDrop route to a studio.
  const launchRef = useRef(launch);
  launchRef.current = launch;
  useEffect(() => {
    const offHandoff = platform.onHandoffReceived(() => {
      void loadHandoffs();
    });
    const offOpen = platform.onOpenFile((event: OpenFileEvent) => {
      const target = findStudio(studios, event.targetStudio) ?? routeFileToStudio(event.path, studios);
      if (target) {
        launchRef.current(target.slug, { filePath: event.path });
      } else {
        setImportItems([{ file: { path: event.path, name: event.path.split('/').pop() ?? event.path, extension: event.extension, sizeBytes: 0 }, isFolder: false, studio: null }]);
      }
      void loadVault();
    });
    const offHubNav = platform.onHubNavigation
      ? platform.onHubNavigation((event) => {
          void loadHandoffs();
          void loadVault();
          if (event.kind === 'open') {
            try {
              const parsed = new URL(event.url);
              const slug = parsed.searchParams.get('slug')?.trim().toLowerCase() ?? '';
              if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) && slug !== 'hub') {
                launchRef.current(slug, {
                  handoffId: parsed.searchParams.get('handoffId') ?? undefined,
                  filePath: parsed.searchParams.get('filePath') ?? undefined,
                  runId: parsed.searchParams.get('runId') ?? undefined,
                });
              }
            } catch {
              /* ignore malformed hub-navigation URL */
            }
          }
        })
      : () => {};
    return () => {
      offHandoff();
      offOpen();
      offHubNav();
    };
  }, [platform, studios, loadHandoffs, loadVault]);

  const toggleStrictOffline = useCallback(async () => {
    const next = !strictOffline;
    setStrictOffline(next);
    setOfflineBusy(true);
    platform.haptic(next ? 'success' : 'light');
    try {
      const persisted = await platform.setStrictOffline(next);
      setStrictOffline(typeof persisted === 'boolean' ? persisted : next);
    } catch {
      setStrictOffline(!next);
      showNotice({ tone: 'error', title: 'Couldn’t change Strict Offline Mode' });
    } finally {
      setOfflineBusy(false);
    }
  }, [platform, showNotice, strictOffline]);

  const handleImported = useCallback(
    (items: ImportItem[]) => {
      if (items.length === 0) return;
      const only = items[0];
      if (items.length === 1 && only?.studio) {
        launch(only.studio.slug, { filePath: only.file.path });
      } else {
        setImportItems(items);
      }
      if (platform.mode === 'native') void loadVault();
    },
    [launch, loadVault, platform.mode],
  );

  const pickFiles = useCallback(async () => {
    setImportBusy(true);
    try {
      const files = await platform.pickFiles(extensions);
      handleImported(
        (files ?? []).map((file) => ({ file, isFolder: false, studio: routeFileToStudio(file.name || file.path, studios) })),
      );
    } catch {
      showNotice({ tone: 'error', title: 'Import failed', body: 'The document picker could not copy the file into the Vault.' });
    } finally {
      setImportBusy(false);
    }
  }, [extensions, handleImported, platform, showNotice, studios]);

  const pickFolder = useCallback(async () => {
    setImportBusy(true);
    try {
      const folder = await platform.pickFolder();
      if (folder) {
        handleImported([{ file: folder, isFolder: true, studio: routeFileToStudio(folder.name || folder.path, studios) }]);
      }
    } catch {
      showNotice({ tone: 'error', title: 'Folder import failed' });
    } finally {
      setImportBusy(false);
    }
  }, [handleImported, platform, showNotice, studios]);

  const openBatch = useCallback(
    async (items: readonly ImportItem[], studio: StudioEntry) => {
      const runId = createBatchRunId();
      const manifest = buildBatchRefsManifest(
        runId,
        studio.slug,
        items.map((item) => item.file),
      );
      if (platform.vaultWriteBytes) {
        try {
          await platform.vaultWriteBytes(
            'handoff',
            batchManifestRelativeName(runId),
            utf8ToBase64(JSON.stringify(manifest, null, 2)),
          );
        } catch {
          showNotice({
            tone: 'error',
            title: 'Couldn’t save batch manifest',
            body: 'Could not write osi-refs.json to the Vault for this batch.',
          });
          return;
        }
      }
      setImportItems(null);
      launch(studio.slug, { runId });
    },
    [launch, platform, showNotice],
  );

  const openHandoff = useCallback((h: HandoffPayload) => launch(h.toStudio, { handoffId: h.handoffId }), [launch]);
  const openVaultFile = useCallback(
    (viewItem: VaultFileView) => {
      if (viewItem.studio) launch(viewItem.studio.slug, { filePath: viewItem.file.path });
    },
    [launch],
  );

  return (
    <div className="hub-scroll relative bg-obsidian text-ink">
      <div aria-hidden="true" className="bg-hairline-grid pointer-events-none absolute inset-x-0 top-0 h-[520px]" />
      <div
        aria-hidden="true"
        className="animate-aura pointer-events-none absolute top-[-180px] left-1/2 h-[440px] w-[860px] rounded-full blur-3xl"
        style={{ background: DISCIPLINE_AURA[filter] }}
      />

      <header className="hub-safe-top hub-safe-x sticky top-0 z-30 border-b border-white/[0.06] bg-obsidian/85 pb-3 backdrop-blur-xl">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-5">
            <Wordmark />
            <nav aria-label="Workspace navigation" className="flex items-center gap-0.5 rounded-full border border-white/[0.08] bg-white/[0.025] p-1">
              <button
                type="button"
                data-testid="nav-home"
                aria-current={view === 'home' ? 'page' : undefined}
                onClick={() => setView('home')}
                className={`inline-flex min-h-8 items-center rounded-full px-3.5 text-[12.5px] font-medium transition ${
                  view === 'home' ? 'bg-white text-obsidian font-semibold' : 'text-muted hover:text-white'
                }`}
              >
                Studios
              </button>
              <button
                type="button"
                data-testid="nav-store"
                aria-current={view === 'store' ? 'page' : undefined}
                onClick={() => setView('store')}
                className={`inline-flex min-h-8 items-center rounded-full px-3.5 text-[12.5px] font-medium transition ${
                  view === 'store' ? 'bg-white text-obsidian font-semibold' : 'text-muted hover:text-white'
                }`}
              >
                Catalog
              </button>
              <button
                type="button"
                data-testid="nav-autoui"
                aria-current={view === 'autoui' ? 'page' : undefined}
                onClick={() => setView('autoui')}
                className={`inline-flex min-h-8 items-center rounded-full px-3.5 text-[12.5px] font-medium transition ${
                  view === 'autoui' ? 'bg-white text-obsidian font-semibold' : 'text-muted hover:text-white'
                }`}
              >
                Tools
              </button>
              <button
                type="button"
                data-testid="nav-ledger"
                aria-current={view === 'ledger' ? 'page' : undefined}
                onClick={() => {
                  setView('ledger');
                  void loadLedger(activeProject);
                }}
                className={`inline-flex min-h-8 items-center rounded-full px-3.5 text-[12.5px] font-medium transition ${
                  view === 'ledger' ? 'bg-white text-obsidian font-semibold' : 'text-muted hover:text-white'
                }`}
              >
                Ledger
              </button>
              <button
                type="button"
                data-testid="nav-mission-control"
                aria-current={view === 'mission-control' ? 'page' : undefined}
                onClick={() => setView('mission-control')}
                className={`inline-flex min-h-8 items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-medium transition ${
                  view === 'mission-control' ? 'bg-white text-obsidian font-semibold' : 'text-muted hover:text-white'
                }`}
              >
                Mission Control
                {pendingApprovalsCount > 0 && (
                  <span className="rounded-full bg-amber-300 px-1.5 font-mono text-[10px] font-bold text-obsidian">
                    {pendingApprovalsCount}
                  </span>
                )}
              </button>
            </nav>
            {platform.listProjects && (
              <ProjectSwitcher
                activeProject={activeProject}
                projects={projects}
                strictOffline={strictOffline}
                onSelect={(next) => setActiveProject(next)}
                onCreate={platform.initProject ? handleCreateProject : undefined}
              />
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <CommandPaletteTrigger
              open={commandPaletteOpen}
              onOpen={() => {
                platform.haptic('selection');
                setCommandPaletteOpen(true);
              }}
            />
            <button
              type="button"
              data-testid="open-lab-partner"
              aria-keyshortcuts="Meta+J Control+J"
              onClick={() => {
                platform.haptic('selection');
                setLabPartnerOpen(true);
              }}
              className="press-scale relative inline-flex h-10 items-center gap-1.5 rounded-full border border-sky-300/25 bg-sky-300/[0.08] px-3 text-[12.5px] font-medium text-sky-100 hover:border-sky-300/45 hover:bg-sky-300/[0.14]"
            >
              <Sparkles className="h-3.5 w-3.5 text-sky-300" aria-hidden="true" />
              <span className="hidden sm:inline">Lab Partner</span>
              <kbd className="hidden rounded border border-white/[0.14] bg-black/40 px-1 py-0.5 font-mono text-[10px] leading-none text-sky-200/80 md:inline">
                ⌘J
              </kbd>
              {pendingApprovalsCount > 0 && (
                <span
                  data-testid="lab-partner-approval-badge"
                  className="absolute -top-0.5 -right-0.5 min-w-[18px] rounded-full bg-amber-300 px-1 text-center font-mono text-[10px] leading-[18px] font-semibold text-obsidian"
                >
                  {pendingApprovalsCount}
                </span>
              )}
            </button>
            <button
              type="button"
              data-testid="open-connect-ai"
              onClick={() => setConnectAiOpen(true)}
              className="press-scale inline-flex h-10 items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.03] px-3 text-[12.5px] font-medium text-subtle hover:border-white/[0.2] hover:text-white"
            >
              <Plug className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Connect AI</span>
            </button>
            {handoffs.length > 0 && (
              <a
                href="#handoff-inbox"
                aria-label={`${handoffs.length} pending handoffs`}
                className="press-scale relative hidden h-10 w-10 items-center justify-center rounded-full border border-white/[0.1] bg-white/[0.03] text-subtle hover:text-white sm:inline-flex"
              >
                <Inbox className="h-4 w-4" aria-hidden="true" />
                <span className="absolute -top-0.5 -right-0.5 min-w-[18px] rounded-full bg-white px-1 text-center font-mono text-[10px] leading-[18px] font-semibold text-obsidian">
                  {handoffs.length}
                </span>
              </a>
            )}
            <HeaderInstallButton install={pwaInstall} onPress={() => platform.haptic('selection')} />
            <StrictOfflineToggle enabled={strictOffline} busy={offlineBusy} onToggle={() => void toggleStrictOffline()} />
            <ImportMenu busy={importBusy} onPickFiles={() => void pickFiles()} onPickFolder={() => void pickFolder()} />
          </div>
        </div>
      </header>

      <main className="hub-safe-x hub-safe-bottom relative mx-auto max-w-6xl pt-8 sm:pt-12">
        {view === 'contact-sheet' && activeRun ? (
          <ContactSheetQc
            run={activeRun}
            onRunChange={upsertRun}
            onRecordReview={handleRecordReview}
            onOpenRecipe={handleOpenRecipe}
            onClose={() => setView('home')}
            initialFix={pendingAiFix}
          />
        ) : view === 'store' ? (
          <StoreCatalog
            strictOffline={strictOffline}
            onOpenAutoUi={(app) => {
              setAutoUiPackId(app.id);
              setAutoUiCapabilityId(undefined);
              setView('autoui');
            }}
            onOpenInContactSheet={handleOpenAutoUiResultInContactSheet}
            onLaunchBundle={launchFromStore}
          />
        ) : view === 'autoui' ? (
          <AutoUiRenderer
            key={`${autoUiPackId ?? 'default'}:${autoUiCapabilityId ?? 'default'}`}
            packId={autoUiPackId}
            initialCapabilityId={autoUiCapabilityId}
            onExecute={handleDesktopAutoUiExecute}
            onOpenInContactSheet={handleOpenAutoUiResultInContactSheet}
            onClose={() => setView('home')}
          />
        ) : view === 'ledger' ? (
          <LedgerView
            project={activeProject}
            privacyTier={strictOffline ? 'strict_offline' : 'summary_only'}
            ledger={ledgerData}
            loading={ledgerLoading}
            runs={runs}
            onRefresh={() => void loadLedger(activeProject)}
            onClose={() => setView('home')}
          />
        ) : view === 'mission-control' ? (
          <MissionControlView
            client={agentClient}
            activeProject={activeProject}
            privacyTier={strictOffline ? 'strict_offline' : 'summary_only'}
            initialThreadId={missionControlThreadId}
            runs={runs}
            suggestedAttachments={vaultFiles.slice(0, 6).map((f) => f.path)}
            onOpenStudio={(slug, opts) => {
              launch(slug, opts);
            }}
            onPendingApprovalCountChange={setPendingApprovalsCount}
            onOutputsPulled={(receipt) => {
              void loadRunsFromDisk(activeProject);
              void loadLedger(activeProject);
              showNotice({
                tone: 'info',
                title: `Pulled ${receipt.fileCount} blinded HPC output${receipt.fileCount === 1 ? '' : 's'}`,
                body: `Saved to ${receipt.localDir} (blinded, uncalibrated) and recorded in Ledger/attempts.jsonl.`,
              });
            }}
            onClose={() => setView('home')}
          />
        ) : (
          <>
            <section aria-labelledby="hub-title" className="max-w-2xl">
              <h1 id="hub-title" className="text-[30px] leading-[1.06] font-bold tracking-[-0.04em] text-white sm:text-[42px]">
                Every studio. One offline lab.
              </h1>
              <p className="mt-2.5 text-[14.5px] leading-relaxed text-muted sm:text-[15.5px]">
                Local-first scientific instruments. Nothing leaves your device.
              </p>
              <PwaInstallBanner install={pwaInstall} onPress={() => platform.haptic('selection')} />
            </section>

            <div className="mt-7">
              <DropZoneHome
                recentRuns={runs}
                onStartRuns={handleStartRuns}
                onOpenContactSheet={handleOpenContactSheet}
                onOpenRecipe={handleOpenRecipe}
                onOpenPack={handleOpenPack}
                onOpenStore={() => setView('store')}
              />
            </div>

            <div className="mt-9 flex items-center justify-between gap-3">
              <DisciplineTabs
                value={filter}
                counts={counts}
                onChange={(next) => {
                  platform.haptic('selection');
                  setFilter(next);
                }}
              />
            </div>

            <section id="studio-grid" role="tabpanel" aria-labelledby={`tab-${filter}`} className="studio-grid mt-4">
              {visibleStudios.map((studio, i) => (
                <StudioCard key={studio.slug} studio={studio} index={i} onLaunch={(s) => launch(s.slug)} />
              ))}
              {visibleStudios.length === 0 && (
                <p className="col-span-full rounded-2xl border border-dashed border-white/[0.08] px-4 py-10 text-center text-sm text-muted">
                  No studios in this discipline yet.
                </p>
              )}
            </section>

            <div className="hub-panels mt-10">
              <HandoffInbox
                handoffs={handoffs}
                state={handoffState}
                studios={studios}
                onOpen={openHandoff}
                onRefresh={() => void loadHandoffs()}
              />
              <VaultBrowser
                groups={vaultGroups}
                state={vaultState}
                studios={studios}
                onOpenFile={openVaultFile}
                onRefresh={() => void loadVault()}
              />
            </div>
          </>
        )}

        <footer className="mt-14 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-6 font-mono text-[11px] text-muted">
          <span>openscienceinfra.com · MIT</span>
          <div className="flex items-center gap-4">
            {pwaInstall.canShowInstall && (
              <button
                type="button"
                onClick={() => {
                  platform.haptic('selection');
                  pwaInstall.openSheet();
                }}
                className="text-subtle underline-offset-4 hover:text-white hover:underline"
              >
                Install App
              </button>
            )}
            <span>
              {platform.mode === 'native'
                ? typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
                  ? 'Desktop · Offline'
                  : 'Web · Offline'
                : 'Offline'}
            </span>
          </div>
        </footer>
      </main>

      <InstallAppSheet install={pwaInstall} />

      <CommandPalette
        open={commandPaletteOpen}
        onOpenChange={setCommandPaletteOpen}
        studios={studios}
        autoUiPacks={AUTO_UI_PACKS}
        runs={runs}
        vaultGroups={vaultGroups}
        handoffs={handoffs}
        currentView={view}
        strictOffline={strictOffline}
        onLaunchStudio={(slug) => {
          setConnectAiOpen(false);
          setRecipeRunId(null);
          setImportItems(null);
          launch(slug);
        }}
        onOpenAutoUiTool={(packId, capabilityId) => {
          platform.haptic('selection');
          setConnectAiOpen(false);
          setRecipeRunId(null);
          setImportItems(null);
          setAutoUiPackId(packId);
          setAutoUiCapabilityId(capabilityId);
          setView('autoui');
        }}
        onOpenRun={(run) => {
          platform.haptic('selection');
          setConnectAiOpen(false);
          setRecipeRunId(null);
          setImportItems(null);
          handleOpenContactSheet(run);
        }}
        onOpenVaultFile={(viewItem) => {
          setConnectAiOpen(false);
          setRecipeRunId(null);
          setImportItems(null);
          openVaultFile(viewItem);
        }}
        onOpenHandoff={(handoff) => {
          setConnectAiOpen(false);
          setRecipeRunId(null);
          setImportItems(null);
          openHandoff(handoff);
        }}
        onSwitchView={(nextView) => {
          platform.haptic('selection');
          setConnectAiOpen(false);
          setRecipeRunId(null);
          setImportItems(null);
          setView(nextView);
        }}
        onOpenConnectAi={() => {
          platform.haptic('selection');
          setRecipeRunId(null);
          setImportItems(null);
          setConnectAiOpen(true);
        }}
      />

      {connectAiOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Connect Your AI"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
        >
          <div className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-2xl">
            <ConnectAiWizard
              run={activeRun ?? runs[0] ?? null}
              privacyTier={strictOffline ? 'strict_offline' : 'summary_only'}
              clientStatuses={clientStatuses}
              onConnect={
                platform.connectClient
                  ? async (target) => {
                      const rep = await platform.connectClient!(target);
                      void loadClientStatuses();
                      return rep;
                    }
                  : undefined
              }
              onReviewSuggestion={(suggestion) => {
                if (suggestion.kind === 'change_settings') {
                  const target = activeRun ?? runs[0];
                  if (target) {
                    setActiveRunId(target.runId);
                    setPendingAiFix({ sampleId: suggestion.sampleId, params: suggestion.params });
                    setConnectAiOpen(false);
                    setView('contact-sheet');
                    return;
                  }
                }
                showNotice({
                  tone: 'info',
                  title: 'AI suggestion staged for review',
                  body: suggestion.reason,
                });
                setConnectAiOpen(false);
              }}
              onClose={() => setConnectAiOpen(false)}
            />
          </div>
        </div>
      )}

      {recipeRun && (
        <RecipeShareDrawer
          run={recipeRun}
          onClose={() => setRecipeRunId(null)}
          onCompileRecipe={
            platform.compileRecipe
              ? (recipeYaml, target) =>
                  platform.compileRecipe!({
                    project: activeProject,
                    recipeYaml,
                    target,
                  })
              : undefined
          }
          onSavePackage={
            platform.vaultWriteBytes
              ? async (pkg, zip) => {
                  const bin = Array.from(zip, (b) => String.fromCharCode(b)).join('');
                  await platform.vaultWriteBytes!('handoff', `Packages/${pkg.fileName}`, btoa(bin));
                }
              : undefined
          }
          onOpenPulledRun={(pulled) => {
            upsertRun(pulled);
            setRecipeRunId(null);
            setActiveRunId(pulled.runId);
            setPendingAiFix(null);
            setView('contact-sheet');
          }}
        />
      )}

      <LabPartnerDrawer
        open={labPartnerOpen}
        client={agentClient}
        activeProject={activeProject}
        privacyTier={strictOffline ? 'strict_offline' : 'summary_only'}
        suggestedAttachments={vaultFiles.slice(0, 4).map((f) => f.path)}
        onOpenStudio={(slug, opts) => {
          launch(slug, opts);
        }}
        onExpandToMissionControl={(tid) => {
          setMissionControlThreadId(tid);
          setLabPartnerOpen(false);
          setView('mission-control');
        }}
        onPendingApprovalCountChange={setPendingApprovalsCount}
        onClose={() => setLabPartnerOpen(false)}
      />

      {pendingAct && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Approve OSI Action"
          data-testid="broker-act-approval-modal"
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
        >
          <div className="glass w-full max-w-lg rounded-2xl bg-[#0b0d12]/95 p-6">
            <h2 className="text-[17px] font-semibold text-white">Approve Single-Use OSI Action</h2>
            <p className="mt-1 text-[13px] text-muted">
              This tool has a <span className="font-mono text-amber-200">{pendingAct.effect}</span> effect and requires explicit single-use confirmation bound to its arguments digest.
            </p>
            <dl className="mt-4 space-y-2 rounded-xl border border-white/[0.08] bg-black/40 p-3.5 font-mono text-[12px]">
              <div className="flex justify-between gap-2">
                <dt className="text-muted">Tool</dt>
                <dd className="text-white">{pendingAct.app}.{pendingAct.tool}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted">Plan ID</dt>
                <dd className="truncate text-subtle">{pendingAct.planId}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-muted">Args SHA-256</dt>
                <dd className="truncate text-subtle">{pendingAct.argsSha256.slice(0, 16)}…</dd>
              </div>
            </dl>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                data-testid="broker-act-deny"
                onClick={() => {
                  const r = pendingAct.resolve;
                  setPendingAct(null);
                  r(false);
                }}
                className="inline-flex min-h-10 items-center rounded-xl border border-white/[0.12] px-4 text-[13px] font-medium text-subtle hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="broker-act-approve"
                onClick={() => {
                  const r = pendingAct.resolve;
                  setPendingAct(null);
                  r(true);
                }}
                className="inline-flex min-h-10 items-center rounded-xl bg-white px-4 text-[13px] font-semibold text-obsidian"
              >
                Approve Once
              </button>
            </div>
          </div>
        </div>
      )}

      {importItems && (
        <ImportSheet
          items={importItems}
          studios={studios}
          onClose={() => setImportItems(null)}
          onOpen={(item, studio) => {
            setImportItems(null);
            launch(studio.slug, { filePath: item.file.path });
          }}
          onOpenBatch={(items, studio) => {
            void openBatch(items, studio);
          }}
        />
      )}

      {launchingStudio && (
        <div
          aria-live="assertive"
          className="animate-launch-bloom fixed inset-0 z-[80] flex flex-col items-center justify-center bg-[#050608]/95 backdrop-blur-2xl"
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute h-72 w-72 rounded-full opacity-45 blur-3xl"
            style={{ background: launchingStudio.accentHex }}
          />
          <div className="relative flex flex-col items-center gap-3">
            <span
              className="h-3 w-3 rounded-full shadow-[0_0_24px_currentColor]"
              style={{ backgroundColor: launchingStudio.accentHex, color: launchingStudio.accentHex }}
            />
            <p className="text-[19px] font-semibold tracking-[-0.025em] text-white">
              Opening {launchingStudio.name}…
            </p>
            <p className="font-mono text-[11px] text-muted">{launchingStudio.tagline}</p>
          </div>
        </div>
      )}

      <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-0 z-[60] flex justify-center px-4 pb-[max(env(safe-area-inset-bottom,0px),16px)]">
        {notice && (
          <div
            key={notice.id}
            role={notice.tone === 'error' ? 'alert' : 'status'}
            className={`glass animate-rise pointer-events-auto flex w-full max-w-md items-start gap-3 rounded-2xl bg-[#0b0d12]/95 px-4 py-3 shadow-[0_20px_50px_rgba(0,0,0,0.55)] ${
              notice.tone === 'error' ? 'border-rose-400/30' : ''
            }`}
          >
            <div className="min-w-0 flex-1">
              <p className="text-[13.5px] font-semibold text-white">{notice.title}</p>
              {notice.body && <p className="mt-0.5 text-[12.5px] leading-snug text-subtle">{notice.body}</p>}
            </div>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => setNotice(null)}
              className="-mr-2 -mt-1 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-muted hover:text-white"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
