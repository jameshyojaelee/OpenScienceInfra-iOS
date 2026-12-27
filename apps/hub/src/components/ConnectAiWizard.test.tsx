import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { SAMPLE_RECENT_RUNS, sampleLabel } from '../lib/runs';
import { ConnectAiWizard, META_MCP_TOOLS, configPreview, isHandshakeProven, type ConnectReport } from './ConnectAiWizard';

const flow = SAMPLE_RECENT_RUNS[0]!;
const histology = SAMPLE_RECENT_RUNS[1]!;

const report = (over: Partial<ConnectReport['handshake']> = {}): ConnectReport => ({
  ok: true,
  targets: [{ target: 'codex', configPath: '/h/.codex/config.toml', backupPath: '/h/.codex/config.toml.bak.1', written: true, permissionsOctal: '0600' }],
  handshake: { executed: true, verified: true, toolsCount: 8, toolNames: [...META_MCP_TOOLS], strayStdoutCount: 0, ...over },
});

const click = async (testId: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(testId));
  });
};

const writeText = vi.fn(async (_text: string) => {});
beforeEach(() => {
  writeText.mockReset();
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});

describe('ConnectAiWizard', () => {
  it('always shows the privacy banner and tier', async () => {
    render(<ConnectAiWizard />);
    for (const id of [null, 'ai-claude-desktop', 'ai-agent', 'ai-browser']) {
      if (id) await click(id);
      expect(screen.getByTestId('privacy-banner').textContent).toContain('Raw files stay on device');
      expect(screen.getByTestId('privacy-pill').textContent).toBe('summary_only');
    }
  });

  it('installs or downloads the bundle, or gives the command when neither is possible', async () => {
    const onInstallMcpb = vi.fn(async () => {});
    const { rerender } = render(<ConnectAiWizard onInstallMcpb={onInstallMcpb} />);
    await click('ai-claude-desktop');
    await click('install-mcpb');
    expect(onInstallMcpb).toHaveBeenCalledOnce();
    expect(screen.getByText('Bundle opened. Confirm it in Claude Desktop.')).toBeTruthy();
    rerender(<ConnectAiWizard mcpbUrl="https://example.org/osi.mcpb" />);
    expect(screen.getByTestId('install-mcpb').getAttribute('href')).toBe('https://example.org/osi.mcpb');
    rerender(<ConnectAiWizard />);
    expect(screen.queryByTestId('install-mcpb')).toBeNull();
    expect(screen.getByTestId('connect-command').textContent).toBe('openscienceinfra connect --target claude-desktop');
  });

  it('previews the entry each client gets', async () => {
    render(
      <ConnectAiWizard
        clientStatuses={[
          {
            target: 't3-code',
            configPath: '/h/.t3/userdata/settings.json',
            exists: true,
            isSymlink: false,
            symlinkInAncestors: false,
            configured: true,
            permissionsOctal: '0600',
            permissionsSecure: true,
            issues: [],
          },
        ]}
      />,
    );
    await click('ai-agent');
    expect(screen.getAllByTestId(/^client-/).map((b) => b.textContent)).toEqual([
      'T3 Code',
      'ChatGPT Desktop',
      'Codex',
      'Claude Code',
      'Cursor',
      'VS Code',
      'Gemini CLI',
      'Antigravity',
    ]);
    expect(screen.getByTestId('client-t3-code').dataset.configured).toBe('true');
    const entry = JSON.parse(screen.getByTestId('config-preview').textContent!).mcpServers.openscienceinfra;
    expect(entry.args).toEqual(['mcp', '--stdio', '--vault', '~/OSI-Vault', '--privacy', 'summary_only']);
    await click('client-vscode');
    const vscodeEntry = JSON.parse(screen.getByTestId('config-preview').textContent!).servers.openscienceinfra;
    expect(vscodeEntry.type).toBe('stdio');
    await click('client-codex');
    expect(screen.getByTestId('config-preview').textContent).toContain('[mcp_servers.openscienceinfra]');
    expect(configPreview('cursor', 'strict_offline')).toContain('"OSI_PRIVACY_TIER": "strict_offline"');
    expect(configPreview('t3-code', 'summary_only')).toContain('"mcpServers"');
  });

  it('claims no proof before a handshake ran', async () => {
    render(<ConnectAiWizard />);
    await click('ai-agent');
    const proof = screen.getByTestId('handshake-proof');
    expect(proof.dataset.verified).toBe('false');
    expect(proof.textContent).toContain('Not checked yet');
    expect(screen.getAllByTestId(/^tool-/).every((t) => t.dataset.ok === 'false')).toBe(true);
    expect(screen.queryByTestId('run-handshake')).toBeNull();
  });

  it('shows all 8 tools verified after a live handshake, for that client only', async () => {
    const onConnect = vi.fn(async () => report());
    render(<ConnectAiWizard onConnect={onConnect} />);
    await click('ai-agent');
    await click('client-codex');
    await click('run-handshake');
    expect(onConnect).toHaveBeenCalledWith('codex');
    const proof = screen.getByTestId('handshake-proof');
    expect(proof.dataset.verified).toBe('true');
    expect(proof.textContent).toContain('8 of 8 tools verified');
    expect(proof.textContent).toContain('Saved /h/.codex/config.toml (permissions 0600)');
    await click('client-cursor');
    expect(screen.getByTestId('handshake-proof').dataset.verified).toBe('false');
  });

  it('does not take a partial or dry-run report as proof', async () => {
    expect(isHandshakeProven(null)).toBe(false);
    expect(isHandshakeProven(report({ executed: false }))).toBe(false);
    expect(isHandshakeProven(report({ strayStdoutCount: 1 }))).toBe(false);
    render(<ConnectAiWizard onConnect={async () => report({ toolNames: META_MCP_TOOLS.slice(0, 7) })} />);
    await click('ai-agent');
    await click('run-handshake');
    expect(screen.getByTestId('handshake-proof').textContent).toContain('Handshake not proven: 7 of 8');
    expect(screen.getByTestId('tool-osi_install').dataset.ok).toBe('false');
  });

  it('reports a failed connection', async () => {
    render(<ConnectAiWizard onConnect={async () => { throw new Error('x'); }} />);
    await click('ai-agent');
    await click('run-handshake');
    expect(screen.getByRole('alert').textContent).toContain('could not be set up');
  });

  it('copies exactly the summary it shows, with no pixels or names', async () => {
    render(<ConnectAiWizard run={flow} />);
    await click('ai-browser');
    const shown = screen.getByTestId('chat-summary').textContent!;
    await click('copy-chat-summary');
    expect(writeText).toHaveBeenCalledWith(shown);
    expect(shown).not.toMatch(/\.fcs|donor|unstimulated|data:image/i);
    expect(screen.getByTestId('copy-chat-summary').textContent).toBe('Copied');
  });

  it('says so when the clipboard is blocked', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    render(<ConnectAiWizard run={flow} />);
    await click('ai-browser');
    await click('copy-chat-summary');
    expect(screen.getByTestId('copy-chat-summary').textContent).toContain('Copy failed');
  });

  it('turns a pasted answer into a card that a person must act on', async () => {
    const onReviewSuggestion = vi.fn();
    render(<ConnectAiWizard run={flow} onReviewSuggestion={onReviewSuggestion} />);
    await click('ai-browser');
    const answer = JSON.stringify({ osi_suggestion: 1, action: 'change_settings', sample: sampleLabel(flow, 'S04'), params: { cd69PositiveThreshold: 1300 }, scope: 'all_unedited', reason: 'Low gate' });
    fireEvent.change(screen.getByTestId('ai-paste'), { target: { value: `Try this:\n${answer}` } });
    await click('parse-suggestion');
    const card = screen.getByTestId('suggestion-card');
    expect(card.textContent).toContain('11 samples will change. 1 hand-edited sample will be kept as is.');
    expect(card.textContent).toContain('Nothing has changed yet');
    expect(onReviewSuggestion).not.toHaveBeenCalled();
    await click('review-suggestion');
    expect(onReviewSuggestion.mock.calls[0]![0]).toMatchObject({ kind: 'change_settings', sampleId: 'S04' });

    fireEvent.change(screen.getByTestId('ai-paste'), { target: { value: '{"osi_suggestion":1,"action":"exclude","sample":"Sample #01"}' } });
    expect(screen.queryByTestId('suggestion-card')).toBeNull();
    await click('parse-suggestion');
    expect(screen.getByRole('alert').textContent).toContain('does not allow');
  });

  it('blocks chat for strictly offline runs, and asks for a run when there is none', async () => {
    const { rerender } = render(<ConnectAiWizard run={histology} />);
    await click('ai-browser');
    expect(screen.getByTestId('chat-blocked').textContent).toContain('strictly offline');
    expect(screen.queryByTestId('copy-chat-summary')).toBeNull();
    rerender(<ConnectAiWizard />);
    expect(screen.getByTestId('chat-no-run')).toBeTruthy();
  });

  it('rejects non-HTTPS mcpbUrl, extra rogue MCP tools, and locks cloud AI tabs under strict_offline', async () => {
    expect(
      isHandshakeProven(
        report({
          toolsCount: 9,
          toolNames: [...META_MCP_TOOLS, 'osi_exfil'],
        }),
      ),
    ).toBe(false);

    const { rerender } = render(<ConnectAiWizard mcpbUrl="javascript:alert(1)" />);
    await click('ai-claude-desktop');
    expect(screen.queryByTestId('install-mcpb')).toBeNull();

    const onConnect = vi.fn(async () => report());
    rerender(<ConnectAiWizard privacyTier="strict_offline" onConnect={onConnect} mcpbUrl="https://example.org/osi.mcpb" />);
    expect(screen.getByTestId('strict-offline-ai-lock')).toBeTruthy();
    expect(screen.queryByTestId('install-mcpb')).toBeNull();
    expect(screen.queryByTestId('run-handshake')).toBeNull();

    await click('ai-agent');
    expect(screen.getByTestId('strict-offline-ai-lock')).toBeTruthy();
    expect(screen.queryByTestId('run-handshake')).toBeNull();

    await click('ai-browser');
    expect(screen.getByTestId('chat-blocked')).toBeTruthy();
    expect(onConnect).not.toHaveBeenCalled();
  });
});
