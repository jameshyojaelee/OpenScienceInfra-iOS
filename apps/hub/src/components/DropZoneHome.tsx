import { useCallback, useEffect, useId, useRef, useState, type DragEvent } from 'react';
import { ArrowRight, FileText, FlaskConical, FolderOpen, LayoutGrid, Lock, ScrollText, Upload } from 'lucide-react';
import {
  HEADER_BYTES,
  PICTURE_OPTIONS,
  answerPictureQuestion,
  createRunsFromDrop,
  inspectDroppedFiles,
  loadFolderPrefs,
  qcProgress,
  saveFolderPref,
  studioName,
  type DropInspection,
  type DroppedFile,
  type HubRun,
  type PictureKind,
  type StudyState,
} from '../lib/runs';
import { STARTER_PACKS, type StarterPack } from '../lib/starterPacks';
import { hexToRgba } from '../lib/studios';

export interface DropZoneHomeProps {
  /** Pass `SAMPLE_RECENT_RUNS` in preview or demo mode only. */
  recentRuns: readonly HubRun[];
  /** One run per studio, largest first. Open `runs[0]` in the contact sheet. */
  onStartRuns: (runs: HubRun[]) => void;
  onOpenContactSheet: (run: HubRun) => void;
  onOpenRecipe: (run: HubRun) => void;
  onOpenPack: (pack: StarterPack) => void;
  onOpenStore: () => void;
  /** Native picker. It returns real paths, so folder choices can be remembered. Falls back to a file input. */
  pickFiles?: () => Promise<readonly DroppedFile[]>;
  /** Files from a native drop event, which the web view never sees as an HTML5 drop. */
  incomingFiles?: readonly DroppedFile[] | null;
}

function localStore(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readHeader(file: File): Promise<Uint8Array | undefined> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    // The name still tells us the type.
    reader.onerror = () => resolve(undefined);
    reader.readAsArrayBuffer(file.slice(0, HEADER_BYTES));
  });
}

async function describeFile(file: File, path?: string): Promise<DroppedFile> {
  const known = path || file.webkitRelativePath || (file as File & { path?: string }).path;
  return { name: file.name, sizeBytes: file.size, header: await readHeader(file), ...(known ? { path: known } : {}) };
}

