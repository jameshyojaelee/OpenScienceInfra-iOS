import { useMemo, useState } from 'react';
import type { HandoffPayload } from '@osi/mobile-kit';
import {
  AlertTriangle,
  ArrowRight,
  Inbox,
  RefreshCw,
  Search,
  Shield,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  sanitizeDisplayText,
  shortSha256,
  verifyHandoffProvenance,
  type HandoffProvenanceVerdict,
} from '../lib/provenance';
import { findStudio, hexToRgba, type StudioEntry } from '../lib/studios';

export type LoadState = 'loading' | 'ready' | 'error';

type HandoffFilterMode = 'all' | 'verified' | 'attention';

function StudioChip({ slug, studios }: { slug: string; studios: readonly StudioEntry[] }) {
  const safeSlug = sanitizeDisplayText(slug, 64) || 'unknown';
  const studio = findStudio(studios, safeSlug);
  const color = studio?.accentHex ?? '#8a94a6';
  return (
    <span className="inline-flex items-center gap-1.5 text-[12px] text-subtle">
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
      {studio?.name ?? safeSlug}
    </span>
  );
}

function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function HandoffProvenanceBadges({
  handoff,
  verdict,
}: {
  handoff: HandoffPayload;
  verdict: HandoffProvenanceVerdict;
}) {
  const safeContract = sanitizeDisplayText(handoff.payloadContract ?? '', 40);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      {verdict.status === 'verified' ? (
        <span
          data-testid="handoff-provenance-badge"
          data-provenance-status="verified"
          title={verdict.detail}
          className="inline-flex items-center gap-1 rounded-md border border-[#009E73]/35 bg-[#009E73]/[0.11] px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[#5fd3b3]"
        >
          <ShieldCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{verdict.badgeLabel}</span>
        </span>
      ) : verdict.status === 'invalid' ? (
        <span
          data-testid="handoff-provenance-badge"
          data-provenance-status="invalid"
          title={verdict.detail}
          className="inline-flex items-center gap-1 rounded-md border border-[#D55E00]/45 bg-[#D55E00]/[0.14] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-[#ff9d5c]"
        >
          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{verdict.badgeLabel}</span>
        </span>
      ) : (
        <span
          data-testid="handoff-provenance-badge"
          data-provenance-status="legacy"
          title={verdict.detail}
          className="inline-flex items-center gap-1 rounded-md border border-white/[0.09] bg-white/[0.03] px-1.5 py-0.5 font-mono text-[10.5px] text-muted"
        >
          <Shield className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{verdict.badgeLabel}</span>
        </span>
      )}

      {verdict.svgFirewallVerified && verdict.cleanSha256 && (
        <span
          data-testid="handoff-svg-firewall-badge"
          title={`Sanitized SVG firewall digest: ${verdict.cleanSha256}`}
          className="inline-flex items-center gap-1 rounded-md border border-[#56B4E9]/30 bg-[#56B4E9]/[0.1] px-1.5 py-0.5 font-mono text-[10px] text-[#8fd4fa]"
        >
          <span>SVG clean:{shortSha256(verdict.cleanSha256)}</span>
        </span>
      )}

      {safeContract && (
        <span className="rounded-md border border-white/[0.08] bg-[#050608]/70 px-1.5 py-0.5 font-mono text-[10px] text-subtle">
          {safeContract}
        </span>
      )}

      {verdict.inputLineageCount > 0 && (
        <span
          data-testid="handoff-lineage-badge"
          className="rounded-md border border-white/[0.08] bg-white/[0.03] px-1.5 py-0.5 font-mono text-[10px] text-muted"
        >
          {verdict.inputLineageCount} input{verdict.inputLineageCount === 1 ? '' : 's'}
        </span>
      )}
    </div>
  );
}

interface HandoffInboxProps {
  handoffs: readonly HandoffPayload[];
  state: LoadState;
  studios: readonly StudioEntry[];
  onOpen: (handoff: HandoffPayload) => void;
  onRefresh: () => void;
}

