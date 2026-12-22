import { useState } from 'react';
import { ChevronDown, FileText, FolderOpen, HardDrive, RefreshCw } from 'lucide-react';
import { displayExtension } from '../lib/routing';
import { hexToRgba, type StudioEntry } from '../lib/studios';
import { formatBytes, IMPORTS_FOLDER, OTHER_FOLDER, type VaultFileView, type VaultGroup } from '../lib/vault';
import type { LoadState } from './HandoffInbox';

const PREVIEW_LIMIT = 4;

interface VaultBrowserProps {
  groups: readonly VaultGroup[];
  state: LoadState;
  studios: readonly StudioEntry[];
  onOpenFile: (view: VaultFileView) => void;
  onRefresh: () => void;
}

function VaultRow({ view, studios, onOpen }: { view: VaultFileView; studios: readonly StudioEntry[]; onOpen: () => void }) {
  const { file, studio } = view;
  const ext = displayExtension(file.name || file.path, studios);
  const accent = studio?.accentHex ?? '#8a94a6';
  return (
    <li>
      <button
        type="button"
        data-testid="vault-file"
        disabled={!studio}
        onClick={onOpen}
        aria-label={studio ? `Open ${file.name} in ${studio.name}` : `${file.name}: no studio for this file type`}
        className="press-scale flex min-h-12 w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left hover:bg-white/[0.05] active:bg-white/[0.07] disabled:cursor-not-allowed disabled:opacity-55"
      >
        <span
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
          style={{ background: hexToRgba(accent, 0.12), color: accent }}
        >
          <FileText className="h-4 w-4" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-medium text-ink">{file.name}</span>
          <span className="block truncate font-mono text-[10.5px] text-muted">
            {ext ? `.${ext}` : 'file'} · {formatBytes(file.sizeBytes)}
          </span>
        </span>
        <span
          className="shrink-0 rounded-full px-2.5 py-1 text-[11.5px] font-semibold"
          style={{ color: accent, background: hexToRgba(accent, 0.1) }}
        >
          {studio ? studio.name : 'Unrouted'}
        </span>
      </button>
    </li>
  );
}

function VaultFolder({
  group,
  studios,
  onOpenFile,
}: {
  group: VaultGroup;
  studios: readonly StudioEntry[];
  onOpenFile: (view: VaultFileView) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? group.files : group.files.slice(0, PREVIEW_LIMIT);
  const hidden = group.files.length - visible.length;
  return (
    <div data-testid="vault-folder" className="rounded-2xl border border-white/[0.07] bg-white/[0.02] p-1.5">
      <div className="flex items-center gap-2 px-2.5 pt-1.5 pb-1">
        <FolderOpen className="h-4 w-4 text-muted" aria-hidden="true" />
        <h3 className="text-[13px] font-semibold text-white">
          {group.folder === OTHER_FOLDER
            ? 'Other files'
            : group.folder === IMPORTS_FOLDER
              ? '/Vault/Handoff/Imports'
              : `/Vault/${group.folder}`}
        </h3>
        {group.owner && (
          <span className="inline-flex items-center gap-1 text-[11.5px] text-muted">
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full" style={{ background: group.owner.accentHex }} />
            {group.owner.name}
          </span>
        )}
        <span className="ml-auto font-mono text-[10.5px] text-muted">{group.files.length}</span>
      </div>
      <ul className="flex flex-col">
        {visible.map((view) => (
          <VaultRow key={view.file.path} view={view} studios={studios} onOpen={() => onOpenFile(view)} />
        ))}
      </ul>
      {(hidden > 0 || expanded) && group.files.length > PREVIEW_LIMIT && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-h-11 w-full items-center justify-center gap-1.5 rounded-xl text-[12.5px] text-subtle hover:bg-white/[0.04]"
        >
          {expanded ? 'Show less' : `Show ${hidden} more`}
          <ChevronDown className={`h-3.5 w-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export function VaultBrowser({ groups, state, studios, onOpenFile, onRefresh }: VaultBrowserProps) {
  const total = groups.reduce((sum, g) => sum + g.files.length, 0);
  return (
    <section id="vault-browser" aria-labelledby="vault-browser-title" className="glass rounded-[22px] p-4 sm:p-5">
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-violet-400/[0.1] text-violet-300">
            <HardDrive className="h-[18px] w-[18px]" aria-hidden="true" />
          </span>
          <div>
            <h2 id="vault-browser-title" className="text-[15px] font-semibold tracking-[-0.01em] text-white">
              OSI Vault
            </h2>
            <p className="text-[12px] text-muted">
              {state === 'ready'
                ? `${total} file${total === 1 ? '' : 's'} · tap to open in its studio`
                : state === 'loading'
                  ? 'Loading…'
                  : 'Unavailable'}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          aria-label="Refresh vault"
          className="press-scale inline-flex h-11 w-11 items-center justify-center rounded-full text-muted hover:bg-white/[0.06] hover:text-white"
        >
          <RefreshCw className={`h-4 w-4 ${state === 'loading' ? 'animate-spin' : ''}`} aria-hidden="true" />
        </button>
      </header>

      {state === 'error' && (
        <p role="alert" className="mt-4 rounded-xl border border-rose-400/20 bg-rose-400/[0.06] px-3 py-2.5 text-[13px] text-rose-200">
          Couldn’t list the shared vault.
        </p>
      )}

      {state === 'ready' && total === 0 && (
        <p className="mt-4 rounded-xl border border-dashed border-white/[0.1] px-3 py-5 text-center text-[13px] text-muted">
          The vault is empty. Import a file to get started.
        </p>
      )}

      {groups.length > 0 && (
        <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {groups.map((group) => (
            <VaultFolder key={group.folder} group={group} studios={studios} onOpenFile={onOpenFile} />
          ))}
        </div>
      )}
    </section>
  );
}