/** Walks dropped folders. Entries must be taken from the event before the first `await`. */
async function filesFromDrop(transfer: DataTransfer): Promise<DroppedFile[]> {
  const loose = [...transfer.files];
  const entries = [...(transfer.items ?? [])]
    .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter((e): e is FileSystemEntry => e !== null);
  if (!entries.some((e) => e.isDirectory)) return Promise.all(loose.map((f) => describeFile(f)));
  const walk = async (entry: FileSystemEntry): Promise<DroppedFile[]> => {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      return [await describeFile(file, entry.fullPath.replace(/^\//, ''))];
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const found: DroppedFile[] = [];
    // readEntries returns at most about 100 entries per call.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (batch.length === 0) return found;
      for (const child of batch) if (!child.name.startsWith('.')) found.push(...(await walk(child)));
    }
  };
  return (await Promise.all(entries.map(walk))).flat();
}

const STATE_STYLE: Record<StudyState, string> = {
  EXPLORATORY: 'border-sky-300/40 bg-sky-300/10 text-sky-200',
  LOCKED: 'border-amber-300/40 bg-amber-300/10 text-amber-200',
  UNBLINDED: 'border-emerald-300/40 bg-emerald-300/10 text-emerald-200',
};

export function StudyStateBadge({ state }: { state: StudyState }) {
  return (
    <span data-testid="study-state" className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10.5px] font-semibold tracking-wide ${STATE_STYLE[state]}`}>
      {state}
    </span>
  );
}

function RecentRun({ run, onOpenContactSheet, onOpenRecipe }: { run: HubRun } & Pick<DropZoneHomeProps, 'onOpenContactSheet' | 'onOpenRecipe'>) {
  const { decided, total, percent } = qcProgress(run);
  return (
    <li data-testid="recent-run" className="glass flex w-72 shrink-0 snap-start flex-col gap-2.5 rounded-2xl p-4">
      <div className="flex items-center justify-between gap-2">
        <StudyStateBadge state={run.studyState} />
        {run.source === 'sample' && <span className="text-[11px] text-muted">Example data</span>}
      </div>
      <div className="min-w-0">
        <h3 className="truncate text-[14.5px] font-semibold text-white">{run.title}</h3>
        <p className="text-[12.5px] text-muted">
          {studioName(run.studioSlug)}, {total} sample{total === 1 ? '' : 's'}
        </p>
      </div>
      <div>
        <div role="progressbar" aria-label={`QC progress for ${run.title}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1.5 overflow-hidden rounded-full bg-white/[0.08]">
          <div className="h-full rounded-full bg-[#009E73]" style={{ width: `${percent}%` }} />
        </div>
        <p className="mt-1 text-[12px] text-muted">{run.qcComplete ? 'QC complete' : `QC: ${decided} of ${total} decided`}</p>
      </div>
      <div className="mt-auto flex gap-2">
        <button type="button" data-testid="resume-contact-sheet" onClick={() => onOpenContactSheet(run)} className="press-scale inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl bg-white/[0.08] px-3 text-[13px] font-semibold text-white hover:bg-white/[0.13]">
          Contact sheet
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </button>
        <button type="button" data-testid="resume-recipe" aria-label={`How ${run.title} was made`} onClick={() => onOpenRecipe(run)} className="press-scale inline-flex h-11 w-11 items-center justify-center rounded-xl border border-white/[0.1] text-subtle hover:border-white/25 hover:text-white">
          <ScrollText className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </li>
  );
}

function PackCard({ pack, onOpen }: { pack: StarterPack; onOpen: (pack: StarterPack) => void }) {
  return (
    <button
      type="button"
      data-testid={`starter-pack-${pack.id}`}
      onClick={() => onOpen(pack)}
      className="studio-card glass flex h-full w-full flex-col gap-3 rounded-2xl p-4 text-left"
      style={{ boxShadow: `inset 3px 0 0 ${pack.accentHex}` }}
    >
      <span className="flex items-center justify-between gap-2">
        <span className="text-[15px] font-semibold text-white">{pack.name}</span>
        {pack.privacyTier === 'strict_offline' && (
          <span className="inline-flex items-center gap-1 text-[11.5px] text-amber-200">
            <Lock className="h-3.5 w-3.5" aria-hidden="true" />
            Strictly offline
          </span>
        )}
      </span>
      <span className="flex flex-col gap-1 text-[13px] text-subtle">
        {pack.tasks.map((task) => <span key={task}>{task}</span>)}
      </span>
      <span className="mt-auto flex flex-wrap gap-1.5">
        {pack.apps.map((app, i) => (
          <span key={app.slug} className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px] text-ink" style={{ background: hexToRgba(pack.seriesHex[i]!, 0.2) }}>
            <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ background: pack.seriesHex[i] }} />
            {app.name}
            {app.external && <span className="text-muted">(separate app)</span>}
          </span>
        ))}
      </span>
    </button>
  );
}

