import { useCallback, useEffect, useState } from 'react';
import {
  Download,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Server,
  Square,
  Trash2,
} from 'lucide-react';
import type {
  AgentClient,
  BlindedPullReceipt,
  HpcEnvironment,
  RemoteJobRecord,
} from '../lib/agent';

export interface HpcClusterPanelProps {
  client: AgentClient;
  activeThreadId: string | null;
  activeProject: string | null;
  strictOffline: boolean;
  onOutputsPulled?: (receipt: BlindedPullReceipt) => void;
}

const DEFAULT_RECIPE_YAML = `schema: osi.recipe/1
name: hpc_qc_pipeline
steps:
  - id: step1
    tool: lab-skills.qpcr_qc
    inputs: {}
    resources:
      cpus: 4
      mem_gb: 16
      time_min: 30
`;

const DEFAULT_HPC_PRESET: HpcEnvironment = {
  id: 'hpc-cluster',
  name: 'HPC Cluster (Slurm)',
  sshAlias: 'hpc-cluster',
  remoteScratchRoot: '/scratch/user/projects',
  defaultPartition: 'cpu',
  defaultAccount: null,
  remoteOsiBin: 'openscienceinfra',
  remoteAcpCmd: 'claude --acp',
};

export function HpcClusterPanel({
  client,
  activeThreadId,
  activeProject,
  strictOffline,
  onOutputsPulled,
}: HpcClusterPanelProps) {
  const [environments, setEnvironments] = useState<HpcEnvironment[]>([]);
  const [jobs, setJobs] = useState<RemoteJobRecord[]>([]);
  const [selectedEnvId, setSelectedEnvId] = useState<string>('');
  const [recipeYaml, setRecipeYaml] = useState(DEFAULT_RECIPE_YAML);
  const [showForm, setShowForm] = useState(false);
  const [formEnv, setFormEnv] = useState<HpcEnvironment>({
    id: '',
    name: '',
    sshAlias: '',
    remoteScratchRoot: '/scratch/user/osi-runs',
    defaultPartition: 'cpu',
    defaultAccount: null,
    remoteOsiBin: 'openscienceinfra',
    remoteAcpCmd: null,
  });
  const [busy, setBusy] = useState(false);
  const [pullReceipt, setPullReceipt] = useState<BlindedPullReceipt | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refreshAll = useCallback(async () => {
    try {
      const [envs, jobList] = await Promise.all([
        client.hpcListEnvironments(),
        client.hpcListJobs(activeProject),
      ]);
      setEnvironments(envs);
      setJobs(jobList);
      if (!selectedEnvId && envs[0]) {
        setSelectedEnvId(envs[0].id);
      }
    } catch {
      /* ignore preview fallback */
    }
  }, [activeProject, client, selectedEnvId]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const handleSaveEnv = async (env: HpcEnvironment) => {
    setBusy(true);
    setError(null);
    try {
      const updated = await client.hpcSaveEnvironment(env);
      setEnvironments(updated);
      setSelectedEnvId(env.id);
      setShowForm(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save HPC cluster.');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteEnv = async (envId: string) => {
    setBusy(true);
    setError(null);
    try {
      const updated = await client.hpcDeleteEnvironment(envId);
      setEnvironments(updated);
      if (selectedEnvId === envId) setSelectedEnvId(updated[0]?.id ?? '');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove HPC cluster.');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitRecipe = async () => {
    if (!selectedEnvId) {
      setError('Link and select an HPC cluster before submitting a Slurm recipe.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const job = await client.hpcSubmitSlurmRecipe({
        environmentId: selectedEnvId,
        threadId: activeThreadId ?? 'hpc_direct',
        projectId: activeProject,
        recipeYaml,
      });
      setJobs((prev) => [job, ...prev.filter((j) => j.remoteJobId !== job.remoteJobId)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Slurm submission failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshJob = async (remoteJobId: string) => {
    setError(null);
    try {
      const updated = await client.hpcRefreshJob(remoteJobId);
      setJobs((prev) => prev.map((j) => (j.remoteJobId === remoteJobId ? updated : j)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not poll Slurm job.');
    }
  };

  const handleCancelJob = async (remoteJobId: string) => {
    setError(null);
    try {
      const updated = await client.hpcCancelJob(remoteJobId);
      setJobs((prev) => prev.map((j) => (j.remoteJobId === remoteJobId ? updated : j)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not cancel Slurm job.');
    }
  };

  const handlePullOutputs = async (remoteJobId: string) => {
    setBusy(true);
    setError(null);
    try {
      const receipt = await client.hpcPullOutputs(remoteJobId);
      setPullReceipt(receipt);
      onOutputsPulled?.(receipt);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not pull blinded HPC outputs.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      data-testid="hpc-cluster-panel"
      aria-label="Linked HPC and Slurm Cluster Manager"
      className="space-y-4"
    >
      {strictOffline && (
        <div
          role="alert"
          data-testid="hpc-offline-lock"
          className="flex items-start gap-2 rounded-2xl border border-amber-300/45 bg-amber-300/10 p-3 text-[12px] text-amber-100"
        >
          <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            Strict Offline Mode hard-blocks SSH, remote ACP, Slurm job submission, and remote output pulls.
          </span>
        </div>
      )}

      {/* Linked Clusters */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase text-subtle">
            <Server className="h-3.5 w-3.5 text-sky-300" aria-hidden="true" />
            Linked Clusters ({environments.length})
          </h3>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="hpc-add-default-preset"
              disabled={busy || strictOffline}
              onClick={() => void handleSaveEnv(DEFAULT_HPC_PRESET)}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-sky-300/30 bg-sky-300/10 px-2 text-[11px] font-medium text-sky-100 hover:bg-sky-300/20 disabled:opacity-40"
            >
              <Plus className="h-3 w-3" aria-hidden="true" />
              Add HPC Cluster
            </button>
            <button
              type="button"
              data-testid="hpc-toggle-custom-form"
              disabled={strictOffline}
              onClick={() => setShowForm((v) => !v)}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-white/[0.12] bg-white/[0.04] px-2 text-[11px] font-medium text-ink hover:bg-white/[0.08] disabled:opacity-40"
            >
              Custom
            </button>
          </div>
        </div>

        {showForm && !strictOffline && (
          <form
            data-testid="hpc-custom-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSaveEnv(formEnv);
            }}
            className="space-y-2 rounded-xl border border-white/[0.1] bg-black/45 p-3 text-[12px]"
          >
            <div className="grid grid-cols-2 gap-2">
              <input
                required
                placeholder="Cluster ID (e.g. hpc-a)"
                value={formEnv.id}
                onChange={(e) => setFormEnv({ ...formEnv, id: e.target.value })}
                className="rounded-lg border border-white/[0.1] bg-black/50 px-2 py-1 font-mono text-[11.5px] text-ink"
              />
              <input
                required
                placeholder="SSH Alias"
                value={formEnv.sshAlias}
                onChange={(e) => setFormEnv({ ...formEnv, sshAlias: e.target.value })}
                className="rounded-lg border border-white/[0.1] bg-black/50 px-2 py-1 font-mono text-[11.5px] text-ink"
              />
            </div>
            <input
              required
              placeholder="Display Name"
              value={formEnv.name}
              onChange={(e) => setFormEnv({ ...formEnv, name: e.target.value })}
              className="w-full rounded-lg border border-white/[0.1] bg-black/50 px-2 py-1 text-[11.5px] text-ink"
            />
            <input
              required
              placeholder="Remote Scratch Root (/scratch/...)"
              value={formEnv.remoteScratchRoot}
              onChange={(e) => setFormEnv({ ...formEnv, remoteScratchRoot: e.target.value })}
              className="w-full rounded-lg border border-white/[0.1] bg-black/50 px-2 py-1 font-mono text-[11.5px] text-ink"
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                placeholder="Default Partition"
                value={formEnv.defaultPartition ?? ''}
                onChange={(e) =>
                  setFormEnv({ ...formEnv, defaultPartition: e.target.value || null })
                }
                className="rounded-lg border border-white/[0.1] bg-black/50 px-2 py-1 font-mono text-[11.5px] text-ink"
              />
              <input
                placeholder="Remote ACP Cmd (optional)"
                value={formEnv.remoteAcpCmd ?? ''}
                onChange={(e) => setFormEnv({ ...formEnv, remoteAcpCmd: e.target.value || null })}
                className="rounded-lg border border-white/[0.1] bg-black/50 px-2 py-1 font-mono text-[11.5px] text-ink"
              />
            </div>
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={busy}
                className="rounded-lg bg-white px-3 py-1 text-[11.5px] font-semibold text-obsidian"
              >
                Save Cluster
              </button>
            </div>
          </form>
        )}

        {environments.length === 0 ? (
          <p className="rounded-xl border border-dashed border-white/[0.08] p-3 text-[12px] text-muted">
            No HPC clusters linked yet. Uses your local SSH config (<code>ssh -o BatchMode=yes</code>) with zero stored passwords.
          </p>
        ) : (
          <div className="space-y-1.5">
            {environments.map((env) => (
              <div
                key={env.id}
                data-testid={`hpc-env-${env.id}`}
                className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 ${
                  selectedEnvId === env.id
                    ? 'border-sky-300/40 bg-sky-300/[0.08]'
                    : 'border-white/[0.08] bg-black/35'
                }`}
              >
                <button
                  type="button"
                  onClick={() => setSelectedEnvId(env.id)}
                  className="min-w-0 flex-1 text-left"
                >
                  <p className="truncate text-[12.5px] font-semibold text-white">{env.name}</p>
                  <p className="truncate font-mono text-[10.5px] text-muted">
                    ssh {env.sshAlias} · {env.remoteScratchRoot}
                    {env.defaultPartition ? ` · -p ${env.defaultPartition}` : ''}
                  </p>
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${env.name}`}
                  disabled={strictOffline || busy}
                  onClick={() => void handleDeleteEnv(env.id)}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted hover:bg-white/[0.06] hover:text-rose-300 disabled:opacity-40"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Slurm Recipe Submission */}
      <div className="space-y-2 rounded-xl border border-white/[0.08] bg-black/35 p-3">
        <div className="flex items-center justify-between">
          <span className="font-mono text-[11px] font-semibold uppercase text-subtle">
            Submit osi.yaml to Slurm
          </span>
          <span className="font-mono text-[10px] text-emerald-300">
            Pre-flight approval required
          </span>
        </div>
        <textarea
          aria-label="Slurm recipe YAML"
          data-testid="hpc-recipe-yaml"
          rows={5}
          disabled={strictOffline}
          value={recipeYaml}
          onChange={(e) => setRecipeYaml(e.target.value)}
          className="w-full rounded-xl border border-white/[0.1] bg-black/50 p-2 font-mono text-[11px] text-ink disabled:opacity-45"
        />
        <button
          type="button"
          data-testid="hpc-submit-slurm-btn"
          disabled={busy || strictOffline || !selectedEnvId}
          onClick={() => void handleSubmitRecipe()}
          className="press-scale inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-white px-3 text-[12.5px] font-semibold text-obsidian disabled:opacity-40"
        >
          <Play className="h-3.5 w-3.5" aria-hidden="true" />
          Compile &amp; Request Slurm Submission
        </button>
      </div>

      {/* Blinded Pull Receipt */}
      {pullReceipt && (
        <div
          data-testid="hpc-pull-receipt"
          className="rounded-xl border border-emerald-400/40 bg-emerald-400/10 p-3 text-[12px] text-emerald-100"
        >
          <p className="font-semibold text-white">
            Pulled {pullReceipt.fileCount} output file{pullReceipt.fileCount === 1 ? '' : 's'} into Study Vault
          </p>
          <p className="mt-0.5 font-mono text-[11px]">
            {pullReceipt.localDir} · blinded={String(pullReceipt.blinded)} · calibrated=
            {String(pullReceipt.calibrated)} (recorded in Ledger)
          </p>
        </div>
      )}

      {error && (
        <p
          role="alert"
          data-testid="hpc-error"
          className="rounded-xl border border-rose-400/35 bg-rose-400/10 p-2.5 text-[12px] text-rose-200"
        >
          {error}
        </p>
      )}

      {/* Remote Jobs Table */}
      <div className="space-y-2" data-testid="hpc-jobs-list">
        <h3 className="font-mono text-[11px] font-semibold uppercase text-subtle">
          Remote Slurm Jobs ({jobs.length})
        </h3>
        {jobs.length === 0 ? (
          <p className="text-[12px] text-muted">No Slurm jobs submitted for this study yet.</p>
        ) : (
          <div className="space-y-2">
            {jobs.map((job) => (
              <div
                key={job.remoteJobId}
                data-testid={`hpc-job-${job.remoteJobId}`}
                className="rounded-xl border border-white/[0.08] bg-black/40 p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-mono text-[12px] font-semibold text-white">
                      Job #{job.slurmJobId}{' '}
                      <span className="font-normal text-muted">({job.environmentId})</span>
                    </p>
                    <p className="truncate font-mono text-[10.5px] text-muted">
                      {job.remoteWorkDir}
                    </p>
                  </div>
                  <span className="shrink-0 rounded-full border border-sky-300/35 bg-sky-300/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-sky-200">
                    {job.status}
                  </span>
                </div>

                {job.lastLogTail && (
                  <pre className="mt-2 max-h-24 overflow-auto rounded-lg bg-black/55 p-2 font-mono text-[10.5px] text-subtle">
                    {job.lastLogTail}
                  </pre>
                )}

                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    data-testid={`hpc-refresh-job-${job.remoteJobId}`}
                    disabled={strictOffline}
                    onClick={() => void handleRefreshJob(job.remoteJobId)}
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-white/[0.12] bg-white/[0.04] px-2 text-[11px] text-ink hover:bg-white/[0.08] disabled:opacity-40"
                  >
                    <RefreshCw className="h-3 w-3" aria-hidden="true" />
                    Poll
                  </button>
                  <button
                    type="button"
                    data-testid={`hpc-cancel-job-${job.remoteJobId}`}
                    disabled={strictOffline || job.status === 'CANCELLED' || job.status === 'COMPLETED'}
                    onClick={() => void handleCancelJob(job.remoteJobId)}
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-rose-400/30 bg-rose-400/10 px-2 text-[11px] text-rose-200 hover:bg-rose-400/20 disabled:opacity-40"
                  >
                    <Square className="h-3 w-3" aria-hidden="true" />
                    scancel
                  </button>
                  <button
                    type="button"
                    data-testid={`hpc-pull-job-${job.remoteJobId}`}
                    disabled={strictOffline || busy}
                    onClick={() => void handlePullOutputs(job.remoteJobId)}
                    className="inline-flex h-7 items-center gap-1 rounded-lg bg-white px-2.5 text-[11px] font-semibold text-obsidian disabled:opacity-40"
                  >
                    <Download className="h-3 w-3" aria-hidden="true" />
                    Pull Blinded Outputs
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