export function HandoffInbox({ handoffs, state, studios, onOpen, onRefresh }: HandoffInboxProps) {
  const [query, setQuery] = useState('');
  const [filterMode, setFilterMode] = useState<HandoffFilterMode>('all');

  const annotated = useMemo(
    () =>
      handoffs.map((handoff) => ({
        handoff,
        verdict: verifyHandoffProvenance(handoff),
      })),
    [handoffs],
  );

  const stats = useMemo(() => {
    let verified = 0;
    let attention = 0;
    for (const item of annotated) {
      if (item.verdict.status === 'verified') verified += 1;
      else attention += 1;
    }
    return { total: annotated.length, verified, attention };
  }, [annotated]);

  const cleanQuery = sanitizeDisplayText(query, 120);
  const needle = cleanQuery.toLowerCase();
  const isFiltering = needle.length > 0 || filterMode !== 'all';

  const visible = useMemo(() => {
    if (!isFiltering) return annotated;
    return annotated.filter(({ handoff, verdict }) => {
      if (filterMode === 'verified' && verdict.status !== 'verified') return false;
      if (filterMode === 'attention' && verdict.status === 'verified') return false;
      if (!needle) return true;
      const fromStudio = findStudio(studios, handoff.fromStudio);
      const toStudio = findStudio(studios, handoff.toStudio);
      const haystack = [
        sanitizeDisplayText(handoff.label, 240),
        sanitizeDisplayText(handoff.fileName, 180),
        sanitizeDisplayText(handoff.mimeType, 120),
        sanitizeDisplayText(handoff.payloadContract ?? '', 64),
        sanitizeDisplayText(handoff.fromStudio, 64),
        sanitizeDisplayText(handoff.toStudio, 64),
        fromStudio?.name ?? '',
        toStudio?.name ?? '',
        verdict.rawSha256 ?? '',
        verdict.cleanSha256 ?? '',
        verdict.sourceSha256 ?? '',
        verdict.badgeLabel,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [annotated, filterMode, isFiltering, needle, studios]);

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
              {state === 'ready'
                ? isFiltering
                  ? `${visible.length} of ${stats.total} pending · ${stats.verified} v2 verified`
                  : `${stats.total} pending · ${stats.verified} v2 verified`
                : state === 'loading'
                  ? 'Loading…'
                  : 'Unavailable'}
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

      {state === 'ready' && stats.total > 0 && (
        <div
          data-testid="handoff-search-bar"
          className="mt-3.5 flex flex-col gap-2 sm:flex-row sm:items-center"
        >
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
            <input
              type="search"
              data-testid="handoff-search-input"
              aria-label="Search handoffs"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && query) {
                  e.stopPropagation();
                  setQuery('');
                }
              }}
              placeholder="Search handoffs by label, studio, contract, or SHA-256…"
              className="h-9 w-full rounded-xl border border-white/[0.08] bg-[#050608]/80 pr-8 pl-8.5 text-[12.5px] text-white placeholder:text-muted/80 focus:border-white/25 focus:outline-none"
            />
            {query.length > 0 && (
              <button
                type="button"
                aria-label="Clear handoff search"
                onClick={() => setQuery('')}
                className="absolute top-1/2 right-2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted hover:bg-white/[0.08] hover:text-white"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
          <div role="group" aria-label="Filter handoff provenance" className="flex items-center gap-1.5">
            {(
              [
                { id: 'all', label: `All (${stats.total})`, testId: 'handoff-filter-all' },
                { id: 'verified', label: `Verified (${stats.verified})`, testId: 'handoff-filter-verified' },
                { id: 'attention', label: `Unpinned (${stats.attention})`, testId: 'handoff-filter-attention' },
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
          Couldn’t read the handoff inbox from the vault.
        </p>
      )}

      {state === 'ready' && stats.total === 0 && (
        <p className="mt-4 rounded-xl border border-dashed border-white/[0.1] px-3 py-5 text-center text-[13px] text-muted">
          No pending handoffs. Use <span className="text-subtle">Send To…</span> inside any studio.
        </p>
      )}

      {state === 'ready' && stats.total > 0 && visible.length === 0 && (
        <div
          data-testid="handoff-empty-filter"
          className="mt-4 flex flex-col items-center gap-2 rounded-xl border border-dashed border-white/[0.1] bg-[#050608]/50 px-3 py-5 text-center"
        >
          <p className="text-[13px] text-muted">
            {cleanQuery
              ? `No handoffs match “${cleanQuery}”.`
              : 'No handoffs match the selected provenance filter.'}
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

      {visible.length > 0 && (
        <ul className="mt-4 flex flex-col gap-2" aria-label="Pending handoffs">
          {visible.map(({ handoff: h, verdict }) => {
            const target = findStudio(studios, h.toStudio);
            const accent = target?.accentHex ?? '#8a94a6';
            const safeLabel = sanitizeDisplayText(h.label || h.fileName, 200) || 'Handoff';
            const safeFileName = sanitizeDisplayText(h.fileName, 160) || 'payload';
            const safeMime = sanitizeDisplayText(h.mimeType, 100) || 'application/octet-stream';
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
                <p className="mt-1.5 truncate text-[14px] font-medium text-white">{safeLabel}</p>
                <p className="truncate font-mono text-[11px] text-muted">
                  {safeFileName} · {safeMime}
                </p>
                <HandoffProvenanceBadges handoff={h} verdict={verdict} />
                <button
                  type="button"
                  disabled={!target || verdict.status === 'invalid'}
                  onClick={() => {
                    if (verdict.status !== 'invalid') onOpen(h);
                  }}
                  className="press-scale mt-2.5 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl text-[13.5px] font-semibold disabled:cursor-not-allowed disabled:opacity-50"
                  style={{ color: accent, background: hexToRgba(accent, 0.12), boxShadow: `inset 0 0 0 1px ${hexToRgba(accent, 0.3)}` }}
                >
                  {verdict.status === 'invalid'
                    ? 'Quarantined (digest mismatch)'
                    : target
                      ? `Open in ${target.name}`
                      : `${sanitizeDisplayText(h.toStudio, 64)} not installed`}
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
