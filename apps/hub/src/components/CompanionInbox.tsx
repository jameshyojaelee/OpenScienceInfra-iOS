import { useCallback, useEffect, useState } from 'react';
import {
  KeyRound,
  Lock,
  QrCode,
  ShieldCheck,
  Smartphone,
  Trash2,
} from 'lucide-react';
import type {
  AgentClient,
  CompanionStatus,
  PairingChallenge,
  PendingApprovalRecord,
} from '../lib/agent';
import { ApprovalCard } from './ApprovalCard';

export interface CompanionInboxProps {
  client: AgentClient;
  strictOffline: boolean;
  pendingApprovals?: readonly PendingApprovalRecord[];
  onResolveApproval?: (approvalId: string, approved: boolean) => Promise<void> | void;
}

export function CompanionInbox({
  client,
  strictOffline,
  pendingApprovals = [],
  onResolveApproval,
}: CompanionInboxProps) {
  const [status, setStatus] = useState<CompanionStatus | null>(null);
  const [endpointHint, setEndpointHint] = useState('https://osi-hub.tailnet.ts.net');
  const [challenge, setChallenge] = useState<PairingChallenge | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const next = await client.companionStatus();
      setStatus(next);
    } catch {
      /* ignore preview fallback */
    }
  }, [client]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus, strictOffline]);

  const locked = strictOffline || Boolean(status?.blockedByStrictOffline);

  const handleCreatePairing = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const created = await client.companionCreatePairing(endpointHint.trim());
      setChallenge(created);
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create pairing challenge.');
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (deviceId: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await client.companionRevokeDevice(deviceId);
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke companion device.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      data-testid="companion-inbox"
      aria-label="Ed25519 Mobile Companion Approvals"
      className="space-y-4"
    >
      {locked && (
        <div
          role="alert"
          data-testid="companion-offline-lock"
          className="flex items-start gap-2 rounded-2xl border border-amber-300/45 bg-amber-300/10 p-3 text-[12px] text-amber-100"
        >
          <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            Strict Offline Mode disables Mobile Companion pairing and rejects all remote Ed25519 approval signatures.
          </span>
        </div>
      )}

      {/* Host Key Identity */}
      <div className="rounded-xl border border-white/[0.08] bg-black/35 p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase text-subtle">
            <KeyRound className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
            Desktop Ed25519 Identity
          </span>
          <span
            data-testid="companion-enabled-badge"
            className={`rounded-full border px-2 py-0.5 font-mono text-[10px] uppercase ${
              status?.enabled && !locked
                ? 'border-emerald-400/40 bg-emerald-400/15 text-emerald-200'
                : 'border-white/[0.1] bg-white/[0.04] text-muted'
            }`}
          >
            {locked ? 'Blocked Offline' : status?.enabled ? 'Paired' : 'Opt-In Off'}
          </span>
        </div>
        <p className="mt-1.5 font-mono text-[11.5px] text-ink">
          Host Fingerprint: <span className="text-white">{status?.hostFingerprint ?? '—'}</span>
        </p>
        <p className="mt-1 text-[11.5px] text-muted">
          Mobile Companion only sees opaque approval summaries and sends Ed25519-signed Approve/Deny tokens. Raw Vault files and pixels never leave this Mac.
        </p>
      </div>

      {/* Create Single-Use Pairing Challenge */}
      <form
        onSubmit={(e) => void handleCreatePairing(e)}
        className="space-y-2 rounded-xl border border-white/[0.08] bg-black/35 p-3"
      >
        <label className="block">
          <span className="font-mono text-[10.5px] uppercase text-muted">
            LAN / Tailscale Endpoint Hint
          </span>
          <input
            type="text"
            data-testid="companion-endpoint-input"
            disabled={locked}
            value={endpointHint}
            onChange={(e) => setEndpointHint(e.target.value)}
            className="mt-1 w-full rounded-xl border border-white/[0.1] bg-black/50 px-2.5 py-1.5 font-mono text-[11.5px] text-ink disabled:opacity-45"
          />
        </label>
        <button
          type="submit"
          data-testid="companion-create-pairing"
          disabled={busy || locked || !endpointHint.trim()}
          className="press-scale inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-white px-3 text-[12.5px] font-semibold text-obsidian disabled:opacity-40"
        >
          <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
          Generate 10-Min Pairing Code
        </button>
      </form>

      {challenge && !locked && (
        <div
          data-testid="companion-pairing-challenge"
          className="space-y-1.5 rounded-xl border border-sky-300/35 bg-sky-300/[0.08] p-3 font-mono text-[11px]"
        >
          <p className="font-semibold text-sky-100">Single-Use Pairing URI (expires {challenge.expiresAt})</p>
          <p className="break-all rounded-lg bg-black/50 p-2 text-[10.5px] text-white">
            {challenge.pairingUri}
          </p>
          <p className="text-subtle">
            Code: <span className="text-white">{challenge.pairingCode}</span>
          </p>
        </div>
      )}

      {error && (
        <p
          role="alert"
          data-testid="companion-error"
          className="rounded-xl border border-rose-400/35 bg-rose-400/10 p-2.5 text-[12px] text-rose-200"
        >
          {error}
        </p>
      )}

      {/* Paired Devices */}
      <div className="space-y-2">
        <h3 className="flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase text-subtle">
          <Smartphone className="h-3.5 w-3.5 text-sky-300" aria-hidden="true" />
          Paired Mobile Devices ({status?.pairedDevices.length ?? 0})
        </h3>
        {!status || status.pairedDevices.length === 0 ? (
          <p className="text-[12px] text-muted">No iPhone or iPad companion paired.</p>
        ) : (
          <div className="space-y-1.5">
            {status.pairedDevices.map((dev) => (
              <div
                key={dev.deviceId}
                data-testid={`companion-device-${dev.deviceId}`}
                className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-black/40 px-3 py-2"
              >
                <div className="min-w-0">
                  <p className="truncate text-[12.5px] font-semibold text-white">
                    {dev.deviceName}
                  </p>
                  <p className="truncate font-mono text-[10.5px] text-muted">
                    key {dev.publicKeyHex.slice(0, 16)}… · paired {dev.pairedAt.slice(0, 10)}
                  </p>
                </div>
                <button
                  type="button"
                  data-testid={`companion-revoke-${dev.deviceId}`}
                  disabled={busy}
                  onClick={() => void handleRevoke(dev.deviceId)}
                  aria-label={`Revoke ${dev.deviceName}`}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-rose-400/30 bg-rose-400/10 px-2 text-[11px] text-rose-200 hover:bg-rose-400/20 disabled:opacity-40"
                >
                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                  Revoke
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Pending Summary-Only Remote Approval Inbox */}
      {pendingApprovals.length > 0 && onResolveApproval && (
        <div className="space-y-2 border-t border-white/[0.08] pt-3">
          <h3 className="flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase text-subtle">
            <ShieldCheck className="h-3.5 w-3.5 text-amber-300" aria-hidden="true" />
            Pending Approvals ({pendingApprovals.length})
          </h3>
          {pendingApprovals.map((apr) => (
            <ApprovalCard
              key={apr.approvalId}
              approval={apr}
              onResolve={onResolveApproval}
            />
          ))}
        </div>
      )}
    </section>
  );
}
