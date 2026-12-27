import { useMemo, useState } from 'react';
import { CheckCircle2, RefreshCw, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import type { LedgerEntriesResponse, LedgerEntryRecord } from '../lib/platform';
import type { HubRun, PrivacyTier } from '../lib/runs';

type StatusFilter = 'all' | 'ok' | 'flagged' | 'refused' | 'error';

export interface LedgerViewProps {
  project: string | null;
  privacyTier: PrivacyTier;
  ledger: LedgerEntriesResponse | null;
  loading: boolean;
  runs: readonly HubRun[];
  onRefresh: () => void;
  onClose?: () => void;
}

const STATUS_BADGE: Record<LedgerEntryRecord['status'], string> = {
  ok: 'border-emerald-400/35 bg-emerald-400/10 text-emerald-200',
  flagged: 'border-amber-300/40 bg-amber-300/10 text-amber-200',
  refused: 'border-rose-400/40 bg-rose-400/10 text-rose-200',
  error: 'border-rose-500/40 bg-rose-500/15 text-rose-200',
};

function synthesizeEntriesFromRuns(runs: readonly HubRun[]): LedgerEntryRecord[] {
  const out: LedgerEntryRecord[] = [];
  let seq = 1;
  for (const run of runs) {
    for (const ev of run.ledgerEvents) {
      const status: LedgerEntryRecord['status'] =
        ev.rawStatus === 'flagged'
          ? 'flagged'
          : ev.status === 'executed'
            ? 'ok'
            : ev.status === 'refused'
              ? 'refused'
              : 'error';
      out.push({
        seq: ev.seq || seq,
        timestampIso: ev.timestampIso || run.createdAtIso,
        runId: run.runId,
        app: ev.engine || run.studioSlug,
        tool: ev.op || ev.stepId || 'analysis',
        argsSha256: '',
        inputSha256s: [],
        outputSha256s: [],
        studyState: ev.studyState || run.studyState,
        status,
        prevHash: ev.prevHash ?? '',
        entryHash: ev.entryHash ?? '',
      });
      seq += 1;
    }
  }
  return out.reverse();
}

export function LedgerView({
  project,
  privacyTier,
  ledger,
  loading,
  runs,
  onRefresh,
  onClose,
}: LedgerViewProps) {
  const [filter, setFilter] = useState<StatusFilter>('all');

  const entries = useMemo<LedgerEntryRecord[]>(() => {
    if (ledger) return ledger.entries;
    return synthesizeEntriesFromRuns(runs);
  }, [ledger, runs]);

  const filtered = useMemo(
    () => (filter === 'all' ? entries : entries.filter((e) => e.status === filter)),
    [entries, filter],
  );

  const verified = ledger ? ledger.verified : true;
  const summary = ledger?.summary ?? {
    attempts: entries.length,
    executedAnalyses: entries.filter((e) => e.status === 'ok' || e.status === 'flagged').length,
    flagged: entries.filter((e) => e.status === 'flagged').length,
    refused: entries.filter((e) => e.status === 'refused').length,
    errors: entries.filter((e) => e.status === 'error').length,
  };

  return (
    <section
      data-testid="ledger-view"
      aria-label="Attempt Ledger and Provenance"
      className="glass rounded-[22px] p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/[0.08] pb-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[20px] font-semibold tracking-[-0.025em] text-white">
              Attempt Ledger &amp; Provenance
            </h2>
            <span className="rounded-full border border-white/[0.1] bg-white/[0.04] px-2.5 py-0.5 font-mono text-[11px] text-subtle">
              {project ? `project: ${project}` : 'vault root'}
            </span>
            <span className="rounded-full border border-white/[0.1] bg-white/[0.04] px-2.5 py-0.5 font-mono text-[11px] text-subtle">
              {privacyTier}
            </span>
          </div>
          <p className="mt-1 text-[13px] text-muted">
            Hash-chained record of every analysis attempt, including refusals and calibration/design blocks.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="ledger-refresh"
            disabled={loading}
            onClick={onRefresh}
            className="press-scale inline-flex h-10 items-center gap-1.5 rounded-xl border border-white/[0.1] bg-white/[0.03] px-3 text-[12.5px] font-medium text-subtle hover:border-white/20 hover:text-white disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Verify chain
          </button>
          {onClose && (
            <button
              type="button"
              aria-label="Close Ledger"
              onClick={onClose}
              className="rounded-xl border border-white/[0.08] bg-white/[0.03] p-2 text-muted hover:text-white"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* Integrity Banner */}
      <div
        role={verified ? 'status' : 'alert'}
        data-testid="ledger-integrity-banner"
        data-verified={String(verified)}
        className={`mt-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border px-4 py-3 text-[13px] ${
          verified
            ? 'border-emerald-400/30 bg-emerald-400/[0.07] text-emerald-100'
            : 'border-rose-400/40 bg-rose-400/15 text-rose-100'
        }`}
      >
        <div className="flex items-center gap-2 font-medium">
          {verified ? (
            <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-300" aria-hidden="true" />
          ) : (
            <ShieldAlert className="h-4 w-4 shrink-0 text-rose-300" aria-hidden="true" />
          )}
          <span>
            {verified
              ? ledger
                ? `Hash chain verified (${ledger.totalEntries} ${ledger.totalEntries === 1 ? 'entry' : 'entries'})`
                : 'Preview session ledger (run on desktop to verify attempts.jsonl)'
              : 'Hash chain verification FAILED — entries hidden until Ledger/attempts.jsonl integrity is restored.'}
          </span>
        </div>
        {verified && ledger?.headHash && (
          <code className="font-mono text-[11.5px] text-emerald-200/80">
            head {ledger.headHash.slice(0, 12)}
          </code>
        )}
      </div>

      {/* Summary metrics */}
      <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-5">
        {[
          { label: 'Attempts', value: summary.attempts },
          { label: 'Executed', value: summary.executedAnalyses },
          { label: 'Flagged', value: summary.flagged },
          { label: 'Refused', value: summary.refused },
          { label: 'Errors', value: summary.errors },
        ].map((stat) => (
          <div key={stat.label} className="rounded-xl border border-white/[0.08] bg-black/30 px-3.5 py-2.5">
            <div className="text-[11px] font-medium uppercase tracking-wider text-muted">{stat.label}</div>
            <div className="mt-0.5 font-mono text-[20px] font-semibold text-white">{stat.value}</div>
          </div>
        ))}
      </div>

      {/* Status filter pills */}
      <div className="mt-4 flex flex-wrap gap-1.5" role="group" aria-label="Filter ledger entries">
        {(['all', 'ok', 'flagged', 'refused', 'error'] as const).map((status) => (
          <button
            key={status}
            type="button"
            data-testid={`ledger-filter-${status}`}
            aria-pressed={filter === status}
            onClick={() => setFilter(status)}
            className={`rounded-full border px-3 py-1 text-[12px] font-medium capitalize transition ${
              filter === status
                ? 'border-white/30 bg-white text-obsidian font-semibold'
                : 'border-white/[0.08] bg-white/[0.03] text-muted hover:text-white'
            }`}
          >
            {status === 'ok' ? 'Executed' : status}
          </button>
        ))}
      </div>

      {/* Entries list */}
      <div className="mt-4 overflow-x-auto">
        {filtered.length === 0 ? (
          <p data-testid="ledger-empty" className="rounded-2xl border border-dashed border-white/[0.08] px-4 py-10 text-center text-[13px] text-muted">
            {verified
              ? 'No ledger entries match this filter yet. Run a studio tool or recipe to record verified provenance.'
              : 'Entries withheld because ledger chain verification failed.'}
          </p>
        ) : (
          <table className="w-full border-collapse text-left text-[12.5px]">
            <thead>
              <tr className="border-b border-white/[0.08] font-mono text-[11px] uppercase text-muted">
                <th className="px-3 py-2">#</th>
                <th className="px-3 py-2">Tool</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Study State</th>
                <th className="px-3 py-2">Args Digest</th>
                <th className="px-3 py-2">Timestamp</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((entry) => (
                <tr key={`${entry.seq}-${entry.entryHash}`} data-testid="ledger-row" className="border-b border-white/[0.05] text-ink">
                  <td className="px-3 py-2 font-mono text-muted">{entry.seq}</td>
                  <td className="px-3 py-2 font-mono">
                    <span className="text-white">{entry.app}</span>
                    <span className="text-muted">.</span>
                    <span>{entry.tool}</span>
                  </td>
                  <td className="px-3 py-2">
                    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[11px] uppercase ${STATUS_BADGE[entry.status]}`}>
                      {entry.status === 'ok' && <CheckCircle2 className="h-3 w-3" aria-hidden="true" />}
                      {entry.status}
                    </span>
                  </td>
                  <td className="px-3 py-2 font-mono text-[11.5px] text-subtle">{entry.studyState}</td>
                  <td className="px-3 py-2 font-mono text-[11.5px] text-muted">
                    {entry.argsSha256 ? entry.argsSha256.slice(0, 12) : '—'}
                  </td>
                  <td className="px-3 py-2 font-mono text-[11.5px] text-muted">{entry.timestampIso}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
