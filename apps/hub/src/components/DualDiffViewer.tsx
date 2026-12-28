import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Code2,
  FlaskConical,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import type { AgentClient, DualDiffBundle, ThreadRecord } from '../lib/agent';
import type { HubRun } from '../lib/runs';

export interface DualDiffViewerProps {
  client: AgentClient;
  activeThread: ThreadRecord | null;
  activeProject: string | null;
  runs: readonly HubRun[];
}

function formatNum(val: number | null | undefined, digits = 3): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return Number.isInteger(val) ? String(val) : val.toFixed(digits);
}

export function DualDiffViewer({
  client,
  activeThread,
  activeProject,
  runs,
}: DualDiffViewerProps) {
  const [tab, setTab] = useState<'science' | 'code'>(
    activeThread?.isolationKind === 'git_worktree' ? 'code' : 'science',
  );
  const [baseRef, setBaseRef] = useState('HEAD');
  const [baselineRunId, setBaselineRunId] = useState<string>(runs[1]?.runId ?? runs[0]?.runId ?? '');
  const [candidateRunId, setCandidateRunId] = useState<string>(runs[0]?.runId ?? '');
  const [bundle, setBundle] = useState<DualDiffBundle | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (activeThread?.isolationKind === 'git_worktree') {
      setTab('code');
    }
  }, [activeThread?.isolationKind, activeThread?.threadId]);

  useEffect(() => {
    if (!candidateRunId && runs[0]) setCandidateRunId(runs[0].runId);
    if (!baselineRunId && runs[1]) setBaselineRunId(runs[1].runId);
  }, [baselineRunId, candidateRunId, runs]);

  const loadDiff = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await client.getDualDiff({
        threadId: activeThread?.threadId ?? null,
        projectId: activeProject,
        baseRef: baseRef.trim() || 'HEAD',
        baselineRunId: baselineRunId.trim() || null,
        candidateRunId: candidateRunId.trim() || null,
      });
      setBundle(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to compute Dual Diff.');
    } finally {
      setLoading(false);
    }
  }, [activeProject, activeThread?.threadId, baseRef, baselineRunId, candidateRunId, client]);

  useEffect(() => {
    if (activeThread || (baselineRunId && candidateRunId)) {
      void loadDiff();
    }
  }, [activeThread, baselineRunId, candidateRunId, loadDiff]);

  const science = bundle?.science ?? null;
  const code = bundle?.code ?? null;

  return (
    <section
      data-testid="dual-diff-viewer"
      aria-label="Dual Code and Science Diff Viewer"
      className="flex h-full flex-col gap-3"
    >
      {/* Tab switcher + Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label="Diff view mode"
          className="inline-flex rounded-full border border-white/[0.1] bg-black/40 p-0.5"
        >
          <button
            type="button"
            role="tab"
            data-testid="dual-diff-tab-science"
            aria-selected={tab === 'science'}
            onClick={() => setTab('science')}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-medium transition ${
              tab === 'science' ? 'bg-white text-obsidian font-semibold' : 'text-muted hover:text-white'
            }`}
          >
            <FlaskConical className="h-3.5 w-3.5" aria-hidden="true" />
            Science Diff
          </button>
          <button
            type="button"
            role="tab"
            data-testid="dual-diff-tab-code"
            aria-selected={tab === 'code'}
            onClick={() => setTab('code')}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-medium transition ${
              tab === 'code' ? 'bg-white text-obsidian font-semibold' : 'text-muted hover:text-white'
            }`}
          >
            <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
            Code Diff
          </button>
        </div>

        <button
          type="button"
          data-testid="dual-diff-refresh"
          disabled={loading}
          onClick={() => void loadDiff()}
          className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-white/[0.12] bg-white/[0.04] px-2.5 text-[11.5px] font-medium text-ink hover:bg-white/[0.08] disabled:opacity-45"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          Refresh
        </button>
      </div>

      {error && (
        <p
          role="alert"
          data-testid="dual-diff-error"
          className="rounded-xl border border-rose-400/35 bg-rose-400/10 p-2.5 text-[12px] text-rose-200"
        >
          {error}
        </p>
      )}

      {tab === 'science' ? (
        <div data-testid="dual-diff-science" className="space-y-3">
          {/* Baseline vs Candidate Run Pickers */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="block">
              <span className="font-mono text-[10.5px] uppercase text-muted">Baseline Run</span>
              {runs.length > 0 ? (
                <select
                  aria-label="Baseline Run"
                  data-testid="science-diff-baseline-select"
                  value={baselineRunId}
                  onChange={(e) => setBaselineRunId(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-white/[0.1] bg-black/45 px-2.5 py-1.5 font-mono text-[11.5px] text-ink"
                >
                  <option value="">Select baseline…</option>
                  {runs.map((r) => (
                    <option key={r.runId} value={r.runId}>
                      {r.title} ({r.runId})
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  aria-label="Baseline Run"
                  data-testid="science-diff-baseline-input"
                  value={baselineRunId}
                  onChange={(e) => setBaselineRunId(e.target.value)}
                  placeholder="run_baseline"
                  className="mt-1 w-full rounded-xl border border-white/[0.1] bg-black/45 px-2.5 py-1.5 font-mono text-[11.5px] text-ink"
                />
              )}
            </label>

            <label className="block">
              <span className="font-mono text-[10.5px] uppercase text-muted">Candidate Run</span>
              {runs.length > 0 ? (
                <select
                  aria-label="Candidate Run"
                  data-testid="science-diff-candidate-select"
                  value={candidateRunId}
                  onChange={(e) => setCandidateRunId(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-white/[0.1] bg-black/45 px-2.5 py-1.5 font-mono text-[11.5px] text-ink"
                >
                  <option value="">Select candidate…</option>
                  {runs.map((r) => (
                    <option key={r.runId} value={r.runId}>
                      {r.title} ({r.runId})
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  aria-label="Candidate Run"
                  data-testid="science-diff-candidate-input"
                  value={candidateRunId}
                  onChange={(e) => setCandidateRunId(e.target.value)}
                  placeholder="run_candidate"
                  className="mt-1 w-full rounded-xl border border-white/[0.1] bg-black/45 px-2.5 py-1.5 font-mono text-[11.5px] text-ink"
                />
              )}
            </label>
          </div>

          {!science ? (
            <div className="rounded-xl border border-dashed border-white/[0.1] p-4 text-[12.5px] text-muted">
              Select two Vault runs (baseline and candidate) to compare measurements, calibration state, assay parameters, and artifact SHA-256 digests.
            </div>
          ) : (
            <>
              {/* Calibration Guard Alert */}
              {science.calibration?.calibrationLost ? (
                <div
                  role="alert"
                  data-testid="calibration-lost-alert"
                  className="flex items-start gap-2.5 rounded-2xl border border-rose-400/50 bg-rose-500/15 p-3 text-[12.5px] text-rose-100"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" aria-hidden="true" />
                  <div>
                    <p className="font-semibold text-white">CALIBRATION LOST</p>
                    <p className="mt-0.5 text-[12px] text-rose-100/90">
                      Baseline was <span className="font-mono">{science.calibration.beforeStatus}</span> (
                      {science.calibration.beforeUmPerPx ?? '—'} µm/px), but candidate is{' '}
                      <span className="font-mono">{science.calibration.afterStatus}</span> (
                      {science.calibration.afterUmPerPx ?? 'null'}). Physical unit comparisons are refused until scale is re-measured.
                    </p>
                  </div>
                </div>
              ) : science.calibration ? (
                <div className="flex items-center justify-between rounded-xl border border-white/[0.08] bg-black/35 px-3 py-2 font-mono text-[11.5px]">
                  <span className="flex items-center gap-1.5 text-subtle">
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                    Calibration
                  </span>
                  <span className="text-ink">
                    {science.calibration.beforeStatus} → {science.calibration.afterStatus}
                  </span>
                </div>
              ) : null}

              {/* Measurements Delta / Fold-Change Table */}
              {science.measurements.length > 0 && (
                <div
                  data-testid="science-diff-measurements"
                  className="overflow-x-auto rounded-xl border border-white/[0.08] bg-black/35"
                >
                  <table className="w-full border-collapse text-left font-mono text-[11.5px]">
                    <thead>
                      <tr className="border-b border-white/[0.08] text-[10.5px] uppercase text-muted">
                        <th className="px-2.5 py-2">Metric</th>
                        <th className="px-2.5 py-2 text-right">Base</th>
                        <th className="px-2.5 py-2 text-right">Cand</th>
                        <th className="px-2.5 py-2 text-right">Delta</th>
                        <th className="px-2.5 py-2 text-right">Fold</th>
                      </tr>
                    </thead>
                    <tbody>
                      {science.measurements.map((m) => (
                        <tr key={m.key} className="border-b border-white/[0.05] last:border-0">
                          <td className="px-2.5 py-1.5 text-ink">
                            <div>{m.label}</div>
                            {m.unit && <div className="text-[10px] text-muted">{m.unit}</div>}
                          </td>
                          <td className="px-2.5 py-1.5 text-right text-subtle">
                            {formatNum(m.baseline)}
                          </td>
                          <td className="px-2.5 py-1.5 text-right text-white">
                            {formatNum(m.candidate)}
                          </td>
                          <td
                            className={`px-2.5 py-1.5 text-right ${
                              m.delta && m.delta > 0
                                ? 'text-emerald-300'
                                : m.delta && m.delta < 0
                                  ? 'text-rose-300'
                                  : 'text-subtle'
                            }`}
                          >
                            {m.delta !== null && m.delta !== undefined
                              ? `${m.delta > 0 ? '+' : ''}${formatNum(m.delta)}`
                              : '—'}
                          </td>
                          <td className="px-2.5 py-1.5 text-right text-sky-200">
                            {typeof m.foldChange === 'number' && Number.isFinite(m.foldChange)
                              ? `${m.foldChange.toFixed(2)}×`
                              : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Assay Parameter Diffs */}
              {science.parameters.length > 0 && (
                <div
                  data-testid="science-diff-parameters"
                  className="rounded-xl border border-white/[0.08] bg-black/35 p-3"
                >
                  <p className="font-mono text-[10.5px] font-semibold uppercase text-muted">
                    Assay Parameters Changed ({science.parameters.length})
                  </p>
                  <ul className="mt-2 space-y-1.5 font-mono text-[11.5px]">
                    {science.parameters.map((p) => (
                      <li key={p.name} className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-ink">{p.name}</span>
                        <span className="text-subtle">
                          <span className="text-rose-300">{JSON.stringify(p.before)}</span> →{' '}
                          <span className="text-emerald-300">{JSON.stringify(p.after)}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Artifact SHA-256 Digest Diffs */}
              {science.artifacts.length > 0 && (
                <div
                  data-testid="science-diff-artifacts"
                  className="rounded-xl border border-white/[0.08] bg-black/35 p-3"
                >
                  <p className="font-mono text-[10.5px] font-semibold uppercase text-muted">
                    Artifact Digests ({science.artifacts.length})
                  </p>
                  <ul className="mt-2 space-y-1.5 font-mono text-[11px]">
                    {science.artifacts.map((a) => (
                      <li key={a.path} className="flex items-center justify-between gap-2">
                        <span className="truncate text-ink">{a.path}</span>
                        <span className="shrink-0 rounded-full border border-white/[0.1] px-2 py-0.5 text-[10px] uppercase text-sky-200">
                          {a.change}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <div data-testid="dual-diff-code" className="space-y-3">
          <div className="flex items-center gap-2">
            <label className="flex flex-1 items-center gap-2">
              <span className="font-mono text-[11px] text-muted">Base ref</span>
              <input
                type="text"
                data-testid="code-diff-baseref"
                value={baseRef}
                onChange={(e) => setBaseRef(e.target.value)}
                className="flex-1 rounded-xl border border-white/[0.1] bg-black/45 px-2.5 py-1 font-mono text-[11.5px] text-ink"
              />
            </label>
            {code && (
              <span className="font-mono text-[11.5px]">
                <span className="text-emerald-300">+{code.totalAdditions}</span>{' '}
                <span className="text-rose-300">-{code.totalDeletions}</span>
              </span>
            )}
          </div>

          {!code || code.files.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/[0.1] p-4 text-[12.5px] text-muted">
              {activeThread?.isolationKind === 'git_worktree'
                ? 'No uncommitted code changes in this Git worktree yet.'
                : 'Select a Git Worktree thread to inspect unified Python/R/Nextflow script diffs.'}
            </div>
          ) : (
            <div className="space-y-2.5">
              {code.truncated && (
                <p className="rounded-xl border border-amber-300/35 bg-amber-300/10 px-3 py-1.5 font-mono text-[11px] text-amber-200">
                  Diff truncated at 2 MiB limit.
                </p>
              )}
              {code.files.map((file) => (
                <details
                  key={file.path}
                  open
                  data-testid={`code-diff-file-${file.path}`}
                  className="overflow-hidden rounded-xl border border-white/[0.08] bg-black/40"
                >
                  <summary className="flex cursor-pointer items-center justify-between gap-2 bg-white/[0.03] px-3 py-2 font-mono text-[11.5px]">
                    <span className="truncate text-white">{file.path}</span>
                    <span className="shrink-0 space-x-1.5 text-[10.5px]">
                      <span className="uppercase text-muted">{file.status}</span>
                      <span className="text-emerald-300">+{file.additions}</span>
                      <span className="text-rose-300">-{file.deletions}</span>
                    </span>
                  </summary>
                  <pre className="max-h-72 overflow-x-auto overflow-y-auto p-3 font-mono text-[11px] leading-relaxed">
                    {file.patch.split('\n').map((line, i) => {
                      const cls = line.startsWith('+') && !line.startsWith('+++')
                        ? 'text-emerald-300 bg-emerald-500/10 block'
                        : line.startsWith('-') && !line.startsWith('---')
                          ? 'text-rose-300 bg-rose-500/10 block'
                          : line.startsWith('@@')
                            ? 'text-sky-300 block'
                            : 'text-subtle block';
                      return (
                        <span key={i} className={cls}>
                          {line}
                        </span>
                      );
                    })}
                  </pre>
                </details>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
