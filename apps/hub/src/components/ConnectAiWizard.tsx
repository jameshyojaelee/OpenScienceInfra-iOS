import { useEffect, useId, useState } from 'react';
import { Check, Download, Globe, Lightbulb, Lock, Monitor, Plug, ShieldCheck, Terminal, X } from 'lucide-react';
import type { ClientStatusInfo } from '../lib/platform';
import { buildChatSummary, parseAiSuggestion, type AiSuggestion } from '../lib/recipeShare';
import { REAPPLY_SCOPES, type HubRun, type PrivacyTier } from '../lib/runs';
import { CopyButton } from './RecipeShareDrawer';

/** The tools `openscienceinfra mcp --stdio` must list (`REQUIRED_META_TOOLS` in osi-cli). */
export const META_MCP_TOOLS = ['osi_inspect', 'osi_find', 'osi_run', 'osi_act', 'osi_job', 'osi_vault', 'osi_open_gui', 'osi_install'] as const;

/** Names accepted by `openscienceinfra connect --target`. */
export type ConnectTarget =
  | 'claude-desktop'
  | 't3-code'
  | 'chatgpt'
  | 'codex'
  | 'claude-code'
  | 'cursor'
  | 'vscode'
  | 'gemini-cli'
  | 'antigravity';

/** The parts of `openscienceinfra connect --json` shown here. */
export interface ConnectReport {
  ok: boolean;
  targets: Array<{ target: string; configPath: string; backupPath: string | null; written: boolean; permissionsOctal: string | null }>;
  handshake: { executed: boolean; verified: boolean; toolsCount: number; toolNames: string[]; strayStdoutCount: number };
}

const AGENT_CLIENTS: ReadonlyArray<{ target: ConnectTarget; label: string; configPath: string }> = [
  { target: 't3-code', label: 'T3 Code', configPath: '~/.t3/userdata/settings.json' },
  { target: 'chatgpt', label: 'ChatGPT Desktop', configPath: '~/Library/Application Support/ChatGPT/mcp.json' },
  { target: 'codex', label: 'Codex', configPath: '~/.codex/config.toml' },
  { target: 'claude-code', label: 'Claude Code', configPath: '~/.claude.json' },
  { target: 'cursor', label: 'Cursor', configPath: '~/.cursor/mcp.json' },
  { target: 'vscode', label: 'VS Code', configPath: '~/Library/Application Support/Code/User/mcp.json' },
  { target: 'gemini-cli', label: 'Gemini CLI', configPath: '~/.gemini/settings.json' },
  { target: 'antigravity', label: 'Antigravity', configPath: '~/.gemini/antigravity/mcp_config.json' },
];

