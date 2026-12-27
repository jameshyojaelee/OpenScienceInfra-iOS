import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../App';
import { META_MCP_TOOLS, type ConnectReport } from './ConnectAiWizard';
import { LedgerView } from './LedgerView';
import type { HubPlatform, LedgerEntriesResponse, ProjectInfo } from '../lib/platform';
import { fakePlatform } from '../test/fixtures';

const VERIFIED_LEDGER: LedgerEntriesResponse = {
  vaultRoot: '/Vault/liver-study',
  project: 'liver-study',
  verified: true,
  totalEntries: 2,
  headHash: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
  summary: {
    attempts: 2,
    executedAnalyses: 1,
    flagged: 0,
    refused: 1,
    errors: 0,
  },
  entries: [
    {
      seq: 2,
      timestampIso: '2026-12-27T15:00:00Z',
      runId: 'run_refused',
      app: 'pixelogy',
      tool: 'quantify',
      argsSha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      inputSha256s: [],
      outputSha256s: [],
      studyState: 'EXPLORATORY',
      status: 'refused',
      prevHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      entryHash: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
    },
    {
      seq: 1,
      timestampIso: '2026-12-27T14:55:00Z',
      runId: 'run_ok',
      app: 'lab-skills',
      tool: 'qpcr_quant',
      argsSha256: '1111111111111111111111111111111111111111111111111111111111111111',
      inputSha256s: [],
      outputSha256s: [],
      studyState: 'EXPLORATORY',
      status: 'ok',
      prevHash: '0'.repeat(64),
      entryHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
  ],
};

describe('Layer 1 Desktop Hub: LedgerView, ProjectSwitcher, live Connect AI & Broker execution', () => {
  it('renders verified ledger entries with filters and fails closed when tampered', () => {
    const onRefresh = vi.fn();
    const { rerender } = render(
      <LedgerView
        project="liver-study"
        privacyTier="summary_only"
        ledger={VERIFIED_LEDGER}
        loading={false}
        runs={[]}
        onRefresh={onRefresh}
      />,
    );

    expect(screen.getByTestId('ledger-integrity-banner').dataset.verified).toBe('true');
    expect(screen.getAllByTestId('ledger-row')).toHaveLength(2);

    fireEvent.click(screen.getByTestId('ledger-filter-refused'));
    expect(screen.getAllByTestId('ledger-row')).toHaveLength(1);
    expect(screen.getByTestId('ledger-row').textContent).toContain('pixelogy.quantify');

    rerender(
      <LedgerView
        project="liver-study"
        privacyTier="summary_only"
        ledger={{
          ...VERIFIED_LEDGER,
          verified: false,
          headHash: null,
          entries: [],
        }}
        loading={false}
        runs={[]}
        onRefresh={onRefresh}
      />,
    );
    expect(screen.getByTestId('ledger-integrity-banner').dataset.verified).toBe('false');
    expect(screen.getByTestId('ledger-integrity-banner').textContent).toContain('FAILED');
    expect(screen.queryAllByTestId('ledger-row')).toHaveLength(0);
  });

  it('wires Study Project switcher, live Connect AI (T3 Code), Ledger tab, and live Auto-UI execution', async () => {
    const initialProjects: ProjectInfo[] = [
      {
        id: 'liver-study',
        root: '/Vault/liver-study',
        privacyTier: 'summary_only',
        hasRecipe: true,
        runCount: 1,
        ledgerEntries: 2,
      },
    ];
    const connectReport: ConnectReport = {
      ok: true,
      targets: [
        {
          target: 't3-code',
          configPath: '/h/.t3/userdata/settings.json',
          backupPath: '/h/.t3/userdata/settings.json.bak.1',
          written: true,
          permissionsOctal: '0600',
        },
      ],
      handshake: {
        executed: true,
        verified: true,
        toolsCount: 8,
        toolNames: [...META_MCP_TOOLS],
        strayStdoutCount: 0,
      },
    };
    const inspectClients = vi.fn(async () => [
      {
        target: 't3-code',
        configPath: '/h/.t3/userdata/settings.json',
        exists: true,
        isSymlink: false,
        symlinkInAncestors: false,
        configured: false,
        permissionsOctal: '0600',
        permissionsSecure: true,
        issues: [],
      },
    ]);
    const connectClient = vi.fn(async () => connectReport);
    const listProjects = vi.fn(async () => ({
      vaultRoot: '/Vault',
      hasFlatV1: true,
      projects: initialProjects,
    }));
    const initProject = vi.fn(async (name: string) => ({
      id: name,
      root: `/Vault/${name}`,
      privacyTier: 'summary_only' as const,
      hasRecipe: false,
      runCount: 0,
      ledgerEntries: 0,
    }));
    const listRuns = vi.fn(async () => [
      {
        runId: 'run_disk_01',
        kind: 'osi-run',
        app: 'sigcurve',
        tool: 'fit_curve',
        status: 'ok',
        studyState: 'EXPLORATORY',
        privacyTier: 'summary_only' as const,
        createdAtIso: '2026-12-27T12:00:00Z',
        relativePath: 'Runs/run_disk_01/osi-run.json',
        payload: {
          measurements: [{ label: 'IC50', value: 42.5, unit: 'nM', status: 'pass' }],
        },
      },
    ]);
    const readLedgerEntries = vi.fn(async () => VERIFIED_LEDGER);
    const brokerRun = vi.fn(async () => ({
      runId: 'run_live_qpcr',
      app: 'lab-skills',
      tool: 'qpcr_quant',
      status: 'ok',
      measurements: [{ label: 'Target A', value: 12500, unit: 'copies/uL', status: 'pass' }],
    }));

    const desktopPlatform: HubPlatform = {
      ...fakePlatform(),
      inspectClients,
      connectClient,
      listProjects,
      initProject,
      listRuns,
      readLedgerEntries,
      brokerRun,
    };

    render(<App platform={desktopPlatform} navigate={vi.fn()} />);

    // 1. Persisted disk run hydrates into recent runs automatically
    expect((await screen.findAllByTestId('recent-run')).length).toBeGreaterThanOrEqual(1);

    // 2. Study Project Switcher lists and initializes a new Study Vault project
    fireEvent.click(screen.getByTestId('project-switcher-trigger'));
    expect(screen.getByTestId('project-option-liver-study')).toBeTruthy();
    fireEvent.change(screen.getByTestId('new-project-input'), { target: { value: 'masld-cohort' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('new-project-submit'));
    });
    expect(initProject).toHaveBeenCalledWith('masld-cohort', false);

    // 3. Connect AI runs live T3 Code connect + 8-tool handshake proof
    fireEvent.click(screen.getByTestId('open-connect-ai'));
    fireEvent.click(screen.getByTestId('ai-agent'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('run-handshake'));
    });
    expect(connectClient).toHaveBeenCalledWith('t3-code');
    expect(screen.getByTestId('handshake-proof').dataset.verified).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /Close/i }));

    // 4. Ledger tab shows real hash-chained attempts
    fireEvent.click(screen.getByTestId('nav-ledger'));
    expect(await screen.findByTestId('ledger-view')).toBeTruthy();
    expect(screen.getByTestId('ledger-integrity-banner').dataset.verified).toBe('true');
    expect(screen.getAllByTestId('ledger-row')).toHaveLength(2);

    // 5. Tools tab executes live via brokerRun (not preview-only CLI banner)
    fireEvent.click(screen.getByTestId('nav-autoui'));
    expect(screen.queryByTestId('autoui-preview-banner')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId('auto-ui-submit'));
    });
    await waitFor(() => expect(brokerRun).toHaveBeenCalledTimes(1));
    expect(brokerRun).toHaveBeenCalledWith(
      expect.objectContaining({
        project: 'masld-cohort',
        app: 'lab-skills',
        tool: 'qpcr_quant',
      }),
    );
    expect(await screen.findByTestId('auto-ui-results')).toBeTruthy();
  });
});
