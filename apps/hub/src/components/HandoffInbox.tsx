import type { HandoffPayload } from '@osi/mobile-kit';
import { ArrowRight, Inbox, RefreshCw } from 'lucide-react';
import { findStudio, hexToRgba, type StudioEntry } from '../lib/studios';

export type LoadState = 'loading' | 'ready' | 'error';

function StudioChip({ slug, studios }: { slug: string; studios: readonly StudioEntry[] }) {
  const studio = findStudio(studios, slug);
  const color = studio?.accentHex ?? '#8a94a6';
  return (
    <span className="inline-flex items-center gap-1.5 text-[12px] text-subtle">
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
      {studio?.name ?? slug}
    </span>
  );
}

function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

interface HandoffInboxProps {
  handoffs: readonly HandoffPayload[];
  state: LoadState;
  studios: readonly StudioEntry[];
  onOpen: (handoff: HandoffPayload) => void;
  onRefresh: () => void;
}

export function HandoffInbox({ handoffs, state, studios, onOpen, onRefresh }: HandoffInboxProps) {
  return (
    <section id="handoff-inbox" aria-labelledby="handoff-inbox-title" className="glass scroll-mt-24 rounded-[22px] p-4 sm:p-5">
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-sky-400/[0.1] text-sky-300">
            <Inbox className="h-[18px] w-[18px]" aria-hidden="true" />
          </span>
          <div>
            <h2 id="handoff-inbox-title" className="text-[15px] font-semibold tracking-[-0.01em] text-white">
              Cross-Studio Handoffs
            </h2>
            <p className="text-[12px] text-muted">
              {state === 'ready' ? `${handoffs.length} pending` : state === 'loading' ? 'Loading…' : 'Unavailable'}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          aria-label="Refresh handoffs"
          className="press-scale inline-flex h-11 w-11 items-center justify-center rounded-full text-muted hover:bg-white/[0.06] hover:text-white"
        >
          <RefreshCw className={`h-4 w-4 ${state === 'loading' ? 'animate-spin' : ''}`} aria-hidden="true" />
        </button>
      </header>

      {state === 'error' && (
        <p role="alert" className="mt-4 rounded-xl border border-rose-400/20 bg-rose-400/[0.06] px-3 py-2.5 text-[13px] text-rose-200">
          Couldn’t read the handoff inbox from the vault.
        </p>
      )}

      {state === 'ready' && handoffs.length === 0 && (
        <p className="mt-4 rounded-xl border border-dashed border-white/[0.1] px-3 py-5 text-center text-[13px] text-muted">
          No pending handoffs. Use <span className="text-subtle">Send To…</span> inside any studio.
        </p>
      )}

      {handoffs.length > 0 && (
        <ul className="mt-4 flex flex-col gap-2" aria-label="Pending handoffs">
          {handoffs.map((h) => {
            const target = findStudio(studios, h.toStudio);
            const accent = target?.accentHex ?? '#8a94a6';
            return (
              <li
                key={h.handoffId}
                data-testid="handoff-item"
                className="rounded-2xl border border-white/[0.07] bg-white/[0.025] p-3"
              >
                <div className="flex items-center gap-2">
                  <StudioChip slug={h.fromStudio} studios={studios} />
                  <ArrowRight className="h-3 w-3 text-muted" aria-hidden="true" />
                  <StudioChip slug={h.toStudio} studios={studios} />
                  <span className="ml-auto font-mono text-[10.5px] text-muted">{formatWhen(h.createdAtIso)}</span>
                </div>
                <p className="mt-1.5 truncate text-[14px] font-medium text-white">{h.label || h.fileName}</p>
                <p className="truncate font-mono text-[11px] text-muted">
                  {h.fileName} · {h.mimeType}
                </p>
                <button
                  type="button"
                  disabled={!target}
                  onClick={() => onOpen(h)}
                  className="press-scale mt-2.5 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl text-[13.5px] font-semibold disabled:cursor-not-allowed disabled:opacity-50"
                  style={{ color: accent, background: hexToRgba(accent, 0.12), boxShadow: `inset 0 0 0 1px ${hexToRgba(accent, 0.3)}` }}
                >
                  {target ? `Open in ${target.name}` : `${h.toStudio} not installed`}
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
