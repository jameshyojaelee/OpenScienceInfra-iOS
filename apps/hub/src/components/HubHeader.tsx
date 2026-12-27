import { useEffect, useRef, useState } from 'react';
import { ChevronDown, FilePlus2, FolderKanban, FolderInput, Import, Plus, Search, ShieldCheck, Wifi } from 'lucide-react';
import type { ProjectInfo } from '../lib/platform';

export function Wordmark() {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <svg viewBox="0 0 32 32" aria-hidden="true" className="h-8 w-8 shrink-0">
        <rect x="0.5" y="0.5" width="31" height="31" rx="8.5" fill="#0b0d12" stroke="rgba(255,255,255,0.14)" />
        <circle cx="16" cy="16" r="8.25" fill="none" stroke="#eef1f6" strokeWidth="1.9" />
        <circle cx="16" cy="16" r="2.6" fill="#eef1f6" />
        <circle cx="23.2" cy="9.1" r="2" fill="#60a5fa" />
      </svg>
      <div className="min-w-0 leading-tight">
        <div className="truncate text-[14.5px] font-semibold tracking-[-0.02em] text-white">Open Science Infra</div>
      </div>
    </div>
  );
}

export interface ProjectSwitcherProps {
  activeProject: string | null;
  projects: readonly ProjectInfo[];
  strictOffline: boolean;
  onSelect: (projectId: string | null) => void;
  onCreate?: (name: string) => Promise<void>;
}

export function ProjectSwitcher({
  activeProject,
  projects,
  strictOffline,
  onSelect,
  onCreate,
}: ProjectSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const submitCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onCreate) return;
    const clean = newName.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(clean)) {
      setError('Use 1–64 letters, numbers, hyphens, or underscores.');
      return;
    }
    setCreating(true);
    setError(null);
    try {
      await onCreate(clean);
      setNewName('');
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create study project.');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        data-testid="project-switcher-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="press-scale inline-flex h-10 items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.03] px-3 text-[12.5px] font-medium text-subtle hover:border-white/[0.2] hover:text-white"
      >
        <FolderKanban className="h-3.5 w-3.5 shrink-0 text-sky-300" aria-hidden="true" />
        <span className="max-w-[130px] truncate">{activeProject ?? 'Vault Root'}</span>
        <ChevronDown
          className={`h-3 w-3 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Study Vault projects"
          data-testid="project-switcher-menu"
          className="animate-rise absolute left-0 z-40 mt-2 w-72 overflow-hidden rounded-2xl border border-white/[0.1] bg-[#0d1017] p-2 shadow-[0_24px_60px_rgba(0,0,0,0.7)]"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onSelect(null);
              setOpen(false);
            }}
            className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[13px] ${
              activeProject === null ? 'bg-white/[0.09] font-semibold text-white' : 'text-subtle hover:bg-white/[0.05] hover:text-white'
            }`}
          >
            <span>Vault Root (All Studios)</span>
          </button>

          {projects.map((p) => (
            <button
              key={p.id}
              type="button"
              role="menuitem"
              data-testid={`project-option-${p.id}`}
              onClick={() => {
                onSelect(p.id);
                setOpen(false);
              }}
              className={`mt-0.5 flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[13px] ${
                activeProject === p.id ? 'bg-white/[0.09] font-semibold text-white' : 'text-subtle hover:bg-white/[0.05] hover:text-white'
              }`}
            >
              <span className="truncate">{p.id}</span>
              <span className="ml-2 shrink-0 font-mono text-[10.5px] text-muted">
                {p.runCount}r · {p.ledgerEntries}l
              </span>
            </button>
          ))}

          {onCreate && (
            <form onSubmit={submitCreate} className="mt-2 border-t border-white/[0.08] pt-2">
              <label htmlFor="new-project-name" className="sr-only">
                New study vault name
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  id="new-project-name"
                  data-testid="new-project-input"
                  type="text"
                  value={newName}
                  onChange={(e) => {
                    setNewName(e.target.value);
                    setError(null);
                  }}
                  placeholder="new-study-slug"
                  disabled={creating}
                  className="min-w-0 flex-1 rounded-xl border border-white/[0.12] bg-black/40 px-2.5 py-1.5 font-mono text-[12px] text-ink placeholder:text-muted"
                />
                <button
                  type="submit"
                  data-testid="new-project-submit"
                  disabled={creating || !newName.trim()}
                  className="inline-flex h-8 items-center gap-1 rounded-xl bg-white px-2.5 text-[12px] font-semibold text-obsidian disabled:opacity-45"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  New
                </button>
              </div>
              {strictOffline && (
                <p className="mt-1.5 text-[11px] text-emerald-200/80">
                  Created with strict_offline policy.
                </p>
              )}
              {error && (
                <p role="alert" className="mt-1 text-[11.5px] text-rose-300">
                  {error}
                </p>
              )}
            </form>
          )}
        </div>
      )}
    </div>
  );
}

