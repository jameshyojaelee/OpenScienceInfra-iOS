import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  FileText,
  FolderOpen,
  HardDrive,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  sanitizeDisplayText,
  verifyVaultFileProvenance,
  type VaultFileProvenance,
} from '../lib/provenance';
import { displayExtension } from '../lib/routing';
import { hexToRgba, type StudioEntry } from '../lib/studios';
import { formatBytes, IMPORTS_FOLDER, OTHER_FOLDER, type VaultFileView, type VaultGroup } from '../lib/vault';
import type { LoadState } from './HandoffInbox';

const PREVIEW_LIMIT = 4;

type VaultFilterMode = 'all' | 'verified' | 'attention';

interface VaultBrowserProps {
  groups: readonly VaultGroup[];
  state: LoadState;
  studios: readonly StudioEntry[];
  onOpenFile: (view: VaultFileView) => void;
  onRefresh: () => void;
}

function VaultProvenancePill({ provenance }: { provenance: VaultFileProvenance }) {
  if (provenance.status === 'verified') {
    return (
      <span
        data-testid="vault-provenance-badge"
        data-provenance-status="verified"
        title={provenance.detail}
        className="inline-flex items-center gap-1 rounded-md border border-[#009E73]/35 bg-[#009E73]/[0.11] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#5fd3b3]"
      >
        <ShieldCheck className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
        <span>{provenance.badgeLabel}</span>
      </span>
    );
  }
  if (provenance.status === 'invalid') {
    return (
      <span
        data-testid="vault-provenance-badge"
        data-provenance-status="invalid"
        title={provenance.detail}
        className="inline-flex items-center gap-1 rounded-md border border-[#D55E00]/40 bg-[#D55E00]/[0.14] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#ff9d5c]"
      >
        <AlertTriangle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
        <span>{provenance.badgeLabel}</span>
      </span>
    );
  }
  return (
    <span
      data-testid="vault-provenance-badge"
      data-provenance-status="unverified"
      title={provenance.detail}
      className="inline-flex items-center gap-1 rounded-md border border-white/[0.09] bg-white/[0.03] px-1.5 py-0.5 font-mono text-[10px] text-muted"
    >
      <span>{provenance.badgeLabel}</span>
    </span>
  );
}

