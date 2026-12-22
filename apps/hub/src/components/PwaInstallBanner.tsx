import { useEffect, useState } from 'react';
import { Download, PlusSquare, Share, X } from 'lucide-react';

const DISMISS_KEY = 'osi:pwa-install-banner-dismissed';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

type BannerMode = 'hidden' | 'chrome-prompt' | 'ios-chrome' | 'ios-safari';

function isAlreadyInstalled(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return true;
  if ('__TAURI_INTERNALS__' in window) return true;
  return (
    Boolean(window.matchMedia?.('(display-mode: standalone)').matches) ||
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone)
  );
}

function isDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

function detectIosBrowserMode(): BannerMode {
  if (isAlreadyInstalled() || isDismissed()) return 'hidden';
  const ua = navigator.userAgent || '';
  const isIos =
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1);
  if (!isIos) return 'hidden';
  return /CriOS/i.test(ua) ? 'ios-chrome' : 'ios-safari';
}

export function PwaInstallBanner() {
  const [mode, setMode] = useState<BannerMode>('hidden');
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    setMode(detectIosBrowserMode());

    if (isAlreadyInstalled() || isDismissed()) return;

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
      setMode('chrome-prompt');
    };

    const handleInstalled = () => {
      setDeferredPrompt(null);
      setMode('hidden');
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleInstalled);
    };
  }, []);

  if (mode === 'hidden') return null;

  const dismiss = () => {
    try {
      localStorage.setItem(DISMISS_KEY, '1');
    } catch {
      // ignore storage errors
    }
    setMode('hidden');
  };

  const triggerChromeInstall = async () => {
    if (!deferredPrompt || installing) return;
    setInstalling(true);
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        setMode('hidden');
      }
      setDeferredPrompt(null);
    } catch {
      // ignore prompt cancellation errors
    } finally {
      setInstalling(false);
    }
  };

  return (
    <div
      role="region"
      aria-label="Install Open Science Infra to Home Screen"
      className="glass animate-rise mt-5 flex items-center justify-between gap-3 rounded-2xl border-sky-400/20 px-4 py-3"
    >
      <div className="min-w-0 flex-1">
        <p className="text-[13.5px] font-semibold text-white">
          {mode === 'chrome-prompt'
            ? 'Install Open Science Infra for offline lab use'
            : 'Install as a full-screen iPad / iPhone app'}
        </p>
        {mode === 'chrome-prompt' ? (
          <p className="mt-0.5 text-[12.5px] text-subtle">
            Runs full-screen with all 6 studios cached locally on your device.
          </p>
        ) : (
          <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12.5px] text-subtle">
            <span>Tap</span>
            <span className="inline-flex items-center gap-1 rounded-md bg-white/[0.08] px-1.5 py-0.5 font-medium text-white">
              <Share className="h-3 w-3" aria-hidden="true" />
              {mode === 'ios-chrome' ? 'Share (top bar)' : 'Share'}
            </span>
            <span>then</span>
            <span className="inline-flex items-center gap-1 rounded-md bg-white/[0.08] px-1.5 py-0.5 font-medium text-white">
              <PlusSquare className="h-3 w-3" aria-hidden="true" />
              Add to Home Screen
            </span>
            <span>for offline lab use.</span>
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {mode === 'chrome-prompt' && (
          <button
            type="button"
            disabled={installing}
            onClick={() => void triggerChromeInstall()}
            className="press-scale inline-flex h-10 items-center gap-1.5 rounded-full bg-sky-400 px-3.5 text-[12.5px] font-semibold text-obsidian hover:bg-sky-300 disabled:opacity-60"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            {installing ? 'Installing…' : 'Install'}
          </button>
        )}
        <button
          type="button"
          aria-label="Dismiss install banner"
          onClick={dismiss}
          className="press-scale inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-muted hover:bg-white/[0.08] hover:text-white"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