/** Home screen: drop files, resume a run, or start from a kind of lab. */
export function DropZoneHome({
  recentRuns,
  onStartRuns,
  onOpenContactSheet,
  onOpenRecipe,
  onOpenPack,
  onOpenStore,
  pickFiles,
  incomingFiles,
}: DropZoneHomeProps) {
  const [inspection, setInspection] = useState<DropInspection | null>(null);
  const [dragging, setDragging] = useState(false);
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const ids = useId();

  const inspect = useCallback(async (pending: Promise<readonly DroppedFile[]>) => {
    const turn = (latest.current += 1);
    setError(null);
    try {
      const files = await pending;
      // A newer drop replaces this one.
      if (turn !== latest.current || files.length === 0) return;
      setInspection(inspectDroppedFiles(files, loadFolderPrefs(files, localStore())));
      setRemember(true);
    } catch {
      if (turn === latest.current) setError('These files could not be read. Try choosing them instead.');
    }
  }, []);

  useEffect(() => {
    if (incomingFiles && incomingFiles.length > 0) void inspect(Promise.resolve(incomingFiles));
  }, [incomingFiles, inspect]);

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void inspect(filesFromDrop(e.dataTransfer));
  };

  const answer = (choice: PictureKind) => {
    if (!inspection?.question) return;
    if (remember && inspection.question.folderKey !== null) saveFolderPref(inspection.question.folderKey, choice, localStore());
    setInspection(answerPictureQuestion(inspection, choice));
    setRemember(true);
  };

  const start = () => {
    if (!inspection) return;
    try {
      onStartRuns(createRunsFromDrop(inspection));
      setInspection(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The run could not be started.');
    }
  };

  const question = inspection?.question ?? null;
  const usable = inspection?.files.filter((f) => f.studioSlug !== null || f.needsPictureChoice).length ?? 0;
  const skipped = (inspection?.files.length ?? 0) - usable;
  const studios = [...new Set(inspection?.files.flatMap((f) => (f.studioSlug ? [f.studioSlug] : [])))];

  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby={`${ids}-drop`}>
        <div
          data-testid="drop-zone-home"
          data-dragging={dragging}
          onDragEnter={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragOver={(e) => e.preventDefault()}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
          }}
          onDrop={onDrop}
          className={`glass rounded-[26px] border-2 border-dashed p-6 text-center transition-colors sm:p-10 ${dragging ? 'border-sky-300/70 bg-sky-300/[0.07]' : 'border-white/[0.14]'}`}
        >
          <Upload className="mx-auto h-8 w-8 text-sky-300" aria-hidden="true" />
          <h2 id={`${ids}-drop`} className="mt-3 text-[20px] font-semibold text-white">Drop your files here</h2>
          <p className="mx-auto mt-1 max-w-xl text-[13.5px] text-muted">
            Flow cytometry, microscopy, gels, plasmids, tables, or structures. Mixed folders are fine. Files stay on this computer.
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <button
              type="button"
              data-testid="choose-files"
              onClick={() => (pickFiles ? void inspect(pickFiles()) : inputRef.current?.click())}
              className="press-scale inline-flex min-h-11 items-center gap-2 rounded-xl bg-white px-4 text-[13.5px] font-semibold text-obsidian"
            >
              <FileText className="h-4 w-4" aria-hidden="true" />
              Choose files
            </button>
            {!pickFiles && (
              <button
                type="button"
                onClick={() => folderRef.current?.click()}
                className="press-scale inline-flex min-h-11 items-center gap-2 rounded-xl border border-white/[0.14] bg-white/[0.04] px-4 text-[13.5px] font-semibold text-ink"
              >
                <FolderOpen className="h-4 w-4" aria-hidden="true" />
                Choose folder
              </button>
            )}
          </div>
          {[inputRef, folderRef].map((ref, i) => (
            <input
              key={i}
              ref={ref}
              type="file"
              multiple
              tabIndex={-1}
              aria-label={i === 0 ? 'Choose files' : 'Choose folder'}
              data-testid={i === 0 ? 'file-input' : 'folder-input'}
              className="sr-only"
              {...(i === 1 ? { webkitdirectory: '' } : {})}
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                // Lets the same file be chosen twice in a row.
                e.target.value = '';
                void inspect(Promise.all(files.map((f) => describeFile(f))));
              }}
            />
          ))}
        </div>

        {error && <p role="alert" className="mt-3 text-[13px] text-rose-300">{error}</p>}

        {inspection && (
          <div data-testid="drop-breakdown" className="glass animate-rise mt-3 flex flex-col gap-4 rounded-2xl p-5">
            <ul aria-label="Files found" className="flex flex-wrap gap-2">
              {inspection.groups.map((g) => (
                <li key={g.kind} data-testid={`drop-group-${g.kind}`} className={`rounded-full border px-3 py-1 text-[12.5px] ${g.kind === 'unknown' ? 'border-white/[0.08] text-muted' : 'border-white/[0.14] text-ink'}`}>
                  {g.label}: {g.count}
                </li>
              ))}
            </ul>

            {inspection.clinicalStrictOffline && (
              <p role="status" data-testid="clinical-offline-notice" className="flex items-start gap-2 rounded-xl border border-amber-300/35 bg-amber-300/10 p-3 text-[13px] text-amber-100">
                <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Clinical slides found. Their run is strictly offline (strict_offline): nothing from it can be sent to an AI or a server.</span>
              </p>
            )}

            {question && (
              <fieldset data-testid="picture-question" className="rounded-xl border border-sky-300/30 bg-sky-300/[0.06] p-4">
                <legend className="px-1 text-[14px] font-semibold text-white">{question.prompt}</legend>
                <p className="text-[12.5px] text-muted">{question.fileCount} picture{question.fileCount === 1 ? '' : 's'}</p>
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  {PICTURE_OPTIONS.map((o) => (
                    <button key={o.value} type="button" data-testid={`picture-${o.value}`} onClick={() => answer(o.value)} className="press-scale min-h-11 rounded-xl border border-white/[0.14] bg-white/[0.05] px-4 py-2 text-[13.5px] font-semibold text-white hover:border-sky-300/60">
                      {o.label}
                    </button>
                  ))}
                </div>
                <label className="mt-3 flex min-h-11 items-center gap-2.5 text-[13px] text-subtle">
                  <input type="checkbox" data-testid="remember-folder" checked={remember && question.folderKey !== null} disabled={question.folderKey === null} onChange={(e) => setRemember(e.target.checked)} />
                  {question.folderKey === null ? 'Drop or choose the whole folder to remember this answer' : 'Remember for this folder'}
                </label>
              </fieldset>
            )}

            {skipped > 0 && <p className="text-[12.5px] text-muted">{skipped} file{skipped === 1 ? '' : 's'} not recognised and left out.</p>}
            {studios.length > 1 && !question && (
              <p className="text-[12.5px] text-muted">This makes {studios.length} runs, one each for {studios.map(studioName).join(', ')}.</p>
            )}

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                data-testid="start-run"
                disabled={question !== null || usable === 0}
                onClick={start}
                className="press-scale inline-flex min-h-11 items-center gap-2 rounded-xl bg-white px-4 text-[13.5px] font-semibold text-obsidian disabled:opacity-45"
              >
                Start Run & Open Contact Sheet
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </button>
              <button type="button" onClick={() => setInspection(null)} className="press-scale min-h-11 rounded-xl px-3.5 text-[13px] text-muted hover:text-white">
                Clear
              </button>
            </div>
          </div>
        )}
      </section>

      {recentRuns.length > 0 && (
        <section aria-labelledby={`${ids}-continue`}>
          <h2 id={`${ids}-continue`} className="text-[16px] font-semibold text-white">Continue</h2>
          <ul className="no-scrollbar mt-3 flex snap-x gap-3 overflow-x-auto pb-1">
            {recentRuns.map((run) => (
              <RecentRun key={run.runId} run={run} onOpenContactSheet={onOpenContactSheet} onOpenRecipe={onOpenRecipe} />
            ))}
          </ul>
        </section>
      )}

      <section aria-labelledby={`${ids}-lab`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id={`${ids}-lab`} className="flex items-center gap-2 text-[16px] font-semibold text-white">
            <FlaskConical className="h-4 w-4 text-sky-300" aria-hidden="true" />
            Your Lab
          </h2>
          <button type="button" data-testid="browse-all-packs" onClick={onOpenStore} className="press-scale inline-flex min-h-11 items-center gap-2 rounded-xl border border-white/[0.12] px-3.5 text-[13px] font-medium text-ink hover:border-white/25">
            <LayoutGrid className="h-4 w-4" aria-hidden="true" />
            Browse all studios & packs
          </button>
        </div>
        <ul className="studio-grid mt-3">
          {STARTER_PACKS.map((pack) => (
            <li key={pack.id}><PackCard pack={pack} onOpen={onOpenPack} /></li>
          ))}
        </ul>
      </section>
    </div>
  );
}
