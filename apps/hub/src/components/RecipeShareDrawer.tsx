import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { Check, Copy, Download, FileText, ShieldAlert, Terminal, TriangleAlert, Upload, X } from 'lucide-react';
import type { CompiledRecipeResponse } from '../lib/platform';
import {
  buildSharePackage,
  generateCliCommand,
  generateMethodsParagraph,
  generateOsiYaml,
  parseOsiPullManifest,
  recipeWarnings,
  zipTextFiles,
  type ShareAudience,
  type SharePackage,
} from '../lib/recipeShare';
import { verifyLedgerChain, type HubRun } from '../lib/runs';

/** Escape to close, focus kept inside while open and returned afterwards. */
export function useDialog(ref: RefObject<HTMLElement | null>, onClose: () => void): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const dialog = ref.current;
    const before = document.activeElement;
    const focusable = () =>
      [...(dialog?.querySelectorAll<HTMLElement>('button, input, textarea, select, a[href], [tabindex="0"]') ?? [])].filter(
        (el) => !el.hasAttribute('disabled') && el.tabIndex >= 0,
      );
    if (dialog && !dialog.contains(before)) focusable()[0]?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current();
      if (e.key !== 'Tab') return;
      const items = focusable();
      const first = items[0];
      const last = items[items.length - 1];
      if (!dialog?.contains(document.activeElement)) {
        e.preventDefault();
        first?.focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, [ref]);
}

