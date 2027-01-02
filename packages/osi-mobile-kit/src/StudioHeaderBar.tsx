import React from 'react';
import type { CapturePreflightSeverity } from './arBenchCapture';
import { getOsiHost, osiPlatform } from './bridge';
import type { IosPencilToolV2, PencilCompanionStatus } from './pencilCompanion';

export interface StudioHeaderLiveV2Companion {
  status: PencilCompanionStatus;
  activeTool?: IosPencilToolV2;
  onTogglePairing?: () => void;
}

export interface StudioHeaderArCapturePreflight {
  severity: CapturePreflightSeverity;
  glarePct?: number;
  umPerPx?: number | null;
  onOpenArCapture?: () => void;
}

export interface StudioHeaderBarProps {
  studioName: string;
  accentHex?: string;
  onShare?: () => void;
  onHandoff?: () => void;
  liveV2Companion?: StudioHeaderLiveV2Companion;
  arCapturePreflight?: StudioHeaderArCapturePreflight;
  extraActions?: React.ReactNode;
}

const PENCIL_STATUS_COLORS: Record<PencilCompanionStatus, string> = {
  idle: '#94a3b8',
  pairing: '#e69f00',
  paired: '#009e73',
  streaming: '#56b4e9',
  error: '#d55e00',
};

const AR_SEVERITY_COLORS: Record<CapturePreflightSeverity, string> = {
  ok: '#009e73',
  warn: '#e69f00',
  block: '#d55e00',
};

/**
 * Compact, safe-area-aware floating header pill rendered ONLY when running
 * inside the unified OpenScienceInfra-iOS host.
 */
export const StudioHeaderBar: React.FC<StudioHeaderBarProps> = ({
  studioName,
  accentHex = '#60a5fa',
  onShare,
  onHandoff,
  liveV2Companion,
  arCapturePreflight,
  extraActions,
}) => {
  const host = getOsiHost();
  if (!host) return null;

  return (
    <div
      role="banner"
      aria-label={`${studioName} mobile host bar`}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        paddingTop: 'max(env(safe-area-inset-top, 0px), 8px)',
        paddingLeft: 'max(env(safe-area-inset-left, 0px), 12px)',
        paddingRight: 'max(env(safe-area-inset-right, 0px), 12px)',
        paddingBottom: '8px',
        background: 'rgba(5, 6, 8, 0.92)',
        backdropFilter: 'blur(14px)',
        WebkitBackdropFilter: 'blur(14px)',
        borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
        color: '#eef1f6',
        fontSize: '14px',
        fontFamily: '-apple-system, BlinkMacSystemFont, "Plus Jakarta Sans", sans-serif',
        flexShrink: 0,
        zIndex: 9999,
      }}
    >
      <button
        type="button"
        onClick={() => {
          void osiPlatform.triggerHaptic('selection');
          host.returnToHub();
        }}
        style={{
          minHeight: '36px',
          minWidth: '44px',
          padding: '0 12px',
          borderRadius: '999px',
          border: '1px solid rgba(255, 255, 255, 0.14)',
          background: 'rgba(255, 255, 255, 0.06)',
          color: '#eef1f6',
          fontWeight: 600,
          cursor: 'pointer',
        }}
      >
        ← Hub
      </button>

      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 700 }}>
        <span
          aria-hidden="true"
          style={{
            width: '8px',
            height: '8px',
            borderRadius: '999px',
            backgroundColor: accentHex,
          }}
        />
        <span>{studioName}</span>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
        {arCapturePreflight && (
          <button
            type="button"
            aria-label={`AR Bench Capture pre-flight: ${arCapturePreflight.severity}`}
            onClick={() => {
              void osiPlatform.triggerHaptic('selection');
              arCapturePreflight.onOpenArCapture?.();
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              minHeight: '36px',
              padding: '0 10px',
              borderRadius: '999px',
              border: '1px solid rgba(255, 255, 255, 0.14)',
              background: 'rgba(255, 255, 255, 0.06)',
              color: '#eef1f6',
              fontSize: '12px',
              fontWeight: 600,
              cursor: arCapturePreflight.onOpenArCapture ? 'pointer' : 'default',
            }}
          >
            <span
              aria-hidden="true"
              style={{
                width: '7px',
                height: '7px',
                borderRadius: '999px',
                backgroundColor: AR_SEVERITY_COLORS[arCapturePreflight.severity],
              }}
            />
            <span>
              AR
              {typeof arCapturePreflight.glarePct === 'number'
                ? ` · ${arCapturePreflight.glarePct.toFixed(1)}% glare`
                : ''}
              {typeof arCapturePreflight.umPerPx === 'number'
                ? ` · ${arCapturePreflight.umPerPx.toFixed(1)} µm/px`
                : ''}
            </span>
          </button>
        )}
        {liveV2Companion && (
          <button
            type="button"
            aria-label={`Apple Pencil companion: ${liveV2Companion.status}`}
            onClick={() => {
              void osiPlatform.triggerHaptic('selection');
              liveV2Companion.onTogglePairing?.();
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              minHeight: '36px',
              padding: '0 10px',
              borderRadius: '999px',
              border: '1px solid rgba(255, 255, 255, 0.14)',
              background: 'rgba(255, 255, 255, 0.06)',
              color: '#eef1f6',
              fontSize: '12px',
              fontWeight: 600,
              cursor: liveV2Companion.onTogglePairing ? 'pointer' : 'default',
            }}
          >
            <span
              aria-hidden="true"
              style={{
                width: '7px',
                height: '7px',
                borderRadius: '999px',
                backgroundColor: PENCIL_STATUS_COLORS[liveV2Companion.status],
              }}
            />
            <span>
              Pencil
              {liveV2Companion.activeTool ? ` · ${liveV2Companion.activeTool}` : ''}
            </span>
          </button>
        )}
        {extraActions}
        {onHandoff && (
          <button
            type="button"
            onClick={() => {
              void osiPlatform.triggerHaptic('light');
              onHandoff();
            }}
            style={{
              minHeight: '36px',
              padding: '0 10px',
              borderRadius: '999px',
              border: '1px solid rgba(255, 255, 255, 0.14)',
              background: 'rgba(255, 255, 255, 0.06)',
              color: '#eef1f6',
              fontSize: '13px',
              cursor: 'pointer',
            }}
          >
            Send To…
          </button>
        )}
        {onShare && (
          <button
            type="button"
            onClick={() => {
              void osiPlatform.triggerHaptic('light');
              onShare();
            }}
            style={{
              minHeight: '36px',
              padding: '0 12px',
              borderRadius: '999px',
              border: 'none',
              background: accentHex,
              color: '#050608',
              fontWeight: 700,
              fontSize: '13px',
              cursor: 'pointer',
            }}
          >
            Share
          </button>
        )}
      </div>
    </div>
  );
};
