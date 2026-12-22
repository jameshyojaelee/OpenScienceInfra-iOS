import { useEffect, useState } from 'react';
import { PlusSquare, Share, X } from 'lucide-react';

const DISMISS_KEY = 'osi:pwa-install-banner-dismissed';

function shouldShowIosInstallPrompt(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  // Never show inside native Tauri iOS app or when already installed to Home Screen
  if ('__TAURI_INTERNALS__' in window) return false;
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
  if (standalone) return false;
  try {
    if (localStorage.getItem(DISMISS_KEY) === '1') return false;
  } catch {
    return false;
  }
  const ua = navigator.userAgent || '';
  const isIos =
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1);
  return isIos;
}

export function PwaInstallBanner() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    setVisible(shouldShowIosInstallPrompt());
  }, []);

  if (!visible) return null;

  return (
    <div
      role="region"
      aria-label="Install Open Science Infra to Home Screen"
      className="glass animate-rise mt-5 flex items-center justify-between gap-3 rounded-2xl border-sky-400/20 px-4 py-3"
    >
      <div className="min-w-0 flex-1">
        <p className="text-[13.5px] font-semibold text-white">Install as a full-screen iPad / iPhone app</p>
        <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12.5px] text-subtle">
          <span>Tap</span>
          <span className="inline-flex items-center gap-1 rounded-md bg-white/[0.08] px-1.5 py-0.5 font-medium text-white">
            <Share className="h-3 w-3" aria-hidden="true" />
            Share
          </span>
          <span>then</span>
          <span className="inline-flex items-center gap-1 rounded-md bg-white/[0.08] px-1.5 py-0.5 font-medium text-white">
            <PlusSquare className="h-3 w-3" aria-hidden="true" />
            Add to Home Screen
          </span>
          <span>for offline lab use.</span>
        </p>
      </div>
      <button
        type="button"
        aria-label="Dismiss install banner"
        onClick={() => {
          try {
            localStorage.setItem(DISMISS_KEY, '1');
          } catch {
            // ignore storage errors
          }
          setVisible(false);
        }}
        className="press-scale inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-muted hover:bg-white/[0.08] hover:text-white"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}