export function CopyButton({ text, label, testId, disabled }: { text: string; label: string; testId?: string; disabled?: boolean }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => setState('idle'), [text]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('failed');
    }
  };
  return (
    <button
      type="button"
      data-testid={testId}
      disabled={disabled}
      onClick={() => void copy()}
      className="press-scale inline-flex min-h-11 items-center gap-2 rounded-xl border border-white/[0.12] bg-white/[0.05] px-3.5 text-[13px] font-semibold text-ink hover:border-white/25 disabled:opacity-45"
    >
      {state === 'copied' ? <Check className="h-4 w-4 text-emerald-300" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
      <span aria-live="polite">{state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed. Select the text instead.' : label}</span>
    </button>
  );
}

type DrawerTab = 'methods' | 'recipe' | 'share' | 'pull';

const TABS: ReadonlyArray<{ id: DrawerTab; label: string }> = [
  { id: 'methods', label: 'Methods' },
  { id: 'recipe', label: 'Recipe & CLI' },
  { id: 'share', label: 'Share' },
  { id: 'pull', label: 'Pull Cluster Outputs' },
];

const AUDIENCES: ReadonlyArray<{ id: ShareAudience; label: string; detail: string }> = [
  { id: 'colleague_hub', label: 'Colleague w/ Hub', detail: 'Recipe, design and Methods to open in their Hub' },
  { id: 'compbio_collaborator', label: 'Comp-Bio Collaborator', detail: 'The same, plus a script to run it from a terminal' },
  { id: 'cluster_slurm', label: 'Cluster SLURM job script', detail: 'submit.sh and one .sbatch file per step' },
];

export interface RecipeShareDrawerProps {
  run: HubRun;
  initialTab?: DrawerTab;
  onClose: () => void;
  /** Opens a pulled run in the contact sheet. It is always blinded. */
  onOpenPulledRun: (run: HubRun) => void;
  /** Desktop host: writes the ZIP and copies `pkg.rawFiles` into it. Without it, the browser downloads text files only. */
  onSavePackage?: (pkg: SharePackage, zip: Uint8Array<ArrayBuffer>) => void | Promise<void>;
  /** Desktop host: compiles `osi.yaml` natively through `osi-core::recipe::compile`. */
  onCompileRecipe?: (recipeYaml: string, target: 'cli' | 'python' | 'slurm') => Promise<CompiledRecipeResponse>;
}

function attempt<T>(fn: () => T): { value: T; error: null } | { value: null; error: string } {
  try {
    return { value: fn(), error: null };
  } catch (e) {
    return { value: null, error: e instanceof Error ? e.message : 'Something went wrong.' };
  }
}

function CodeBlock({ text, testId, label }: { text: string; testId: string; label: string }) {
  return (
    <pre
      data-testid={testId}
      aria-label={label}
      tabIndex={0}
      className="max-h-72 overflow-auto rounded-xl border border-white/[0.08] bg-black/40 p-3 font-mono text-[12px] leading-relaxed whitespace-pre text-subtle"
    >
      {text}
    </pre>
  );
}

function Notice({ children, testId }: { children: string; testId?: string }) {
  return (
    <p data-testid={testId} className="flex items-start gap-2 text-[13px] text-amber-200">
      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

function LedgerStatus({ run }: { run: HubRun }) {
  const chain = useMemo(() => verifyLedgerChain(run.ledgerEvents), [run.ledgerEvents]);
  const message = {
    empty: 'The ledger is empty.',
    unchecked: 'Ledger hashes were not included, so the chain was not checked. Run: openscienceinfra vault check',
    broken: `Ledger chain is broken at entry ${chain.status === 'broken' ? chain.atSeq : ''}. Do not use this text until it is resolved.`,
    verified: `Ledger chain verified, ${run.ledgerEvents.length} entries. Last hash ${chain.status === 'verified' ? chain.headHash.slice(0, 12) : ''}`,
  }[chain.status];
  return (
    <p
      data-testid="ledger-chain-status"
      data-status={chain.status}
      role={chain.status === 'broken' ? 'alert' : undefined}
      className={`flex items-start gap-2 text-[13px] ${chain.status === 'verified' ? 'text-emerald-300' : chain.status === 'broken' ? 'text-rose-300' : 'text-muted'}`}
    >
      {chain.status === 'verified' ? (
        <Check className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      ) : (
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      )}
      <span>{message}</span>
    </p>
  );
}

function MethodsPanel({ run }: { run: HubRun }) {
  const methods = useMemo(() => attempt(() => generateMethodsParagraph(run)), [run]);
  const ledgerBroken = useMemo(() => verifyLedgerChain(run.ledgerEvents).status === 'broken', [run.ledgerEvents]);
  const executed = run.ledgerEvents.filter((e) => e.status === 'executed').length;
  const left = run.ledgerEvents.length - executed;
  return (
    <div className="flex flex-col gap-3">
      <LedgerStatus run={run} />
      {methods.error !== null ? (
        <p role="alert" className="text-[13px] text-rose-300">{methods.error}</p>
      ) : (
        <>
          <p data-testid="methods-text" className="rounded-xl border border-white/[0.08] bg-black/30 p-4 text-[14px] leading-relaxed text-ink select-text">
            {methods.value}
          </p>
          <p className="text-[12.5px] text-muted">
            Written from {executed} step{executed === 1 ? '' : 's'} that ran.
            {left > 0 && ` ${left} refused or failed attempt${left === 1 ? ' is' : 's are'} left out.`}
          </p>
          {recipeWarnings(run).map((w) => <Notice key={w}>{w}</Notice>)}
          <div><CopyButton text={methods.value} label="Copy Methods" testId="copy-methods" disabled={executed === 0 || ledgerBroken} /></div>
        </>
      )}
    </div>
  );
}

function RecipePanel({
  run,
  onCompileRecipe,
}: {
  run: HubRun;
  onCompileRecipe?: RecipeShareDrawerProps['onCompileRecipe'];
}) {
  const recipe = useMemo(() => attempt(() => ({ yaml: generateOsiYaml(run), command: generateCliCommand(run) })), [run]);
  const ledgerBroken = useMemo(() => verifyLedgerChain(run.ledgerEvents).status === 'broken', [run.ledgerEvents]);
  const [compileTarget, setCompileTarget] = useState<'cli' | 'python' | 'slurm'>('slurm');
  const [compiling, setCompiling] = useState(false);
  const [compiled, setCompiled] = useState<CompiledRecipeResponse | null>(null);
  const [compileError, setCompileError] = useState<string | null>(null);

  if (recipe.error !== null) return <p role="alert" data-testid="recipe-error" className="text-[13px] text-amber-200">{recipe.error}</p>;

  const runCompile = async () => {
    if (!onCompileRecipe || ledgerBroken) return;
    setCompiling(true);
    setCompileError(null);
    try {
      const res = await onCompileRecipe(recipe.value.yaml, compileTarget);
      setCompiled(res);
    } catch (err) {
      setCompiled(null);
      setCompileError(err instanceof Error ? err.message : 'Native recipe compilation failed.');
    } finally {
      setCompiling(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {ledgerBroken && <LedgerStatus run={run} />}
      <h3 className="flex items-center gap-2 text-[13px] font-semibold text-white"><FileText className="h-4 w-4 text-sky-300" aria-hidden="true" />osi.yaml</h3>
      <CodeBlock text={recipe.value.yaml} testId="osi-yaml" label="osi.yaml recipe" />
      <div className="flex flex-wrap items-center gap-2">
        <CopyButton text={recipe.value.yaml} label="Copy osi.yaml" testId="copy-yaml" disabled={ledgerBroken} />
        {onCompileRecipe && (
          <>
            <select
              aria-label="Compile target"
              data-testid="compile-recipe-target"
              value={compileTarget}
              onChange={(e) => setCompileTarget(e.target.value as 'cli' | 'python' | 'slurm')}
              className="h-11 rounded-xl border border-white/[0.12] bg-black/40 px-3 font-mono text-[12px] text-ink"
            >
              <option value="slurm">SLURM</option>
              <option value="cli">CLI (bash)</option>
              <option value="python">Python</option>
            </select>
            <button
              type="button"
              data-testid="compile-recipe-native"
              disabled={compiling || ledgerBroken}
              onClick={() => void runCompile()}
              className="press-scale inline-flex min-h-11 items-center gap-2 rounded-xl bg-white px-3.5 text-[13px] font-semibold text-obsidian disabled:opacity-45"
            >
              {compiling ? 'Compiling…' : 'Compile with osi-core'}
            </button>
          </>
        )}
      </div>
      {compileError && <p role="alert" data-testid="compile-recipe-error" className="text-[13px] text-rose-300">{compileError}</p>}
      {compiled && (
        <div data-testid="compile-recipe-output" className="space-y-2 rounded-xl border border-emerald-400/30 bg-emerald-400/[0.06] p-3">
          <p className="text-[12.5px] font-semibold text-emerald-200">
            Compiled {Object.keys(compiled.files).length} file{Object.keys(compiled.files).length === 1 ? '' : 's'} ({compileTarget})
          </p>
          {compiled.warnings.map((w) => <Notice key={w}>{w}</Notice>)}
          {Object.entries(compiled.files).map(([filePath, content]) => (
            <div key={filePath} className="space-y-1">
              <div className="font-mono text-[11.5px] text-subtle">{filePath}</div>
              <CodeBlock text={content} testId={`compiled-file-${filePath}`} label={filePath} />
            </div>
          ))}
        </div>
      )}
      <h3 className="mt-2 flex items-center gap-2 text-[13px] font-semibold text-white"><Terminal className="h-4 w-4 text-sky-300" aria-hidden="true" />Run it again</h3>
      <CodeBlock text={recipe.value.command} testId="cli-command" label="Command line" />
      <div><CopyButton text={recipe.value.command} label="Copy command" testId="copy-cli" disabled={ledgerBroken} /></div>
    </div>
  );
}

function SharePanel({ run, onSavePackage }: Pick<RecipeShareDrawerProps, 'run' | 'onSavePackage'>) {
  const [audience, setAudience] = useState<ShareAudience>('colleague_hub');
  const [rawWanted, setRawWanted] = useState(false);
  const [saved, setSaved] = useState<{ ok: boolean; text: string } | null>(null);
  const includeRawData = rawWanted && onSavePackage !== undefined;
  const ledgerBroken = useMemo(() => verifyLedgerChain(run.ledgerEvents).status === 'broken', [run.ledgerEvents]);
  const pkg = useMemo(() => attempt(() => buildSharePackage(run, audience, { includeRawData })), [run, audience, includeRawData]);
  const rawHelp = useId();
  useEffect(() => setSaved(null), [pkg]);

  if (pkg.error !== null) return <p role="alert" data-testid="share-error" className="text-[13px] text-amber-200">{pkg.error}</p>;

  const save = async () => {
    if (ledgerBroken) return;
    const zip = zipTextFiles(pkg.value.files);
    try {
      if (onSavePackage) await onSavePackage(pkg.value, zip);
      else {
        const url = URL.createObjectURL(new Blob([zip], { type: 'application/zip' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = pkg.value.fileName;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      }
      setSaved({ ok: true, text: `Saved ${pkg.value.fileName}` });
    } catch {
      setSaved({ ok: false, text: 'The package could not be saved.' });
    }
  };

  const script = pkg.value.files['compiled/submit.sh'];
  return (
    <div className="flex flex-col gap-3">
      {ledgerBroken && <LedgerStatus run={run} />}
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-[13px] font-semibold text-white">Who is it for?</legend>
        {AUDIENCES.map((a) => (
          <label
            key={a.id}
            className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border p-3 ${audience === a.id ? 'border-sky-300/50 bg-sky-300/[0.08]' : 'border-white/[0.08] bg-white/[0.025]'}`}
          >
            <input type="radio" name="share-audience" value={a.id} data-testid={`share-${a.id}`} checked={audience === a.id} onChange={() => setAudience(a.id)} className="mt-1" />
            <span>
              <span className="block text-[14px] font-medium text-white">{a.label}</span>
              <span className="block text-[12.5px] text-muted">{a.detail}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <label className="flex min-h-11 items-center gap-3 text-[13.5px] text-ink">
        <input
          type="checkbox"
          data-testid="include-raw"
          checked={includeRawData}
          disabled={!onSavePackage}
          aria-describedby={rawHelp}
          onChange={(e) => setRawWanted(e.target.checked)}
        />
        Include raw data
      </label>
      <p id={rawHelp} className="-mt-2 text-[12.5px] text-muted">
        {onSavePackage ? 'Off by default. Without it, the package lists the raw files but does not contain them.' : 'Raw files can only be added in the desktop app.'}
      </p>

      {includeRawData && pkg.value.rawFiles.some((f) => f.clinical) && (
        <p role="alert" data-testid="clinical-raw-warning" className="rounded-xl border border-rose-400/40 bg-rose-400/10 p-3 text-[13px] text-rose-200">
          These raw files are clinical. They can identify a patient. Check that you may share them.
        </p>
      )}
      {pkg.value.warnings.filter((w) => !(includeRawData && /clinical/.test(w))).map((w) => <Notice key={w} testId="share-warning">{w}</Notice>)}

      <div>
        <h3 className="text-[13px] font-semibold text-white">In the package</h3>
        <ul data-testid="share-files" className="mt-1.5 flex flex-col gap-0.5 font-mono text-[12px] text-subtle">
          {Object.keys(pkg.value.files).map((path) => <li key={path}>{path}</li>)}
          {pkg.value.rawFiles.length > 0 && <li>+ {pkg.value.rawFiles.length} raw files</li>}
        </ul>
      </div>
      {script && <CodeBlock text={script} testId="submit-script" label="compiled/submit.sh" />}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="save-package"
          disabled={ledgerBroken}
          onClick={() => void save()}
          className="press-scale inline-flex min-h-11 items-center gap-2 rounded-xl bg-white px-4 text-[13.5px] font-semibold text-obsidian disabled:opacity-45"
        >
          <Download className="h-4 w-4" aria-hidden="true" />
          Download package
        </button>
        <CopyButton
          text={Object.entries(pkg.value.files).map(([path, body]) => `===== ${path} =====\n${body}`).join('\n')}
          label="Copy as text"
          testId="copy-package"
          disabled={ledgerBroken}
        />
        {saved && <span role={saved.ok ? 'status' : 'alert'} className={`text-[13px] ${saved.ok ? 'text-emerald-300' : 'text-rose-300'}`}>{saved.text}</span>}
      </div>
    </div>
  );
}

const MAX_PULL_FILE_BYTES = 10 * 1024 * 1024;

function PullPanel({ onOpenPulledRun }: Pick<RecipeShareDrawerProps, 'onOpenPulledRun'>) {
  const [json, setJson] = useState('');
  const [error, setError] = useState<string | null>(null);
  const load = async (file: File | undefined) => {
    if (!file) return;
    if (typeof file.size === 'number' && file.size > MAX_PULL_FILE_BYTES) {
      setError('This file is too large to be a contact sheet (10 MB max).');
      return;
    }
    try {
      setJson(await file.text());
      setError(null);
    } catch {
      setError('This file could not be read.');
    }
  };
  const open = () => {
    const result = attempt(() => parseOsiPullManifest(json));
    setError(result.error);
    if (result.value) onOpenPulledRun(result.value);
  };
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[13px] text-subtle">
        On this computer, run <code className="rounded bg-white/[0.08] px-1.5 py-0.5 font-mono text-[12px]">openscienceinfra recipe pull &lt;folder&gt;</code>, then paste or drop the{' '}
        <code className="font-mono text-[12px]">contact-sheet.json</code> it copied.
      </p>
      <textarea
        data-testid="pull-json"
        aria-label="contact-sheet.json contents"
        value={json}
        onChange={(e) => {
          setJson(e.target.value);
          setError(null);
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          if (e.dataTransfer.files.length === 0) return;
          e.preventDefault();
          void load(e.dataTransfer.files[0]);
        }}
        rows={8}
        spellCheck={false}
        placeholder={'{ "schema": "osi.contact-sheet/1", ... }'}
        className="w-full rounded-xl border border-white/[0.12] bg-black/40 p-3 font-mono text-[12px] text-ink"
      />
      <label className="inline-flex min-h-11 w-fit cursor-pointer items-center gap-2 rounded-xl border border-white/[0.12] bg-white/[0.04] px-3.5 text-[13px] font-medium text-ink focus-within:border-sky-300">
        <Upload className="h-4 w-4" aria-hidden="true" />
        Choose file
        <input type="file" accept=".json,application/json" data-testid="pull-file" className="sr-only" onChange={(e) => void load(e.target.files?.[0])} />
      </label>
      {error && <p role="alert" className="text-[13px] text-rose-300">{error}</p>}
      <button
        type="button"
        data-testid="open-pulled"
        disabled={json.trim() === ''}
        onClick={open}
        className="press-scale inline-flex min-h-11 items-center justify-center rounded-xl bg-white px-4 text-[13.5px] font-semibold text-obsidian disabled:opacity-45"
      >
        Open Pulled Outputs in Contact Sheet
      </button>
      <p className="text-[12.5px] text-muted">Pulled runs always open blinded, with no sample accepted or excluded.</p>
    </div>
  );
}

/** "How This Was Made & Share": Methods, recipe, share packages, and cluster outputs for one run. */
export function RecipeShareDrawer({ run, initialTab = 'methods', onClose, onOpenPulledRun, onSavePackage, onCompileRecipe }: RecipeShareDrawerProps) {
  const [tab, setTab] = useState<DrawerTab>(initialTab);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialog(dialogRef, onClose);

  const onTabKey = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    const move = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (move === 0) return;
    e.preventDefault();
    const next = TABS[(TABS.findIndex((t) => t.id === tab) + move + TABS.length) % TABS.length]!;
    setTab(next.id);
    dialogRef.current?.querySelector<HTMLElement>(`[data-testid="drawer-tab-${next.id}"]`)?.focus();
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="presentation">
      <button type="button" aria-label="Close drawer" tabIndex={-1} onClick={onClose} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="recipe-share-drawer"
        className="glass animate-sheet hub-safe-top hub-safe-bottom relative flex h-full w-full flex-col bg-[#0b0d12]/95 sm:max-w-xl"
      >
        <div className="flex items-start justify-between gap-3 px-5">
          <div className="min-w-0">
            <h2 id={titleId} className="text-[17px] font-semibold text-white">How This Was Made & Share</h2>
            <p className="truncate text-[13px] text-muted">{run.title}</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="press-scale inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-muted hover:bg-white/[0.06] hover:text-white">
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        <div role="tablist" aria-label="Recipe and sharing" className="no-scrollbar mt-2 flex gap-1 overflow-x-auto border-b border-white/[0.08] px-4">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              id={`${titleId}-${t.id}`}
              data-testid={`drawer-tab-${t.id}`}
              aria-selected={tab === t.id}
              aria-controls={`${titleId}-panel`}
              tabIndex={tab === t.id ? 0 : -1}
              onClick={() => setTab(t.id)}
              onKeyDown={onTabKey}
              className={`min-h-11 shrink-0 border-b-2 px-2.5 text-[13px] font-medium ${tab === t.id ? 'border-sky-300 text-white' : 'border-transparent text-muted hover:text-ink'}`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div role="tabpanel" id={`${titleId}-panel`} aria-labelledby={`${titleId}-${tab}`} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {tab === 'methods' && <MethodsPanel run={run} />}
          {tab === 'recipe' && <RecipePanel run={run} onCompileRecipe={onCompileRecipe} />}
          {tab === 'share' && <SharePanel run={run} onSavePackage={onSavePackage} />}
          {tab === 'pull' && <PullPanel onOpenPulledRun={onOpenPulledRun} />}
        </div>
      </div>
    </div>
  );
}
