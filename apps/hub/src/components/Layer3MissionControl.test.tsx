import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../App';
import { CompanionInbox } from './CompanionInbox';
import { DualDiffViewer } from './DualDiffViewer';
import { HpcClusterPanel } from './HpcClusterPanel';
import {
  createPreviewAgentClient,
  type AgentClient,
  type AgentStreamEvent,
  type BlindedPullReceipt,
  type CompanionStatus,
  type DualDiffBundle,
  type HpcEnvironment,
  type PendingApprovalRecord,
  type RemoteJobRecord,
  type ThreadDetail,
  type ThreadRecord,
} from '../lib/agent';
import type { HubRun } from '../lib/runs';
import { fakePlatform } from '../test/fixtures';

function makeMockLayer3Client() {
  const listeners = new Set<(ev: AgentStreamEvent) => void>();
  const threads: ThreadRecord[] = [];
  const details = new Map<string, ThreadDetail>();
  let environments: HpcEnvironment[] = [];
  let jobs: RemoteJobRecord[] = [];
  let approvals: PendingApprovalRecord[] = [
    {
      approvalId: 'apr_slurm_1',
      threadId: 'thr_hpc_1',
      kind: 'slurm_submit',
      summary: 'Submit Slurm recipe to hpc-cluster (1 steps, up to 4 CPUs / 16.0 GB RAM / 30 min)',
      payload: {
        sshAlias: 'hpc-cluster',
        partition: 'cpu',
        maxCpus: 4,
        maxMemGb: 16,
        maxTimeMin: 30,
        scriptSha256: 'ab12cd34'.repeat(8),
      },
      status: 'pending',
      decidedAt: null,
      createdAt: '2026-12-27T18:00:00Z',
    },
  ];
  let companion: CompanionStatus = {
    enabled: true,
    blockedByStrictOffline: false,
    hostFingerprint: 'f4a901c288b1e02a',
    hostPublicKeyHex: 'aa'.repeat(32),
    pairedDevices: [
      {
        deviceId: 'dev_iphone_1',
        deviceName: 'Lab Companion Phone',
        publicKeyHex: 'bb'.repeat(32),
        pairedAt: '2026-12-27T18:00:00Z',
      },
    ],
    hasPendingPairing: false,
  };

  const dualDiffFixture: DualDiffBundle = {
    code: {
      baseRef: 'HEAD',
      totalAdditions: 2,
      totalDeletions: 1,
      truncated: false,
      files: [
        {
          path: 'pipeline/deseq2.R',
          status: 'modified',
          additions: 2,
          deletions: 1,
          patch:
            'diff --git a/pipeline/deseq2.R b/pipeline/deseq2.R\n@@ -10,3 +10,4 @@\n-alpha <- 0.1\n+alpha <- 0.05\n+lfcThreshold <- 0.5',
        },
      ],
    },
    science: {
      baselineRunId: 'run_base',
      candidateRunId: 'run_cand',
      studyStateBefore: 'EXPLORATORY',
      studyStateAfter: 'EXPLORATORY',
      calibration: {
        beforeStatus: 'measured',
        afterStatus: 'refused',
        beforeUmPerPx: 0.325,
        afterUmPerPx: null,
        calibrationLost: true,
      },
      measurements: [
        {
          key: 'ec50',
          label: 'EC50',
          unit: 'nM',
          baseline: 12.5,
          candidate: 25.0,
          delta: 12.5,
          foldChange: 2.0,
          statusBefore: 'pass',
          statusAfter: 'pass',
        },
      ],
      parameters: [
        { name: 'hillSlope', before: 1.0, after: 1.45 },
      ],
      artifacts: [
        {
          path: 'Figures/dose_curve.svg',
          change: 'changed',
          beforeSha256: '11'.repeat(32),
          afterSha256: '22'.repeat(32),
        },
      ],
    },
  };

  const emit = (ev: AgentStreamEvent) => {
    for (const fn of listeners) fn(ev);
  };

  const client: AgentClient = {
    ...createPreviewAgentClient(),
    mode: 'desktop',
    discoverProviders: vi.fn(async () => [
      {
        kind: 'ollama-local' as const,
        displayName: 'Local Ollama',
        available: true,
        localOfflineAttested: true,
        command: 'http://127.0.0.1:11434',
        models: ['qwen2.5:14b'],
        unavailableReason: null,
      },
      {
        kind: 'claude-code-acp' as const,
        displayName: 'Claude Code (ACP)',
        available: true,
        localOfflineAttested: false,
        command: '/usr/local/bin/claude-agent-acp',
        models: [],
        unavailableReason: null,
      },
    ]),
    listThreads: vi.fn(async () => [...threads]),
    createThread: vi.fn(async (input) => {
      const rec: ThreadRecord = {
        threadId: `thr_${threads.length + 1}`,
        parentThreadId: input.parentThreadId ?? null,
        projectId: input.projectId ?? 'default',
        title: input.title ?? 'Session',
        mode: input.mode ?? 'mission_control',
        provider: input.provider,
        model: input.model ?? null,
        acpSessionId: null,
        privacyTier: 'summary_only',
        isolationKind: input.isolationKind ?? 'vault_shared',
        isolationPath: null,
        environmentId: input.environmentId ?? 'local',
        status: 'idle',
        createdAt: '2026-12-27T18:00:00Z',
        updatedAt: '2026-12-27T18:00:00Z',
      };
      threads.unshift(rec);
      details.set(rec.threadId, { thread: rec, messages: [], pendingApprovals: [] });
      return rec;
    }),
    getThread: vi.fn(async (tid) => {
      const found = details.get(tid);
      if (!found) throw new Error('Thread not found');
      return {
        thread: { ...found.thread },
        messages: [...found.messages],
        pendingApprovals: approvals.filter((a) => a.threadId === tid && a.status === 'pending'),
      };
    }),
    spawnIsolatedThread: vi.fn(async (input) => {
      const idx = threads.length + 1;
      const rec: ThreadRecord = {
        threadId: `thr_iso_${idx}`,
        parentThreadId: input.parentThreadId ?? null,
        projectId: input.projectId ?? 'default',
        title: input.title ?? `Isolated ${input.isolationKind}`,
        mode: 'mission_control',
        provider: input.provider,
        model: input.model ?? null,
        acpSessionId: null,
        privacyTier: 'summary_only',
        isolationKind: input.isolationKind,
        isolationPath:
          input.isolationKind === 'git_worktree'
            ? `/Users/test/.osi/worktrees/default/thr_iso_${idx}`
            : `/Users/test/OSI-Vault/Runs/run_${idx}`,
        environmentId: input.environmentId ?? 'local',
        status: 'idle',
        createdAt: '2026-12-27T18:05:00Z',
        updatedAt: '2026-12-27T18:05:00Z',
      };
      threads.unshift(rec);
      details.set(rec.threadId, { thread: rec, messages: [], pendingApprovals: [] });
      return rec;
    }),
    cleanupThreadIsolation: vi.fn(async () => {}),
    getDualDiff: vi.fn(async () => dualDiffFixture),
    listApprovals: vi.fn(async () => approvals.filter((a) => a.status === 'pending')),
    resolveApproval: vi.fn(async (approvalId, approved) => {
      const target = approvals.find((a) => a.approvalId === approvalId);
      if (!target) throw new Error('Approval not found');
      target.status = approved ? 'approved' : 'denied';
      target.decidedAt = '2026-12-27T18:10:00Z';
      approvals = approvals.filter((a) => a.approvalId !== approvalId);
      return { ...target };
    }),
    hpcListEnvironments: vi.fn(async () => [...environments]),
    hpcSaveEnvironment: vi.fn(async (env) => {
      environments = [...environments.filter((e) => e.id !== env.id), env];
      return [...environments];
    }),
    hpcDeleteEnvironment: vi.fn(async (envId) => {
      environments = environments.filter((e) => e.id !== envId);
      return [...environments];
    }),
    hpcSubmitSlurmRecipe: vi.fn(async (input) => {
      const rec: RemoteJobRecord = {
        remoteJobId: 'rjob_42',
        environmentId: input.environmentId,
        threadId: input.threadId,
        projectId: input.projectId ?? 'default',
        slurmJobId: '987654',
        status: 'SUBMITTED',
        remoteWorkDir: '/scratch/user/projects/osi-job42',
        resourcesSummary: { maxCpus: 4, maxMemGb: 16 },
        lastLogTail: 'Submitted batch job 987654',
        createdAt: '2026-12-27T18:12:00Z',
        updatedAt: '2026-12-27T18:12:00Z',
      };
      jobs = [rec, ...jobs];
      return rec;
    }),
    hpcListJobs: vi.fn(async () => [...jobs]),
    hpcRefreshJob: vi.fn(async (remoteJobId) => {
      jobs = jobs.map((j) =>
        j.remoteJobId === remoteJobId ? { ...j, status: 'COMPLETED', lastLogTail: 'Done ok' } : j,
      );
      return jobs.find((j) => j.remoteJobId === remoteJobId)!;
    }),
    hpcCancelJob: vi.fn(async (remoteJobId) => {
      jobs = jobs.map((j) => (j.remoteJobId === remoteJobId ? { ...j, status: 'CANCELLED' } : j));
      return jobs.find((j) => j.remoteJobId === remoteJobId)!;
    }),
    hpcPullOutputs: vi.fn(async (remoteJobId): Promise<BlindedPullReceipt> => ({
      runId: 'pull_987654',
      projectId: 'default',
      remoteJobId,
      localDir: 'Runs/pull_987654',
      contactSheetPath: 'Runs/pull_987654/contact-sheet.json',
      fileCount: 3,
      blinded: true,
      calibrated: false,
    })),
    companionStatus: vi.fn(async () => ({ ...companion })),
    companionCreatePairing: vi.fn(async (endpointHint) => ({
      pairingUri: `osi-pair://v1?endpoint=${endpointHint}&hostFp=${companion.hostFingerprint}&code=deadbeef01234567`,
      pairingCode: 'deadbeef01234567',
      hostFingerprint: companion.hostFingerprint,
      expiresAt: '2026-12-27T18:30:00Z',
    })),
    companionRevokeDevice: vi.fn(async (deviceId) => {
      companion = {
        ...companion,
        pairedDevices: companion.pairedDevices.filter((d) => d.deviceId !== deviceId),
        enabled: false,
      };
      return { ...companion };
    }),
    forkThreadToOllama: vi.fn(async (srcTid, model) => {
      const forked: ThreadRecord = {
        threadId: 'thr_mc_ollama',
        parentThreadId: srcTid,
        projectId: 'default',
        title: 'Forked Local Ollama',
        mode: 'mission_control',
        provider: 'ollama-local',
        model: model ?? 'qwen2.5:14b',
        acpSessionId: null,
        privacyTier: 'strict_offline',
        isolationKind: 'vault_shared',
        isolationPath: null,
        environmentId: 'local',
        status: 'idle',
        createdAt: '2026-12-27T18:20:00Z',
        updatedAt: '2026-12-27T18:20:00Z',
      };
      threads.unshift(forked);
      details.set(forked.threadId, { thread: forked, messages: [], pendingApprovals: [] });
      return forked;
    }),
    onEvent: (handler) => {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
  };

  return { client, emit, threads, details };
}

function stubRun(runId: string, title: string): HubRun {
  return {
    runId,
    title,
    studioSlug: 'sigcurve',
    source: 'pulled',
    createdAtIso: '2026-12-27T18:00:00Z',
    studyState: 'EXPLORATORY',
    privacyTier: 'summary_only',
    clinicalStrictOffline: false,
    blinded: true,
    blindSeed: 42,
    referenceChecked: false,
    spotCheckIds: null,
    confirmedSpotCheckIds: [],
    qcComplete: false,
    items: [],
    design: null,
    ledgerEvents: [],
    reviews: [],
    palette: 'okabe-ito',
  };
}

describe('Layer 3 Mission Control: DualDiff, HPC/Slurm, Ed25519 Companion & Parallel Threads', () => {
  it('renders Science Diff fold-changes, CALIBRATION LOST guard alert, and unified Code Diff hunks', async () => {
    const { client } = makeMockLayer3Client();
    const runs = [stubRun('run_cand', 'Candidate 4PL'), stubRun('run_base', 'Baseline 4PL')];

    render(
      <DualDiffViewer
        client={client}
        activeThread={null}
        activeProject="liver-study"
        runs={runs}
      />,
    );

    expect(await screen.findByTestId('calibration-lost-alert')).toBeTruthy();
    expect(screen.getByTestId('science-diff-measurements').textContent).toContain('2.00×');
    expect(screen.getByTestId('science-diff-parameters').textContent).toContain('hillSlope');
    expect(screen.getByTestId('science-diff-artifacts').textContent).toContain('Figures/dose_curve.svg');

    // Switch to Code Diff tab
    fireEvent.click(screen.getByTestId('dual-diff-tab-code'));
    expect(await screen.findByTestId('code-diff-file-pipeline/deseq2.R')).toBeTruthy();
    expect(screen.getByTestId('dual-diff-code').textContent).toContain('+alpha <- 0.05');
  });

  it('links hpc-cluster HPC cluster, submits Slurm recipe, polls, pulls blinded outputs, and hard-locks under StrictOffline', async () => {
    const { client } = makeMockLayer3Client();
    const onOutputsPulled = vi.fn();

    const { rerender } = render(
      <HpcClusterPanel
        client={client}
        activeThreadId="thr_1"
        activeProject="liver-study"
        strictOffline={false}
        onOutputsPulled={onOutputsPulled}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('hpc-add-default-preset'));
    });
    expect(await screen.findByTestId('hpc-env-hpc-cluster')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId('hpc-submit-slurm-btn'));
    });
    expect(await screen.findByTestId('hpc-job-rjob_42')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId('hpc-refresh-job-rjob_42'));
    });
    await waitFor(() =>
      expect(screen.getByTestId('hpc-job-rjob_42').textContent).toContain('COMPLETED'),
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('hpc-pull-job-rjob_42'));
    });
    expect(await screen.findByTestId('hpc-pull-receipt')).toBeTruthy();
    expect(screen.getByTestId('hpc-pull-receipt').textContent).toContain('blinded=true');
    expect(screen.getByTestId('hpc-pull-receipt').textContent).toContain('calibrated=false');
    expect(onOutputsPulled).toHaveBeenCalledWith(
      expect.objectContaining({ blinded: true, calibrated: false }),
    );

    // Flip to StrictOffline -> hard-locks all HPC actions
    rerender(
      <HpcClusterPanel
        client={client}
        activeThreadId="thr_1"
        activeProject="liver-study"
        strictOffline={true}
        onOutputsPulled={onOutputsPulled}
      />,
    );
    expect(screen.getByTestId('hpc-offline-lock')).toBeTruthy();
    expect((screen.getByTestId('hpc-submit-slurm-btn') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('hpc-pull-job-rjob_42') as HTMLButtonElement).disabled).toBe(true);
  });

  it('generates Ed25519 pairing challenge, revokes paired devices, and hard-locks under StrictOffline', async () => {
    const { client } = makeMockLayer3Client();

    const { rerender } = render(
      <CompanionInbox client={client} strictOffline={false} />,
    );

    expect(await screen.findByTestId('companion-device-dev_iphone_1')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId('companion-create-pairing'));
    });
    expect(await screen.findByTestId('companion-pairing-challenge')).toBeTruthy();
    expect(screen.getByTestId('companion-pairing-challenge').textContent).toContain('osi-pair://v1?');

    await act(async () => {
      fireEvent.click(screen.getByTestId('companion-revoke-dev_iphone_1'));
    });
    await waitFor(() =>
      expect(screen.queryByTestId('companion-device-dev_iphone_1')).toBeNull(),
    );

    rerender(<CompanionInbox client={client} strictOffline={true} />);
    expect(screen.getByTestId('companion-offline-lock')).toBeTruthy();
    expect((screen.getByTestId('companion-create-pairing') as HTMLButtonElement).disabled).toBe(true);
  });

  it('navigates from LabPartnerDrawer to Mission Control, spawns parallel VaultRun + Worktree threads, and resolves cross-thread Slurm approvals', async () => {
    const { client } = makeMockLayer3Client();
    render(<App platform={fakePlatform()} agentClient={client} navigate={vi.fn()} />);

    // Open Lab Partner Drawer and expand directly into Mission Control
    fireEvent.click(screen.getByTestId('open-lab-partner'));
    expect(await screen.findByTestId('lab-partner-drawer')).toBeTruthy();
    fireEvent.click(screen.getByTestId('expand-mission-control'));

    expect(await screen.findByTestId('mission-control-view')).toBeTruthy();
    expect(screen.queryByTestId('lab-partner-drawer')).toBeNull();

    // Spawn parallel VaultRun assay thread
    await act(async () => {
      fireEvent.click(screen.getByTestId('mc-spawn-vault-run'));
    });
    expect(client.spawnIsolatedThread).toHaveBeenCalledWith(
      expect.objectContaining({ isolationKind: 'vault_run' }),
    );
    expect(await screen.findByTestId('mc-thread-item-thr_iso_1')).toBeTruthy();

    // Spawn child GitWorktree bioinformatics thread
    fireEvent.click(screen.getByTestId('mc-spawn-worktree-toggle'));
    fireEvent.change(screen.getByTestId('mc-worktree-title'), {
      target: { value: 'DESeq2 Sensitivity Analysis' },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('mc-spawn-worktree-submit'));
    });
    expect(client.spawnIsolatedThread).toHaveBeenCalledWith(
      expect.objectContaining({
        isolationKind: 'git_worktree',
        parentThreadId: 'thr_iso_1',
        title: 'DESeq2 Sensitivity Analysis',
      }),
    );
    expect(await screen.findByTestId('mc-thread-item-thr_iso_2')).toBeTruthy();

    // Switch inspector to Unified Approvals tab and approve the pending Slurm resource card
    fireEvent.click(screen.getByTestId('mc-tab-approvals'));
    const slurmCard = await screen.findByTestId('approval-card-apr_slurm_1');
    expect(slurmCard.textContent).toContain('hpc-cluster');
    expect(slurmCard.textContent).toContain('4 CPUs');
    await act(async () => {
      fireEvent.click(screen.getByTestId('approval-approve-apr_slurm_1'));
    });
    expect(client.resolveApproval).toHaveBeenCalledWith('apr_slurm_1', true);
  });
});
