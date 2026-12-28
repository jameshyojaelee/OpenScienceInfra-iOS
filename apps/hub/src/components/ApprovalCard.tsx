import { useState } from 'react';
import { Check, FlaskConical, Image, ShieldAlert, Terminal, X } from 'lucide-react';
import type { PendingApprovalRecord } from '../lib/agent';

export interface ApprovalCardProps {
  approval: PendingApprovalRecord;
  onResolve: (approvalId: string, approved: boolean) => Promise<void> | void;
}

const KIND_META: Record<string, { label: string; icon: typeof ShieldAlert; tone: string }> = {
  osi_act_plan: {
    label: 'OSI Action Plan',
    icon: ShieldAlert,
    tone: 'border-amber-300/40 bg-amber-300/[0.07]',
  },
  thumbnail_egress: {
    label: 'Thumbnail Egress Gate',
    icon: Image,
    tone: 'border-sky-300/40 bg-sky-300/[0.07]',
  },
  design_confirm: {
    label: 'Study Design Confirmation',
    icon: FlaskConical,
    tone: 'border-violet-300/40 bg-violet-300/[0.07]',
  },
  acp_permission: {
    label: 'Agent Permission',
    icon: Terminal,
    tone: 'border-amber-300/35 bg-amber-300/[0.06]',
  },
  slurm_submit: {
    label: 'SLURM Resource Approval',
    icon: Terminal,
    tone: 'border-emerald-300/40 bg-emerald-300/[0.07]',
  },
};

export function ApprovalCard({ approval, onResolve }: ApprovalCardProps) {
  const [busy, setBusy] = useState(false);
  const meta = KIND_META[approval.kind] ?? KIND_META.acp_permission!;
  const Icon = meta.icon;
  const payload = approval.payload ?? {};
  const isPending = approval.status === 'pending';

  const decide = async (approved: boolean) => {
    setBusy(true);
    try {
      await onResolve(approval.approvalId, approved);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      data-testid={`approval-card-${approval.approvalId}`}
      data-kind={approval.kind}
      data-status={approval.status}
      aria-label={`${meta.label}: ${approval.summary}`}
      className={`rounded-2xl border p-4 ${meta.tone}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <Icon className="h-4 w-4 shrink-0 text-amber-200" aria-hidden="true" />
          <span className="font-mono text-[11px] font-semibold uppercase tracking-wide text-amber-100">
            {meta.label}
          </span>
        </div>
        <span className="rounded-full border border-white/[0.12] bg-black/30 px-2 py-0.5 font-mono text-[10.5px] uppercase text-subtle">
          {approval.status}
        </span>
      </div>

      <p className="mt-2 text-[13.5px] font-semibold text-white">{approval.summary}</p>

      <dl className="mt-2.5 space-y-1 rounded-xl border border-white/[0.08] bg-black/35 p-2.5 font-mono text-[11.5px]">
        {typeof payload.app === 'string' && typeof payload.tool === 'string' && (
          <div className="flex justify-between gap-2">
            <dt className="text-muted">Tool</dt>
            <dd className="text-ink">{payload.app}.{payload.tool}</dd>
          </div>
        )}
        {typeof payload.planId === 'string' && (
          <div className="flex justify-between gap-2">
            <dt className="text-muted">Plan ID</dt>
            <dd className="truncate text-subtle">{payload.planId}</dd>
          </div>
        )}
        {typeof payload.argsSha256 === 'string' && (
          <div className="flex justify-between gap-2">
            <dt className="text-muted">Args SHA-256</dt>
            <dd className="truncate text-subtle">{payload.argsSha256.slice(0, 16)}…</dd>
          </div>
        )}
        {typeof payload.relativePath === 'string' && (
          <div className="flex justify-between gap-2">
            <dt className="text-muted">Vault Path</dt>
            <dd className="truncate text-ink">{payload.relativePath}</dd>
          </div>
        )}
        {typeof payload.biologicalN === 'number' && (
          <div className="flex justify-between gap-2">
            <dt className="text-muted">Biological n</dt>
            <dd className="text-white">{payload.biologicalN}</dd>
          </div>
        )}
        {typeof payload.sshAlias === 'string' && (
          <div className="flex justify-between gap-2">
            <dt className="text-muted">Cluster</dt>
            <dd className="text-ink">
              {payload.sshAlias}
              {typeof payload.partition === 'string' && payload.partition ? ` · ${payload.partition}` : ''}
            </dd>
          </div>
        )}
        {typeof payload.maxCpus === 'number' && (
          <div className="flex justify-between gap-2">
            <dt className="text-muted">Resources</dt>
            <dd className="text-white">
              {payload.maxCpus} CPUs · {typeof payload.maxMemGb === 'number' ? `${payload.maxMemGb} GB` : '—'} ·{' '}
              {typeof payload.maxTimeMin === 'number' ? `${payload.maxTimeMin} min` : '—'}
            </dd>
          </div>
        )}
        {typeof payload.scriptSha256 === 'string' && (
          <div className="flex justify-between gap-2">
            <dt className="text-muted">Script SHA-256</dt>
            <dd className="truncate text-subtle">{payload.scriptSha256.slice(0, 16)}…</dd>
          </div>
        )}
      </dl>

      {isPending && (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            data-testid={`approval-deny-${approval.approvalId}`}
            disabled={busy}
            onClick={() => void decide(false)}
            className="press-scale inline-flex min-h-9 items-center gap-1.5 rounded-xl border border-white/[0.14] bg-black/30 px-3 text-[12.5px] font-medium text-subtle hover:text-white disabled:opacity-45"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            Deny
          </button>
          <button
            type="button"
            data-testid={`approval-approve-${approval.approvalId}`}
            disabled={busy}
            onClick={() => void decide(true)}
            className="press-scale inline-flex min-h-9 items-center gap-1.5 rounded-xl bg-white px-3.5 text-[12.5px] font-semibold text-obsidian disabled:opacity-45"
          >
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
            Approve Once
          </button>
        </div>
      )}
    </section>
  );
}
