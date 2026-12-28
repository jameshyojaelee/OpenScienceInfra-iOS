import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../App';
import { ApprovalCard } from './ApprovalCard';
import { LabPartnerDrawer } from './LabPartnerDrawer';
import { McpAppFrame } from './McpAppFrame';
import {
  createPreviewAgentClient,
  parseSafeOsiDeepLink,
  type AgentClient,
  type AgentStreamEvent,
  type ThreadDetail,
  type ThreadRecord,
} from '../lib/agent';
import { fakePlatform } from '../test/fixtures';

function createMockAgentClient() {
  const listeners = new Set<(ev: AgentStreamEvent) => void>();
  const threads: ThreadRecord[] = [];
  const details = new Map<string, ThreadDetail>();

  const emit = (ev: AgentStreamEvent) => {
    for (const fn of listeners) fn(ev);
  };

  const client: AgentClient = {
    ...createPreviewAgentClient(),
    mode: 'desktop',
    discoverProviders: vi.fn(async () => [
      {
        kind: 'ollama-local' as const,
        displayName: 'Local Ollama (Strict Offline Ready)',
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
        mode: input.mode ?? 'drawer',
        provider: input.provider,
        model: input.model ?? null,
        acpSessionId: null,
        privacyTier: input.provider === 'ollama-local' ? 'strict_offline' : 'summary_only',
        isolationKind: 'vault_shared',
        isolationPath: null,
        environmentId: 'local',
        status: 'idle',
        createdAt: '2026-12-27T17:00:00Z',
        updatedAt: '2026-12-27T17:00:00Z',
      };
      threads.unshift(rec);
      details.set(rec.threadId, { thread: rec, messages: [], pendingApprovals: [] });
      return rec;
    }),
    getThread: vi.fn(async (tid) => {
      const d = details.get(tid);
      if (!d) throw new Error('Thread not found');
      return {
        thread: { ...d.thread },
        messages: [...d.messages],
        pendingApprovals: [...d.pendingApprovals],
      };
    }),
    deleteThread: vi.fn(async () => {}),
    forkThreadToOllama: vi.fn(async (srcTid, model) => {
      const forked: ThreadRecord = {
        threadId: 'thr_forked_ollama',
        parentThreadId: srcTid,
        projectId: 'liver-study',
        title: 'Forked (Local Ollama)',
        mode: 'drawer',
        provider: 'ollama-local',
        model: model ?? 'qwen2.5:14b',
        acpSessionId: null,
        privacyTier: 'strict_offline',
        isolationKind: 'vault_shared',
        isolationPath: null,
        environmentId: 'local',
        status: 'idle',
        createdAt: '2026-12-27T17:05:00Z',
        updatedAt: '2026-12-27T17:05:00Z',
      };
      threads.unshift(forked);
      details.set(forked.threadId, { thread: forked, messages: [], pendingApprovals: [] });
      return forked;
    }),
    sendPrompt: vi.fn(async (tid, prompt) => {
      const d = details.get(tid)!;
      d.messages.push({
        seq: d.messages.length + 1,
        threadId: tid,
        role: 'user',
        content: { text: prompt },
        createdAt: '2026-12-27T17:01:00Z',
      });
      return { threadId: tid, status: 'working' };
    }),
    cancelTurn: vi.fn(async () => {}),
    listApprovals: vi.fn(async () => []),
    resolveApproval: vi.fn(async (approvalId, approved) => {
      for (const d of details.values()) {
        const idx = d.pendingApprovals.findIndex((a) => a.approvalId === approvalId);
        if (idx >= 0) {
          const [item] = d.pendingApprovals.splice(idx, 1);
          return { ...item!, status: approved ? 'approved' : 'denied', decidedAt: '2026-12-27T17:02:00Z' };
        }
      }
      throw new Error('Approval not found');
    }),
    submitWidgetProposal: vi.fn(async (tid, widgetUri, text, structuredContent) => {
      const msg = {
        seq: 99,
        threadId: tid,
        role: 'widget',
        content: { widgetUri, text, structuredContent, applied: false },
        createdAt: '2026-12-27T17:03:00Z',
      };
      details.get(tid)?.messages.push(msg);
      return msg;
    }),
    onEvent: (handler) => {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
  };

  return { client, emit, details };
}

describe('Layer 2 AI Lab Partner: McpAppFrame, ApprovalCard & LabPartnerDrawer', () => {
  it('validates closed openscienceinfra:// deep links and rejects untrusted URLs', () => {
    expect(parseSafeOsiDeepLink('openscienceinfra://open/sigcurve?studio=sigcurve&runId=run_1')).toEqual({
      slug: 'sigcurve',
      options: { runId: 'run_1' },
    });
    expect(parseSafeOsiDeepLink('openscienceinfra://open/sigcurve?studio=flowcyto')).toBeNull();
    expect(parseSafeOsiDeepLink('javascript:alert(1)')).toBeNull();
    expect(parseSafeOsiDeepLink('https://evil.example/open/sigcurve')).toBeNull();
  });

  it('mounts McpAppFrame with sandbox="allow-scripts" (no allow-same-origin) and enforces postMessage security', async () => {
    const onOpenStudio = vi.fn();
    const onWidgetProposal = vi.fn();
    const toolResult = {
      structuredContent: {
        app: 'sigcurve',
        widget: { uri: 'ui://sigcurve/curve-inspector', schema: 'osi.widget/1', status: 'ready', data: {} },
      },
    };
    render(
      <McpAppFrame
        resourceUri="ui://sigcurve/curve-inspector"
        widgetKind="curve-inspector"
        toolResult={toolResult}
        srcOverride="about:blank"
        onOpenStudio={onOpenStudio}
        onWidgetProposal={onWidgetProposal}
      />,
    );

    const iframe = screen.getByTestId('mcp-app-iframe') as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');

    const postMessage = vi.fn();
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage },
      configurable: true,
    });

    // 1. Handshake `ui/initialize` replies with host capabilities and pushes tool-result
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: { jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {} },
        }),
      );
    });
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 1,
        result: expect.objectContaining({ protocolVersion: '2026-01-26' }),
      }),
      '*',
    );
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'ui/notifications/tool-result', params: toolResult }),
      '*',
    );

    // 2. Valid `ui/open-link` opens isolated studio; untrusted URL is blocked
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: {
            jsonrpc: '2.0',
            id: 2,
            method: 'ui/open-link',
            params: { url: 'openscienceinfra://open/sigcurve?studio=sigcurve&runId=r_42' },
          },
        }),
      );
    });
    expect(onOpenStudio).toHaveBeenCalledWith('sigcurve', { runId: 'r_42' });

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: {
            jsonrpc: '2.0',
            id: 3,
            method: 'ui/open-link',
            params: { url: 'https://phishing.invalid/steal' },
          },
        }),
      );
    });
    expect(onOpenStudio).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('mcp-app-status').textContent).toContain('Blocked untrusted deep link');

    // 3. `ui/update-model-context` stages proposal without mutating Vault
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: iframe.contentWindow,
          data: {
            jsonrpc: '2.0',
            id: 4,
            method: 'ui/update-model-context',
            params: {
              structuredContent: { exclude: [2] },
              content: [{ type: 'text', text: 'Exclude point #2 as outlier' }],
            },
          },
        }),
      );
    });
    expect(onWidgetProposal).toHaveBeenCalledWith({
      widgetUri: 'ui://sigcurve/curve-inspector',
      text: 'Exclude point #2 as outlier',
      structuredContent: { exclude: [2] },
    });
  });

  it('renders native ApprovalCard and resolves Approve Once / Deny', async () => {
    const onResolve = vi.fn();
    render(
      <ApprovalCard
        approval={{
          approvalId: 'apr_1',
          threadId: 'thr_1',
          kind: 'osi_act_plan',
          summary: 'Approve sigcurve.export_prism',
          payload: {
            planId: 'plan_99',
            app: 'sigcurve',
            tool: 'export_prism',
            argsSha256: 'deadbeef'.repeat(8),
          },
          status: 'pending',
          decidedAt: null,
          createdAt: '2026-12-27T17:00:00Z',
        }}
        onResolve={onResolve}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('approval-approve-apr_1'));
    });
    expect(onResolve).toHaveBeenCalledWith('apr_1', true);
  });

  it('opens Lab Partner via Cmd+J, streams tokens, approves inline card, renders sandboxed widget, and forks locked thread to Ollama in StrictOffline', async () => {
    const { client, emit, details } = createMockAgentClient();
    const navigate = vi.fn();
    render(<App platform={fakePlatform()} agentClient={client} navigate={navigate} />);

    // Open with Cmd+J
    fireEvent.keyDown(window, { key: 'j', metaKey: true });
    expect(await screen.findByTestId('lab-partner-drawer')).toBeTruthy();

    // Send a prompt -> creates thread and dispatches
    fireEvent.change(screen.getByTestId('drawer-prompt-input'), {
      target: { value: 'Fit 4PL dose-response curve' },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('drawer-send-btn'));
    });
    await waitFor(() => expect(client.sendPrompt).toHaveBeenCalledTimes(1));

    // Stream token delta, inline approval, and MCP-Apps widget payload
    act(() => {
      emit({ type: 'message_delta', thread_id: 'thr_1', delta: 'Fitting 4PL curve…' });
      emit({
        type: 'approval_requested',
        thread_id: 'thr_1',
        approval_id: 'apr_live',
        kind: 'osi_act_plan',
        summary: 'Approve sigcurve.fit_curve write',
        payload: { app: 'sigcurve', tool: 'fit_curve', planId: 'p1', argsSha256: 'a'.repeat(64) },
      });
      emit({
        type: 'widget_payload',
        thread_id: 'thr_1',
        resource_uri: 'ui://sigcurve/curve-inspector',
        widget_kind: 'curve-inspector',
        tool_result: { structuredContent: { app: 'sigcurve', widget: { schema: 'osi.widget/1', status: 'ready', data: {} } } },
      });
    });

    expect(screen.getByTestId('drawer-streaming-text').textContent).toContain('Fitting 4PL curve');
    expect(screen.getByTestId('approval-card-apr_live')).toBeTruthy();
    expect(screen.getByTestId('mcp-app-frame')).toBeTruthy();

    // Approve once
    await act(async () => {
      fireEvent.click(screen.getByTestId('approval-approve-apr_live'));
    });
    expect(client.resolveApproval).toHaveBeenCalledWith('apr_live', true);

    // Test StrictOffline lock + Fork to Local Ollama in standalone drawer render
    const lockedThread: ThreadRecord = {
      threadId: 'thr_cloud_locked',
      parentThreadId: null,
      projectId: 'liver-study',
      title: 'Cloud run',
      mode: 'drawer',
      provider: 'claude-code-acp',
      model: null,
      acpSessionId: null,
      privacyTier: 'summary_only',
      isolationKind: 'vault_shared',
      isolationPath: null,
      environmentId: 'local',
      status: 'locked_offline',
      createdAt: '2026-12-27T17:00:00Z',
      updatedAt: '2026-12-27T17:00:00Z',
    };
    details.set(lockedThread.threadId, { thread: lockedThread, messages: [], pendingApprovals: [] });
    vi.mocked(client.listThreads).mockResolvedValueOnce([lockedThread]);

    render(
      <LabPartnerDrawer
        open={true}
        client={client}
        activeProject="liver-study"
        privacyTier="strict_offline"
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByTestId('drawer-offline-lock-banner')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByTestId('fork-to-ollama-btn'));
    });
    expect(client.forkThreadToOllama).toHaveBeenCalledWith('thr_cloud_locked', expect.any(String));
  });
});
