import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { HandoffPayload, PickedFile } from '@osi/mobile-kit';
import { Inbox, Sparkles, X } from 'lucide-react';
import { DisciplineTabs } from './components/DisciplineTabs';
import { HandoffInbox, type LoadState } from './components/HandoffInbox';
import { ImportMenu, StrictOfflineToggle, Wordmark } from './components/HubHeader';
import { ImportSheet, type ImportItem } from './components/ImportSheet';
import {
  HeaderInstallButton,
  InstallAppSheet,
  PwaInstallBanner,
  usePwaInstall,
} from './components/PwaInstallBanner';
import { StudioCard } from './components/StudioCard';
import { VaultBrowser } from './components/VaultBrowser';
import { createHubPlatform, type HubPlatform, type OpenFileEvent } from './lib/platform';
import {
  batchManifestRelativeName,
  buildBatchRefsManifest,
  createBatchRunId,
  defaultNavigate,
  openStudio,
  routeFileToStudio,
  type LaunchOptions,
  type Navigate,
} from './lib/routing';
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

const DISCIPLINE_AURA: Record<DisciplineFilter, string> = {
  all: 'radial-gradient(closest-side, rgba(96,165,250,0.20), rgba(167,139,250,0.10) 55%, transparent)',
  biology: 'radial-gradient(closest-side, rgba(167,139,250,0.24), rgba(56,189,248,0.10) 55%, transparent)',
  chemistry: 'radial-gradient(closest-side, rgba(251,113,133,0.24), rgba(56,189,248,0.09) 55%, transparent)',
  analysis: 'radial-gradient(closest-side, rgba(96,165,250,0.24), rgba(222,116,84,0.11) 55%, transparent)',
};

export interface AppProps {
  studios?: readonly StudioEntry[];
  platform?: HubPlatform;
  navigate?: Navigate;
}

export default function App({ studios = STUDIOS, platform: platformProp, navigate = defaultNavigate }: AppProps) {
  const platform = useMemo(() => platformProp ?? createHubPlatform(), [platformProp]);
  const pwaInstall = usePwaInstall();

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

  const visibleStudios = useMemo(() => filterStudios(studios, filter), [studios, filter]);
  const counts = useMemo(() => countByDiscipline(studios), [studios]);
  const bundledCount = useMemo(() => studios.filter((s) => s.bundled).length, [studios]);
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

  /** 1-tap launch into a studio, forwarding a file or handoff with zero-flash curtain on real runtime. */
  const launch = useCallback(
    (slug: string, options: LaunchOptions = {}) => {
      const useAnimatedCurtain = navigate === defaultNavigate;
      const target = findStudio(studios, slug);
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
    [navigate, platform, showNotice, studios],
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

  // Initial load: strict-offline flag, inbox, vault.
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
    return () => {
      cancelled = true;
    };
  }, [platform, loadHandoffs, loadVault]);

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
    return () => {
      offHandoff();
      offOpen();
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
          const json = JSON.stringify(manifest, null, 2);
          const bytes = new TextEncoder().encode(json);
          let bin = '';
          for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
          await platform.vaultWriteBytes('handoff', batchManifestRelativeName(runId), btoa(bin));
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
    (view: VaultFileView) => {
      if (view.studio) launch(view.studio.slug, { filePath: view.file.path });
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

      <header className="hub-safe-top hub-safe-x sticky top-0 z-30 border-b border-white/[0.06] bg-obsidian/80 pb-3 backdrop-blur-xl">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3">
          <Wordmark />
          <div className="flex shrink-0 items-center gap-2">
            {handoffs.length > 0 && (
              <a
                href="#handoff-inbox"
                aria-label={`${handoffs.length} pending handoffs`}
                className="press-scale relative hidden h-11 w-11 items-center justify-center rounded-full border border-white/[0.12] bg-white/[0.04] text-subtle sm:inline-flex"
              >
                <Inbox className="h-4 w-4" aria-hidden="true" />
                <span className="absolute -top-0.5 -right-0.5 min-w-[18px] rounded-full bg-sky-400 px-1 text-center font-mono text-[10px] leading-[18px] font-semibold text-obsidian">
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

      <main className="hub-safe-x hub-safe-bottom relative mx-auto max-w-6xl pt-6 sm:pt-9">
        <section aria-labelledby="hub-title">
          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted">
            <span className="rounded-full border border-white/[0.09] bg-white/[0.03] px-2.5 py-1">
              {studios.length} studios
            </span>
            <span className="rounded-full border border-white/[0.09] bg-white/[0.03] px-2.5 py-1">
              {bundledCount} bundled
            </span>
            <span className="rounded-full border border-white/[0.09] bg-white/[0.03] px-2.5 py-1">
              {extensions.length} file types
            </span>
            {handoffs.length > 0 && (
              <a
                href="#handoff-inbox"
                className="inline-flex items-center gap-1 rounded-full border border-sky-400/25 bg-sky-400/[0.07] px-2.5 py-1 text-sky-200 sm:hidden"
              >
                <Inbox className="h-3 w-3" aria-hidden="true" />
                {handoffs.length} handoff{handoffs.length === 1 ? '' : 's'}
              </a>
            )}
            {platform.mode === 'preview' && (
              <span className="inline-flex items-center gap-1 rounded-full border border-sky-400/25 bg-sky-400/[0.07] px-2.5 py-1 text-sky-200">
                <Sparkles className="h-3 w-3" aria-hidden="true" />
                Browser preview · sample vault
              </span>
            )}
          </div>
          <h1 id="hub-title" className="mt-4 text-[28px] leading-[1.08] font-bold tracking-[-0.035em] text-white sm:text-[40px]">
            Every studio. One offline lab.
          </h1>
          <p className="mt-2 max-w-xl text-[14.5px] leading-relaxed text-subtle sm:text-[15.5px]">
            Open a studio, or import a file and the Hub routes it to the right tool. Everything stays on this device.
          </p>
          <PwaInstallBanner install={pwaInstall} onPress={() => platform.haptic('selection')} />
        </section>

        <div className="mt-6 flex items-center justify-between gap-3">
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
            <p className="col-span-full rounded-2xl border border-dashed border-white/[0.1] px-4 py-10 text-center text-sm text-muted">
              No studios in this discipline yet.
            </p>
          )}
        </section>

        <div className="hub-panels mt-8">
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

        <footer className="mt-10 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-5 font-mono text-[10.5px] text-muted">
          <span>openscienceinfra.com · MIT</span>
          <div className="flex items-center gap-3">
            {pwaInstall.canShowInstall && (
              <button
                type="button"
                onClick={() => {
                  platform.haptic('selection');
                  pwaInstall.openSheet();
                }}
                className="text-sky-300 underline-offset-4 hover:text-sky-200 hover:underline"
              >
                Save to Home Screen
              </button>
            )}
            <span>
              {platform.mode === 'native'
                ? typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
                  ? 'Native iOS host'
                  : 'Offline Web App · app.openscienceinfra.com'
                : 'Browser preview'}
            </span>
          </div>
        </footer>
      </main>

      <InstallAppSheet install={pwaInstall} />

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
