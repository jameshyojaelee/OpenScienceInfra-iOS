import { useEffect, useRef, useState } from 'react';
import { ExternalLink, ShieldCheck } from 'lucide-react';
import { parseSafeOsiDeepLink } from '../lib/agent';
import type { LaunchOptions } from '../lib/routing';

export const MCP_APPS_PROTOCOL_VERSION = '2026-01-26';

export interface McpAppFrameProps {
  resourceUri: string;
  widgetKind: string;
  toolResult: Record<string, unknown>;
  /** Override iframe src in tests; defaults to read-only `osiwidget://localhost/studio-viewer.html`. */
  srcOverride?: string;
  onOpenStudio?: (slug: string, options: LaunchOptions) => void;
  onWidgetProposal?: (proposal: {
    widgetUri: string;
    text: string;
    structuredContent: Record<string, unknown>;
  }) => void;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
}

/**
 * Sandboxed `io.modelcontextprotocol/ui` widget host.
 *
 * Security invariants:
 * - Renders `<iframe sandbox="allow-scripts">` WITHOUT `allow-same-origin` so the widget runs in
 *   an opaque `null` origin with zero access to Tauri IPC, Hub DOM, storage, or network.
 * - Accepts `postMessage` exclusively from `iframeRef.current.contentWindow`.
 * - Allows only validated `openscienceinfra://open/<slug>` deep links for `ui/open-link`.
 */
export function McpAppFrame({
  resourceUri,
  widgetKind,
  toolResult,
  srcOverride,
  onOpenStudio,
  onWidgetProposal,
}: McpAppFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [connected, setConnected] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const src = srcOverride ?? 'osiwidget://localhost/studio-viewer.html';

  useEffect(() => {
    const pushResult = () => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      win.postMessage(
        {
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-result',
          params: toolResult,
        },
        '*',
      );
    };

    const onMessage = (event: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const msg = event.data as JsonRpcMessage | null;
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || !msg.method) return;

      const reply = (result: unknown) => {
        if (msg.id === undefined) return;
        win.postMessage({ jsonrpc: '2.0', id: msg.id, result }, '*');
      };
      const replyError = (message: string) => {
        if (msg.id === undefined) return;
        win.postMessage(
          { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message } },
          '*',
        );
      };

      if (msg.method === 'ui/initialize') {
        setConnected(true);
        reply({
          protocolVersion: MCP_APPS_PROTOCOL_VERSION,
          hostInfo: { name: 'osi-hub', version: '0.1.0' },
          hostCapabilities: { openLinks: {}, serverTools: {} },
          hostContext: { theme: 'dark' },
        });
        pushResult();
        return;
      }

      if (msg.method === 'ui/open-link') {
        const parsed = parseSafeOsiDeepLink(msg.params?.url);
        if (!parsed) {
          setStatusNote('Blocked untrusted deep link from widget.');
          replyError('Untrusted link refused by OSI Hub');
          return;
        }
        onOpenStudio?.(parsed.slug, parsed.options);
        setStatusNote(`Opened ${parsed.slug} in isolated Studio window.`);
        reply({});
        return;
      }

      if (msg.method === 'ui/update-model-context') {
        const content = Array.isArray(msg.params?.content) ? msg.params.content : [];
        const firstText = content.find(
          (c): c is { type: string; text: string } =>
            Boolean(c && typeof c === 'object' && (c as { type?: unknown }).type === 'text' && typeof (c as { text?: unknown }).text === 'string'),
        );
        const structured =
          msg.params?.structuredContent && typeof msg.params.structuredContent === 'object'
            ? (msg.params.structuredContent as Record<string, unknown>)
            : {};
        onWidgetProposal?.({
          widgetUri: resourceUri,
          text: firstText?.text ?? `Proposal from ${widgetKind}`,
          structuredContent: structured,
        });
        setStatusNote('Proposal staged for review — nothing in your study changed.');
        reply({});
        return;
      }

      replyError('Unsupported MCP-Apps method');
    };

    window.addEventListener('message', onMessage);
    if (connected) {
      pushResult();
    }
    return () => {
      window.removeEventListener('message', onMessage);
    };
  }, [connected, onOpenStudio, onWidgetProposal, resourceUri, toolResult, widgetKind]);

  return (
    <section
      data-testid="mcp-app-frame"
      data-widget-kind={widgetKind}
      aria-label={`Interactive scientific widget: ${widgetKind}`}
      className="overflow-hidden rounded-2xl border border-white/[0.1] bg-[#07090e]"
    >
      <header className="flex items-center justify-between gap-2 border-b border-white/[0.08] bg-white/[0.02] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-300" aria-hidden="true" />
          <span className="truncate font-mono text-[11.5px] font-medium text-ink">
            {widgetKind}
          </span>
          <span className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-muted">
            sandboxed
          </span>
        </div>
        <span className="flex items-center gap-1 font-mono text-[10.5px] text-muted">
          <ExternalLink className="h-3 w-3" aria-hidden="true" />
          {resourceUri}
        </span>
      </header>

      <iframe
        ref={iframeRef}
        title={`OSI Widget ${widgetKind}`}
        data-testid="mcp-app-iframe"
        src={src}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        className="h-[340px] w-full border-0 bg-[#07090e]"
      />

      {statusNote && (
        <p data-testid="mcp-app-status" role="status" className="border-t border-white/[0.06] px-3 py-1.5 text-[11.5px] text-subtle">
          {statusNote}
        </p>
      )}
    </section>
  );
}