function VaultRow({
  view,
  provenance,
  studios,
  onOpen,
}: {
  view: VaultFileView;
  provenance: VaultFileProvenance;
  studios: readonly StudioEntry[];
  onOpen: () => void;
}) {
  const { file, studio } = view;
  const safeName = sanitizeDisplayText(file.name || file.path, 180) || 'untitled';
  const ext = sanitizeDisplayText(displayExtension(file.name || file.path, studios), 24);
  const accent = studio?.accentHex ?? '#8a94a6';
  return (
    <li>
      <button
        type="button"
        data-testid="vault-file"
        disabled={!studio}
        onClick={onOpen}
        aria-label={studio ? `Open ${safeName} in ${studio.name}` : `${safeName}: no studio for this file type`}
        className="press-scale flex min-h-12 w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left hover:bg-white/[0.05] active:bg-white/[0.07] disabled:cursor-not-allowed disabled:opacity-55"
      >
        <span
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
          style={{ background: hexToRgba(accent, 0.12), color: accent }}
        >
          <FileText className="h-4 w-4" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-medium text-ink">{safeName}</span>
          <span className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[10.5px] text-muted">
            <span>
              {ext ? `.${ext}` : 'file'} · {formatBytes(file.sizeBytes)}
            </span>
            <VaultProvenancePill provenance={provenance} />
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

interface AnnotatedVaultView {
  view: VaultFileView;
  provenance: VaultFileProvenance;
}

interface AnnotatedVaultGroup {
  folder: string;
  owner: StudioEntry | null;
  entries: AnnotatedVaultView[];
}

function VaultFolder({
  group,
  studios,
  forceExpanded,
  onOpenFile,
}: {
  group: AnnotatedVaultGroup;
  studios: readonly StudioEntry[];
  forceExpanded: boolean;
  onOpenFile: (view: VaultFileView) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const showAll = forceExpanded || expanded;
  const visible = showAll ? group.entries : group.entries.slice(0, PREVIEW_LIMIT);
  const hidden = group.entries.length - visible.length;
  const safeFolder = sanitizeDisplayText(group.folder, 80);
  return (
    <div data-testid="vault-folder" className="rounded-2xl border border-white/[0.07] bg-white/[0.02] p-1.5">
      <div className="flex items-center gap-2 px-2.5 pt-1.5 pb-1">
        <FolderOpen className="h-4 w-4 text-muted" aria-hidden="true" />
        <h3 className="text-[13px] font-semibold text-white">
          {group.folder === OTHER_FOLDER
            ? 'Other files'
            : group.folder === IMPORTS_FOLDER
              ? '/Vault/Handoff/Imports'
              : `/Vault/${safeFolder}`}
        </h3>
        {group.owner && (
          <span className="inline-flex items-center gap-1 text-[11.5px] text-muted">
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full" style={{ background: group.owner.accentHex }} />
            {group.owner.name}
          </span>
        )}
        <span className="ml-auto font-mono text-[10.5px] text-muted">{group.entries.length}</span>
      </div>
      <ul className="flex flex-col">
        {visible.map(({ view, provenance }) => (
          <VaultRow
            key={view.file.path}
            view={view}
            provenance={provenance}
            studios={studios}
            onOpen={() => onOpenFile(view)}
          />
        ))}
      </ul>
      {!forceExpanded && (hidden > 0 || expanded) && group.entries.length > PREVIEW_LIMIT && (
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
  const [query, setQuery] = useState('');
  const [filterMode, setFilterMode] = useState<VaultFilterMode>('all');

  const annotatedGroups = useMemo<AnnotatedVaultGroup[]>(
    () =>
      groups.map((g) => ({
        folder: g.folder,
        owner: g.owner,
        entries: g.files.map((view) => ({
          view,
          provenance: verifyVaultFileProvenance(view.file),
        })),
      })),
    [groups],
  );

  const stats = useMemo(() => {
    let total = 0;
    let verified = 0;
    let attention = 0;
    for (const g of annotatedGroups) {
      for (const e of g.entries) {
        total += 1;
        if (e.provenance.status === 'verified') verified += 1;
        else attention += 1;
      }
    }
    return { total, verified, attention };
  }, [annotatedGroups]);

  const cleanQuery = sanitizeDisplayText(query, 120);
  const needle = cleanQuery.toLowerCase();
  const isFiltering = needle.length > 0 || filterMode !== 'all';

  const filteredGroups = useMemo<AnnotatedVaultGroup[]>(() => {
    if (!isFiltering) return annotatedGroups;
    const out: AnnotatedVaultGroup[] = [];
    for (const g of annotatedGroups) {
      const matched = g.entries.filter(({ view, provenance }) => {
        if (filterMode === 'verified' && provenance.status !== 'verified') return false;
        if (filterMode === 'attention' && provenance.status === 'verified') return false;
        if (!needle) return true;
        const ext = displayExtension(view.file.name || view.file.path, studios);
        const haystack = [
          sanitizeDisplayText(view.file.name, 200),
          sanitizeDisplayText(view.file.path, 240),
          sanitizeDisplayText(g.folder, 80),
          ext,
          view.studio?.name ?? '',
          view.studio?.slug ?? '',
          provenance.sha256 ?? '',
          provenance.badgeLabel,
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(needle);
      });
      if (matched.length > 0) {
        out.push({ folder: g.folder, owner: g.owner, entries: matched });
      }
    }
    return out;
  }, [annotatedGroups, filterMode, isFiltering, needle, studios]);

  const matchedCount = filteredGroups.reduce((sum, g) => sum + g.entries.length, 0);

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
                ? isFiltering
                  ? `${matchedCount} of ${stats.total} file${stats.total === 1 ? '' : 's'} · ${stats.verified} SHA-256 verified`
                  : `${stats.total} file${stats.total === 1 ? '' : 's'} · ${stats.verified} SHA-256 verified · tap to open`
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

      {state === 'ready' && stats.total > 0 && (
        <div
          data-testid="vault-search-bar"
          className="mt-3.5 flex flex-col gap-2 sm:flex-row sm:items-center"
        >
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
            <input
              type="search"
              data-testid="vault-search-input"
              aria-label="Search vault files"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && query) {
                  e.stopPropagation();
                  setQuery('');
                }
              }}
              placeholder="Search files, extensions, studios, or SHA-256…"
              className="h-9 w-full rounded-xl border border-white/[0.08] bg-[#050608]/80 pr-8 pl-8.5 text-[12.5px] text-white placeholder:text-muted/80 focus:border-white/25 focus:outline-none"
            />
            {query.length > 0 && (
              <button
                type="button"
                aria-label="Clear vault search"
                onClick={() => setQuery('')}
                className="absolute top-1/2 right-2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted hover:bg-white/[0.08] hover:text-white"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
          <div role="group" aria-label="Filter vault provenance" className="flex items-center gap-1.5">
            {(
              [
                { id: 'all', label: `All (${stats.total})`, testId: 'vault-filter-all' },
                { id: 'verified', label: `Verified (${stats.verified})`, testId: 'vault-filter-verified' },
                { id: 'attention', label: `Unpinned (${stats.attention})`, testId: 'vault-filter-attention' },
              ] as const
            ).map((tab) => {
              const active = filterMode === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={tab.testId}
                  aria-pressed={active}
                  onClick={() => setFilterMode(tab.id)}
                  className={`h-8 rounded-lg border px-2.5 text-[11.5px] font-medium transition-colors ${
                    active
                      ? 'border-white/20 bg-white/[0.1] text-white'
                      : 'border-white/[0.07] bg-[#050608]/60 text-muted hover:border-white/15 hover:text-subtle'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {state === 'error' && (
        <p role="alert" className="mt-4 rounded-xl border border-rose-400/20 bg-rose-400/[0.06] px-3 py-2.5 text-[13px] text-rose-200">
          Couldn’t list the shared vault.
        </p>
      )}

      {state === 'ready' && stats.total === 0 && (
        <p className="mt-4 rounded-xl border border-dashed border-white/[0.1] px-3 py-5 text-center text-[13px] text-muted">
          The vault is empty. Import a file to get started.
        </p>
      )}

      {state === 'ready' && stats.total > 0 && filteredGroups.length === 0 && (
        <div
          data-testid="vault-empty-filter"
          className="mt-4 flex flex-col items-center gap-2 rounded-xl border border-dashed border-white/[0.1] bg-[#050608]/50 px-3 py-5 text-center"
        >
          <p className="text-[13px] text-muted">
            {cleanQuery
              ? `No vault files match “${cleanQuery}”.`
              : 'No vault files match the selected provenance filter.'}
          </p>
          <button
            type="button"
            onClick={() => {
              setQuery('');
              setFilterMode('all');
            }}
            className="rounded-lg border border-white/[0.12] bg-white/[0.05] px-3 py-1.5 text-[12px] font-medium text-white hover:bg-white/[0.09]"
          >
            Clear filter
          </button>
        </div>
      )}

      {filteredGroups.length > 0 && (
        <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {filteredGroups.map((group) => (
            <VaultFolder
              key={group.folder}
              group={group}
              studios={studios}
              forceExpanded={isFiltering}
              onOpenFile={onOpenFile}
            />
          ))}
        </div>
      )}
    </section>
  );
}