export interface CommandPaletteTriggerProps {
  open?: boolean;
  onOpen: () => void;
}

export function CommandPaletteTrigger({ open = false, onOpen }: CommandPaletteTriggerProps) {
  return (
    <button
      type="button"
      data-testid="command-palette-trigger"
      aria-label="Open command palette"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-keyshortcuts="Meta+K Control+K /"
      onClick={onOpen}
      className="press-scale inline-flex h-10 items-center gap-2 rounded-full border border-white/[0.1] bg-white/[0.03] px-3 text-[12.5px] font-medium text-subtle hover:border-white/[0.2] hover:text-white"
    >
      <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="hidden md:inline">Search</span>
      <kbd className="rounded border border-white/[0.12] bg-[#050608]/80 px-1.5 py-0.5 font-mono text-[10.5px] leading-none font-medium text-muted">
        ⌘K
      </kbd>
    </button>
  );
}

interface StrictOfflineToggleProps {
  enabled: boolean;
  busy: boolean;
  onToggle: () => void;
}

export function StrictOfflineToggle({ enabled, busy, onToggle }: StrictOfflineToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label="Strict Offline Mode"
      disabled={busy}
      onClick={onToggle}
      className={`press-scale inline-flex min-h-10 items-center gap-2 rounded-full border px-2.5 text-[12.5px] font-medium disabled:opacity-60 sm:px-3 ${
        enabled
          ? 'border-emerald-400/35 bg-emerald-400/[0.1] text-emerald-200'
          : 'border-white/[0.1] bg-white/[0.03] text-subtle hover:border-white/[0.18] hover:text-white'
      }`}
    >
      {enabled ? (
        <ShieldCheck className="hidden h-3.5 w-3.5 sm:block" aria-hidden="true" />
      ) : (
        <Wifi className="hidden h-3.5 w-3.5 sm:block" aria-hidden="true" />
      )}
      <span>Offline</span>
      <span
        aria-hidden="true"
        className={`relative ml-0.5 inline-flex h-[18px] w-[30px] items-center rounded-full transition-colors ${
          enabled ? 'bg-emerald-400/80' : 'bg-white/[0.16]'
        }`}
      >
        <span
          className={`absolute h-[14px] w-[14px] rounded-full bg-white shadow transition-transform ${
            enabled ? 'translate-x-[14px]' : 'translate-x-[2px]'
          }`}
        />
      </span>
    </button>
  );
}

interface ImportMenuProps {
  busy: boolean;
  onPickFiles: () => void;
  onPickFolder: () => void;
}

export function ImportMenu({ busy, onPickFiles, onPickFolder }: ImportMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const choose = (fn: () => void) => {
    setOpen(false);
    fn();
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Import File / Folder"
        disabled={busy}
        onClick={() => setOpen((v) => !v)}
        className="press-scale inline-flex min-h-10 min-w-10 items-center justify-center gap-1.5 rounded-full bg-white px-3 text-[12.5px] font-semibold text-obsidian shadow-[0_8px_24px_rgba(0,0,0,0.4)] disabled:opacity-60 sm:px-3.5"
      >
        <Import className="h-3.5 w-3.5" aria-hidden="true" />
        <span className="hidden sm:inline">Import</span>
        <ChevronDown
          className={`hidden h-3 w-3 transition-transform sm:block ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>
      {open && (
        <div
          role="menu"
          aria-label="Import"
          className="animate-rise absolute right-0 z-40 mt-2 w-72 overflow-hidden rounded-2xl border border-white/[0.1] bg-[#0d1017] p-1.5 shadow-[0_24px_60px_rgba(0,0,0,0.7)]"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => choose(onPickFiles)}
            className="flex min-h-14 w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-white/[0.06] active:bg-white/[0.08]"
          >
            <FilePlus2 className="h-[18px] w-[18px] shrink-0 text-sky-300" aria-hidden="true" />
            <span>
              <span className="block text-sm font-medium text-white">Files…</span>
              <span className="block text-xs text-muted">Auto-opens in the matching studio</span>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => choose(onPickFolder)}
            className="flex min-h-14 w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-white/[0.06] active:bg-white/[0.08]"
          >
            <FolderInput className="h-[18px] w-[18px] shrink-0 text-amber-300" aria-hidden="true" />
            <span>
              <span className="block text-sm font-medium text-white">Folder…</span>
              <span className="block text-xs text-muted">Bruker NMR, OME-Zarr, plate runs</span>
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
