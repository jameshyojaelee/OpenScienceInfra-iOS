import { useEffect } from 'react';
import type { PickedFile } from '@osi/mobile-kit';
import { ArrowUpRight, FileText, Folder, X } from 'lucide-react';
import { hexToRgba, type StudioEntry } from '../lib/studios';

export interface ImportItem {
  file: PickedFile;
  isFolder: boolean;
  /** Routed studio, or `null` when the user must choose one. */
  studio: StudioEntry | null;
}

interface ImportSheetProps {
  items: readonly ImportItem[];
  studios: readonly StudioEntry[];
  onOpen: (item: ImportItem, studio: StudioEntry) => void;
  onOpenBatch?: (items: readonly ImportItem[], studio: StudioEntry) => void;
  onClose: () => void;
}

/**
 * Bottom sheet (iPhone) / centred card (iPad) shown after importing several files,
 * a folder, or a file type no studio claims.
 */
export function ImportSheet({ items, studios, onOpen, onOpenBatch, onClose }: ImportSheetProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Group multi-file batches by owning studio so users can open all N files as one Run ID.
  const batchGroups = (() => {
    if (!onOpenBatch || items.length < 2) return [];
    const bySlug = new Map<string, { studio: StudioEntry; items: ImportItem[] }>();
    for (const item of items) {
      if (!item.studio) continue;
      const existing = bySlug.get(item.studio.slug);
      if (existing) existing.items.push(item);
      else bySlug.set(item.studio.slug, { studio: item.studio, items: [item] });
    }
    return [...bySlug.values()].filter((g) => g.items.length >= 2);
  })();

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center" role="presentation">
      <button
        type="button"
        aria-label="Close import"
        tabIndex={-1}
        onClick={onClose}
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-sheet-title"
        className="glass animate-rise hub-safe-bottom relative max-h-[85dvh] w-full overflow-y-auto rounded-t-[26px] bg-[#0b0d12]/95 px-4 pt-3 sm:mx-6 sm:max-w-lg sm:rounded-[26px] sm:pb-5"
      >
        <div aria-hidden="true" className="mx-auto mb-2 h-1 w-10 rounded-full bg-white/20 sm:hidden" />
        <div className="flex items-center justify-between gap-3">
          <h2 id="import-sheet-title" className="text-[16px] font-semibold text-white">
            Imported {items.length} item{items.length === 1 ? '' : 's'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="press-scale inline-flex h-11 w-11 items-center justify-center rounded-full text-muted hover:bg-white/[0.06] hover:text-white"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        {batchGroups.length > 0 && onOpenBatch && (
          <div className="mt-2.5 flex flex-col gap-2">
            {batchGroups.map((group) => (
              <button
                key={group.studio.slug}
                type="button"
                data-testid="open-batch-btn"
                onClick={() => onOpenBatch(group.items, group.studio)}
                className="press-scale flex min-h-11 w-full items-center justify-between rounded-xl px-3.5 text-[13.5px] font-semibold text-obsidian"
                style={{ background: group.studio.accentHex }}
              >
                <span>
                  Open all {group.items.length} files as batch in {group.studio.name}
                </span>
                <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
              </button>
            ))}
          </div>
        )}

        <ul className="mt-2 flex flex-col gap-2.5">
          {items.map((item) => (
            <li key={item.file.path} data-testid="import-item" className="rounded-2xl border border-white/[0.08] bg-white/[0.025] p-3">
              <div className="flex items-center gap-2.5">
                {item.isFolder ? (
                  <Folder className="h-4 w-4 shrink-0 text-amber-300" aria-hidden="true" />
                ) : (
                  <FileText className="h-4 w-4 shrink-0 text-sky-300" aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-white">{item.file.name}</span>
              </div>
              {item.studio ? (
                <button
                  type="button"
                  onClick={() => onOpen(item, item.studio as StudioEntry)}
                  className="press-scale mt-2.5 flex min-h-11 w-full items-center justify-between rounded-xl px-3.5 text-[13.5px] font-semibold"
                  style={{
                    color: item.studio.accentHex,
                    background: hexToRgba(item.studio.accentHex, 0.12),
                    boxShadow: `inset 0 0 0 1px ${hexToRgba(item.studio.accentHex, 0.3)}`,
                  }}
                >
                  Open in {item.studio.name}
                  <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
                </button>
              ) : (
                <div className="mt-2.5">
                  <p className="text-[12px] text-muted">No studio claims this type. Open it with:</p>
                  <div className="mt-2 grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                    {studios.map((s) => (
                      <button
                        key={s.slug}
                        type="button"
                        onClick={() => onOpen(item, s)}
                        className="press-scale inline-flex min-h-11 items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 text-[13px] text-ink hover:border-white/20"
                      >
                        <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ background: s.accentHex }} />
                        {s.name}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