/** The entry that `connect` adds. Everything else in the file is kept. */
export function configPreview(target: ConnectTarget, privacyTier: PrivacyTier): string {
  const args = ['mcp', '--stdio', '--vault', '~/OSI-Vault', '--privacy', privacyTier];
  const env = { OSI_VAULT_ROOT: '~/OSI-Vault', OSI_PRIVACY_TIER: privacyTier };
  if (target === 'codex') {
    return [
      '[mcp_servers.openscienceinfra]',
      'command = "openscienceinfra"',
      `args = [${args.map((a) => JSON.stringify(a)).join(', ')}]`,
      '',
      '[mcp_servers.openscienceinfra.env]',
      ...Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`),
    ].join('\n');
  }
  if (target === 'vscode') {
    return JSON.stringify(
      { servers: { openscienceinfra: { type: 'stdio', command: 'openscienceinfra', args, env } } },
      null,
      2,
    );
  }
  return JSON.stringify({ mcpServers: { openscienceinfra: { command: 'openscienceinfra', args, env } } }, null, 2);
}

/** Only HTTPS download links without embedded credentials are permitted for `.mcpb` bundles. */
export function sanitizeMcpbUrl(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/** Exact eight tools listed by a server that really answered, with zero extra/rogue tools and clean output. */
export function isHandshakeProven(report: ConnectReport | null): boolean {
  const h = report?.handshake;
  if (!report?.ok || !h?.executed || !h.verified || h.strayStdoutCount !== 0) return false;
  if (!Array.isArray(h.toolNames)) return false;
  if (h.toolsCount !== META_MCP_TOOLS.length || h.toolNames.length !== META_MCP_TOOLS.length) return false;
  if (new Set(h.toolNames).size !== META_MCP_TOOLS.length) return false;
  return META_MCP_TOOLS.every((t) => h.toolNames.includes(t));
}

export interface ConnectAiWizardProps {
  /** Run used for the chat summary. Without it, the browser-chat option explains what to do. */
  run?: HubRun | null;
  privacyTier?: PrivacyTier;
  /** Live inspection status for installed AI clients (desktop host). */
  clientStatuses?: readonly ClientStatusInfo[];
  /** Host: runs `openscienceinfra connect --target <target>` and returns its report. */
  onConnect?: (target: ConnectTarget) => Promise<ConnectReport>;
  /** Host: opens the bundled `.mcpb` in Claude Desktop. */
  onInstallMcpb?: () => Promise<void>;
  /** Where the signed `.mcpb` can be downloaded, if published. */
  mcpbUrl?: string;
  /** Opens the suggestion for a person to check. Nothing is applied from the chat itself. */
  onReviewSuggestion?: (suggestion: Exclude<AiSuggestion, { kind: 'note' }>) => void;
  onClose?: () => void;
}

type Where = 'claude-desktop' | 'agent' | 'browser';

const PLACES: ReadonlyArray<{ id: Where; label: string; detail: string; icon: typeof Monitor }> = [
  { id: 'claude-desktop', label: 'Claude Desktop', detail: 'One bundle to install', icon: Monitor },
  { id: 'agent', label: 'Desktop Coding & Agent Clients', detail: 'T3 Code, Codex, Claude Code, Cursor, VS Code, Gemini CLI, Antigravity', icon: Terminal },
  { id: 'browser', label: 'Browser Chat', detail: 'Claude.ai, ChatGPT or Gemini, by copy and paste', icon: Globe },
];

const PRIMARY = 'press-scale inline-flex min-h-11 w-fit items-center justify-center gap-2 rounded-xl bg-white px-4 text-[13.5px] font-semibold text-obsidian disabled:opacity-45';

function Command({ target }: { target: ConnectTarget }) {
  const command = `openscienceinfra connect --target ${target}`;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <code data-testid="connect-command" className="rounded-lg border border-white/[0.1] bg-black/40 px-3 py-2 font-mono text-[12.5px] text-ink">{command}</code>
      <CopyButton text={command} label="Copy command" />
    </div>
  );
}

function HandshakeProof({ report }: { report: ConnectReport | null }) {
  const proven = isHandshakeProven(report);
  const listed = report?.handshake.executed ? report.handshake.toolNames : [];
  return (
    <section data-testid="handshake-proof" data-verified={proven} aria-label="Connection check" className="rounded-xl border border-white/[0.1] bg-black/30 p-4">
      <h4 role="status" className={`flex items-center gap-2 text-[13.5px] font-semibold ${proven ? 'text-emerald-300' : report ? 'text-rose-300' : 'text-subtle'}`}>
        {proven ? <ShieldCheck className="h-4 w-4" aria-hidden="true" /> : <Plug className="h-4 w-4" aria-hidden="true" />}
        {proven
          ? 'Live MCP handshake passed: 8 of 8 tools verified'
          : report
            ? `Handshake not proven: ${META_MCP_TOOLS.filter((t) => listed.includes(t)).length} of 8 tools answered`
            : 'Not checked yet. These 8 tools must answer:'}
      </h4>
      <ul className="mt-2.5 grid grid-cols-2 gap-1.5 font-mono text-[12px] sm:grid-cols-4">
        {META_MCP_TOOLS.map((tool) => {
          const ok = listed.includes(tool);
          return (
            <li key={tool} data-testid={`tool-${tool}`} data-ok={ok} className={`flex items-center gap-1.5 ${ok ? 'text-ink' : 'text-muted'}`}>
              {ok ? <Check className="h-3.5 w-3.5 text-emerald-300" aria-label="answered" /> : <span aria-label="not checked" role="img" className="h-1.5 w-1.5 rounded-full bg-white/25" />}
              {tool}
            </li>
          );
        })}
      </ul>
      {report?.targets.map((t) => (
        <p key={t.target} className="mt-2 text-[12.5px] text-muted">
          {t.written ? `Saved ${t.configPath}` : `Not written: ${t.configPath}`}
          {t.permissionsOctal && ` (permissions ${t.permissionsOctal})`}
          {t.backupPath && `. Backup: ${t.backupPath}`}
        </p>
      ))}
    </section>
  );
}

function BrowserChat({
  run,
  strictOfflineLocked,
  onReviewSuggestion,
}: Pick<ConnectAiWizardProps, 'run' | 'onReviewSuggestion'> & { strictOfflineLocked: boolean }) {
  const [pasted, setPasted] = useState('');
  const [result, setResult] = useState<{ suggestion: AiSuggestion | null; error: string | null }>({ suggestion: null, error: null });
  useEffect(() => setResult({ suggestion: null, error: null }), [run]);
  if (!run && strictOfflineLocked) {
    return (
      <p role="alert" data-testid="chat-blocked" className="flex items-start gap-2 rounded-xl border border-amber-300/40 bg-amber-300/10 p-3 text-[13.5px] text-amber-100">
        <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        Strict Offline Mode is active. Nothing can be copied to a browser chat.
      </p>
    );
  }
  if (!run) return <p data-testid="chat-no-run" className="text-[13.5px] text-subtle">Open a run first, then come back here to copy its summary.</p>;

  let summary = '';
  try {
    if (strictOfflineLocked) {
      throw new Error('This run is strictly offline. Nothing from it can be copied to a chat.');
    }
    summary = buildChatSummary(run);
  } catch (e) {
    return (
      <p role="alert" data-testid="chat-blocked" className="flex items-start gap-2 rounded-xl border border-amber-300/40 bg-amber-300/10 p-3 text-[13.5px] text-amber-100">
        <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        {e instanceof Error ? e.message : 'This run cannot be copied to a chat.'}
      </p>
    );
  }
  const { suggestion, error } = result;
  const parse = () => {
    try {
      setResult({ suggestion: parseAiSuggestion(pasted, run), error: null });
    } catch (e) {
      setResult({ suggestion: null, error: e instanceof Error ? e.message : 'This answer could not be read.' });
    }
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <h4 className="text-[14px] font-semibold text-white">Copy Summary for Chat</h4>
        <p className="text-[13px] text-muted">This is everything that is copied. It has numbers and QC flags, and no images, file names or raw data.</p>
        <pre data-testid="chat-summary" aria-label="Summary for chat" tabIndex={0} className="max-h-56 overflow-auto rounded-xl border border-white/[0.08] bg-black/40 p-3 font-mono text-[11.5px] whitespace-pre text-subtle">{summary}</pre>
        <div><CopyButton text={summary} label="Copy Summary for Chat" testId="copy-chat-summary" /></div>
      </div>
      <div className="flex flex-col gap-2">
        <label htmlFor="ai-paste" className="text-[14px] font-semibold text-white">Paste AI Suggestion</label>
        <textarea
          id="ai-paste"
          data-testid="ai-paste"
          rows={5}
          value={pasted}
          onChange={(e) => {
            setPasted(e.target.value);
            setResult({ suggestion: null, error: null });
          }}
          className="rounded-xl border border-white/[0.12] bg-black/40 p-3 font-mono text-[12px] text-ink"
        />
        <button type="button" data-testid="parse-suggestion" disabled={pasted.trim() === ''} onClick={parse} className={PRIMARY}>Preview suggestion</button>
        {error && <p role="alert" className="text-[13px] text-rose-300">{error}</p>}
        {suggestion && (
          <section data-testid="suggestion-card" data-kind={suggestion.kind} aria-label="AI suggestion" className="flex flex-col gap-2 rounded-2xl border border-sky-300/35 bg-sky-300/[0.07] p-4">
            <h5 className="flex items-center gap-2 text-[14px] font-semibold text-white">
              <Lightbulb className="h-4 w-4 text-sky-300" aria-hidden="true" />
              {suggestion.kind === 'change_settings' ? `Change settings on ${suggestion.sampleLabel}` : suggestion.kind === 'review_sample' ? `Look again at ${suggestion.sampleLabel}` : 'Note from the AI'}
            </h5>
            {suggestion.kind === 'change_settings' && (
              <>
                <ul className="font-mono text-[12.5px] text-ink">
                  {Object.entries(suggestion.params).map(([key, value]) => <li key={key}>{key}: {value}</li>)}
                </ul>
                <p className="text-[13px] text-subtle">{REAPPLY_SCOPES.find((s) => s.scope === suggestion.scope)?.label}: {suggestion.impact}</p>
              </>
            )}
            <p className="text-[13px] whitespace-pre-wrap text-subtle">{suggestion.reason}</p>
            {suggestion.kind !== 'note' && onReviewSuggestion && (
              <button type="button" data-testid="review-suggestion" onClick={() => onReviewSuggestion(suggestion)} className={PRIMARY}>Check it in the contact sheet</button>
            )}
            <p className="text-[12.5px] text-muted">Nothing has changed yet. You decide.</p>
          </section>
        )}
      </div>
    </div>
  );
}

/** "Connect Your AI": pick the client, then install, connect, or copy and paste. */
export function ConnectAiWizard({ run = null, privacyTier = 'summary_only', clientStatuses = [], onConnect, onInstallMcpb, mcpbUrl, onReviewSuggestion, onClose }: ConnectAiWizardProps) {
  const [where, setWhere] = useState<Where | null>(null);
  const [client, setClient] = useState<ConnectTarget>('t3-code');
  const [report, setReport] = useState<{ target: ConnectTarget; value: ConnectReport } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const titleId = useId();
  const target: ConnectTarget = where === 'claude-desktop' ? 'claude-desktop' : client;
  const picked = AGENT_CLIENTS.find((c) => c.target === client)!;
  const statusFor = (t: ConnectTarget) => clientStatuses.find((s) => s.target === t) ?? null;
  const pickedStatus = statusFor(client);
  const shown = report?.target === target ? report.value : null;
  const safeMcpbHref = sanitizeMcpbUrl(mcpbUrl);
  const effectiveStrictOffline =
    privacyTier === 'strict_offline' || Boolean(run?.clinicalStrictOffline) || run?.privacyTier === 'strict_offline';
  const displayTier: PrivacyTier = effectiveStrictOffline ? 'strict_offline' : privacyTier;

  const act = async (work: () => Promise<string | null>, failed: string) => {
    setBusy(true);
    setMessage(null);
    try {
      const done = await work();
      if (done) setMessage({ ok: true, text: done });
    } catch {
      setMessage({ ok: false, text: failed });
    } finally {
      setBusy(false);
    }
  };
  const connect = () => {
    if (!onConnect || effectiveStrictOffline) return;
    setReport(null);
    void act(async () => {
      const value = await onConnect(target);
      setReport({ target, value });
      return null;
    }, 'The connection could not be set up. Run openscienceinfra doctor to see why.');
  };

  return (
    <section aria-labelledby={titleId} data-testid="connect-ai-wizard" className="glass flex flex-col gap-5 rounded-[22px] bg-[#0b0d12]/95 p-5 sm:p-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 id={titleId} className="text-[19px] font-semibold tracking-[-0.02em] text-white">Connect AI</h2>
          <p data-testid="privacy-banner" className="mt-1 flex flex-wrap items-center gap-2 text-[12.5px] text-muted">
            <span>
              Raw files stay on device{effectiveStrictOffline ? ' · strict_offline active' : ' · only approved results shared'}
            </span>
            <span data-testid="privacy-pill" className="rounded-full border border-white/[0.1] bg-white/[0.04] px-2 py-0.5 font-mono text-[10.5px] text-subtle">
              {displayTier}
            </span>
          </p>
        </div>
        {onClose && (
          <button type="button" onClick={onClose} aria-label="Close" className="press-scale inline-flex h-9 w-9 items-center justify-center rounded-full text-muted hover:bg-white/[0.06] hover:text-white">
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      <div role="group" aria-label="Choose AI client" className="grid gap-2.5 sm:grid-cols-3">
        {PLACES.map(({ id, label, detail, icon: Icon }) => (
          <button
            key={id}
            type="button"
            data-testid={`ai-${id}`}
            aria-pressed={where === id}
            onClick={() => {
              setWhere(id);
              setMessage(null);
            }}
            className={`press-scale flex flex-col items-start gap-1.5 rounded-2xl border p-4 text-left transition ${
              where === id ? 'border-white/30 bg-white/[0.08]' : 'border-white/[0.08] bg-white/[0.02] hover:border-white/20'
            }`}
          >
            <Icon className="h-4 w-4 text-subtle" aria-hidden="true" />
            <span className="text-[13.5px] font-semibold text-white">{label}</span>
            <span className="text-[12px] text-muted">{detail}</span>
          </button>
        ))}
      </div>

      {where === 'claude-desktop' && (
        <div data-testid="panel-claude-desktop" className="glass flex flex-col gap-3 rounded-2xl p-5">
          {effectiveStrictOffline ? (
            <p role="alert" data-testid="strict-offline-ai-lock" className="flex items-start gap-2 rounded-xl border border-amber-300/40 bg-amber-300/10 p-3 text-[13.5px] text-amber-100">
              <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              Strict Offline Mode is active. Cloud AI bundle installation and external MCP connections are locked while clinical or strict-offline data is open.
            </p>
          ) : (
            <>
              <h3 className="text-[15px] font-semibold text-white">Install the bundle (.mcpb)</h3>
              <p className="text-[13.5px] text-subtle">Claude Desktop opens it and asks you to confirm. It uses {displayTier} and ~/OSI-Vault.</p>
              {onInstallMcpb ? (
                <button type="button" data-testid="install-mcpb" disabled={busy} onClick={() => void act(async () => { await onInstallMcpb(); return 'Bundle opened. Confirm it in Claude Desktop.'; }, 'The bundle could not be opened.')} className={PRIMARY}>
                  <Download className="h-4 w-4" aria-hidden="true" />
                  Install in Claude Desktop
                </button>
              ) : safeMcpbHref ? (
                <a data-testid="install-mcpb" href={safeMcpbHref} download rel="noopener noreferrer" className={PRIMARY}>
                  <Download className="h-4 w-4" aria-hidden="true" />
                  Download for Claude Desktop
                </a>
              ) : (
                <>
                  <p className="text-[13px] text-muted">The bundle is part of the desktop app. In a terminal, this does the same:</p>
                  <Command target="claude-desktop" />
                </>
              )}
              {onConnect && (
                <>
                  <button type="button" data-testid="run-handshake" disabled={busy} onClick={connect} className={PRIMARY}>{busy ? 'Checking' : 'Set up and check'}</button>
                  <HandshakeProof report={shown} />
                </>
              )}
            </>
          )}
        </div>
      )}

      {where === 'agent' && (
        <div data-testid="panel-agent" className="glass flex flex-col gap-3 rounded-2xl p-5">
          {effectiveStrictOffline ? (
            <p role="alert" data-testid="strict-offline-ai-lock" className="flex items-start gap-2 rounded-xl border border-amber-300/40 bg-amber-300/10 p-3 text-[13.5px] text-amber-100">
              <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              Strict Offline Mode is active. External AI agent wiring is locked while clinical or strict-offline data is open.
            </p>
          ) : (
            <>
              <div role="group" aria-label="Client" className="flex flex-wrap gap-2">
                {AGENT_CLIENTS.map((c) => {
                  const st = statusFor(c.target);
                  return (
                    <button
                      key={c.target}
                      type="button"
                      data-testid={`client-${c.target}`}
                      data-configured={st ? String(st.configured) : undefined}
                      aria-pressed={client === c.target}
                      disabled={busy}
                      onClick={() => {
                        setClient(c.target);
                        setMessage(null);
                      }}
                      className={`press-scale inline-flex min-h-11 items-center gap-2 rounded-xl border px-3.5 text-[13.5px] font-medium ${client === c.target ? 'border-sky-300/60 bg-sky-300/10 text-white' : 'border-white/[0.1] text-subtle hover:border-white/25'}`}
                    >
                      {st?.configured && (
                        <span
                          aria-label="Configured"
                          className={`h-2 w-2 rounded-full ${st.permissionsSecure ? 'bg-emerald-400' : 'bg-amber-400'}`}
                        />
                      )}
                      <span>{c.label}</span>
                    </button>
                  );
                })}
              </div>
              <h3 className="mt-1 text-[14px] font-semibold text-white">What is added for {picked.label}</h3>
              <p className="text-[13px] text-muted">
                File: <code className="font-mono text-[12px] text-subtle">{pickedStatus?.configPath || picked.configPath}</code>{client === 'chatgpt' && ' (on macOS)'}. Only this entry is added. Your other servers and settings stay. The old file is backed up first. The new one is written in one step, with 0600 permissions, so only you can read it.
              </p>
              {pickedStatus && pickedStatus.issues.length > 0 && (
                <p role="alert" data-testid="client-status-issues" className="rounded-xl border border-amber-300/35 bg-amber-300/10 p-3 text-[12.5px] text-amber-100">
                  {pickedStatus.issues.join(' · ')}
                </p>
              )}
              <pre data-testid="config-preview" aria-label={`Settings added for ${picked.label}`} tabIndex={0} className="overflow-auto rounded-xl border border-white/[0.08] bg-black/40 p-3 font-mono text-[12px] text-subtle">{configPreview(client, displayTier)}</pre>
              {onConnect ? (
                <button type="button" data-testid="run-handshake" disabled={busy} onClick={connect} className={PRIMARY}>
                  <Plug className="h-4 w-4" aria-hidden="true" />
                  {busy ? 'Connecting' : `Connect ${picked.label}`}
                </button>
              ) : (
                <>
                  <p className="text-[13px] text-muted">This page cannot change files on your computer. Run this in a terminal. It also does the check below.</p>
                  <Command target={client} />
                </>
              )}
              <HandshakeProof report={shown} />
            </>
          )}
        </div>
      )}

      {where === 'browser' && (
        <div data-testid="panel-browser" className="glass rounded-2xl p-5">
          <BrowserChat run={run} strictOfflineLocked={effectiveStrictOffline} onReviewSuggestion={onReviewSuggestion} />
        </div>
      )}

      {message && <p role={message.ok ? 'status' : 'alert'} className={`text-[13.5px] ${message.ok ? 'text-emerald-300' : 'text-rose-300'}`}>{message.text}</p>}
    </section>
  );
}
