import { useCallback, useEffect, useState } from 'react';
import { STUDIOS } from '../lib/studios';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Download,
  MoreVertical,
  PlusSquare,
  Share,
  Smartphone,
  Sparkles,
  WifiOff,
  X,
} from 'lucide-react';

const BANNER_DISMISS_KEY = 'osi:pwa-install-banner-dismissed';
const SHEET_SEEN_KEY = 'osi:pwa-install-sheet-seen';

export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export type InstallPlatform = 'ios-chrome' | 'ios-safari' | 'android' | 'desktop';

export interface PwaInstallState {
  /** True when running inside a regular browser (not native Tauri and not already installed standalone). */
  canShowInstall: boolean;
  /** Detected platform/browser for tailoring the visual steps. */
  platform: InstallPlatform;
  /** True when running on a phone or tablet browser. */
  isMobile: boolean;
  /** True when Chrome (Android or Desktop) has offered a 1-tap install prompt. */
  hasNativePrompt: boolean;
  /** Whether a 1-tap Chrome install prompt is currently active. */
  installing: boolean;
  /** Whether the inline hero install banner is currently visible. */
  bannerVisible: boolean;
  /** Whether the visual "Save to Home Screen" bottom sheet is open. */
  sheetOpen: boolean;
  /** Open the visual install guide sheet (or trigger 1-tap Chrome install if requested). */
  openSheet: () => void;
  /** Close the visual install guide sheet and remember that the user saw it. */
  closeSheet: () => void;
  /** Dismiss the inline hero banner (the header & footer Install buttons remain available). */
  dismissBanner: () => void;
  /** Trigger Chrome's 1-tap install dialog if available, otherwise open the visual guide sheet. */
  installOrOpenSheet: () => Promise<void>;
}

export function isAlreadyInstalled(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return true;
  if ('__TAURI_INTERNALS__' in window) return true;
  return (
    Boolean(window.matchMedia?.('(display-mode: standalone)').matches) ||
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone)
  );
}

export function detectInstallPlatform(uaInput?: string): { platform: InstallPlatform; isMobile: boolean } {
  if (typeof navigator === 'undefined') return { platform: 'desktop', isMobile: false };
  const ua = uaInput ?? navigator.userAgent ?? '';
  const isIos =
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1);
  if (isIos) {
    return { platform: /CriOS/i.test(ua) ? 'ios-chrome' : 'ios-safari', isMobile: true };
  }
  if (/Android/i.test(ua)) {
    return { platform: 'android', isMobile: true };
  }
  return { platform: 'desktop', isMobile: false };
}

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key: string): void {
  try {
    localStorage.setItem(key, '1');
  } catch {
    // ignore private-browsing storage errors
  }
}

export function usePwaInstall(): PwaInstallState {
  const [canShowInstall, setCanShowInstall] = useState(false);
  const [platform, setPlatform] = useState<InstallPlatform>('desktop');
  const [isMobile, setIsMobile] = useState(false);
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installing, setInstalling] = useState(false);
  const [bannerVisible, setBannerVisible] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);

  useEffect(() => {
    if (isAlreadyInstalled()) {
      setCanShowInstall(false);
      setBannerVisible(false);
      return;
    }

    const detected = detectInstallPlatform();
    setPlatform(detected.platform);
    setIsMobile(detected.isMobile);
    setCanShowInstall(true);

    if (detected.isMobile && !readFlag(BANNER_DISMISS_KEY)) {
      setBannerVisible(true);
    }

    let autoOpenTimer: number | null = null;
    if (detected.isMobile && !readFlag(SHEET_SEEN_KEY)) {
      autoOpenTimer = window.setTimeout(() => {
        setSheetOpen(true);
      }, 950);
    }

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
      setCanShowInstall(true);
      if (!readFlag(BANNER_DISMISS_KEY)) {
        setBannerVisible(true);
      }
    };

    const handleInstalled = () => {
      setDeferredPrompt(null);
      setCanShowInstall(false);
      setBannerVisible(false);
      setSheetOpen(false);
      writeFlag(SHEET_SEEN_KEY);
      writeFlag(BANNER_DISMISS_KEY);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleInstalled);
    return () => {
      if (autoOpenTimer !== null) window.clearTimeout(autoOpenTimer);
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleInstalled);
    };
  }, []);

  const openSheet = useCallback(() => {
    setSheetOpen(true);
  }, []);

  const closeSheet = useCallback(() => {
    writeFlag(SHEET_SEEN_KEY);
    setSheetOpen(false);
  }, []);

  const dismissBanner = useCallback(() => {
    writeFlag(BANNER_DISMISS_KEY);
    setBannerVisible(false);
  }, []);

  const installOrOpenSheet = useCallback(async () => {
    if (!deferredPrompt) {
      setSheetOpen(true);
      return;
    }
    if (installing) return;
    setInstalling(true);
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        writeFlag(SHEET_SEEN_KEY);
        writeFlag(BANNER_DISMISS_KEY);
        setCanShowInstall(false);
        setBannerVisible(false);
        setSheetOpen(false);
      }
      setDeferredPrompt(null);
    } catch {
      setSheetOpen(true);
    } finally {
      setInstalling(false);
    }
  }, [deferredPrompt, installing]);

  return {
    canShowInstall,
    platform,
    isMobile,
    hasNativePrompt: Boolean(deferredPrompt),
    installing,
    bannerVisible,
    sheetOpen,
    openSheet,
    closeSheet,
    dismissBanner,
    installOrOpenSheet,
  };
}

interface HeaderInstallButtonProps {
  install: PwaInstallState;
  onPress?: () => void;
}

/**
 * Compact header entry point so users can open the visual install guide (or trigger 1-tap Chrome
 * install) anytime after dismissing the first-visit sheet. Automatically hidden once installed.
 */
export function HeaderInstallButton({ install, onPress }: HeaderInstallButtonProps) {
  if (!install.canShowInstall) return null;

  const handleClick = () => {
    onPress?.();
    if (install.hasNativePrompt) {
      void install.installOrOpenSheet();
    } else {
      install.openSheet();
    }
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-label="Save OSI Lab to Home Screen"
      className="press-scale hidden h-10 items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.03] px-3 text-[12.5px] font-medium text-subtle hover:border-white/[0.2] hover:text-white sm:inline-flex"
    >
      <Download className="h-3.5 w-3.5" aria-hidden="true" />
      <span>{install.hasNativePrompt ? 'Install App' : 'Save App'}</span>
    </button>
  );
}

interface PwaInstallBannerProps {
  install: PwaInstallState;
  onPress?: () => void;
}

/**
 * Prominent glassmorphic hero strip on mobile browsers (and desktop Chrome when installable).
 * Clicking opens the animated bottom sheet on iOS or triggers 1-tap install on Android/Desktop Chrome.
 */
export function PwaInstallBanner({ install, onPress }: PwaInstallBannerProps) {
  if (!install.bannerVisible) return null;

  const handleAction = () => {
    onPress?.();
    void install.installOrOpenSheet();
  };

  return (
    <div
      role="region"
      aria-label="Save Open Science Infra to Home Screen"
      className="glass animate-rise mt-5 flex flex-col gap-3 rounded-2xl border-sky-400/25 bg-sky-500/[0.06] p-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-4 sm:py-3"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <img
          src="/icons/apple-touch-icon.png"
          alt=""
          aria-hidden="true"
          className="h-10 w-10 shrink-0 rounded-[10px] border border-white/[0.14] shadow-[0_6px_18px_rgba(0,0,0,0.45)]"
        />
        <div className="min-w-0 flex-1">
          <p className="text-[13.5px] leading-snug font-semibold text-white">
            Save OSI Lab to your {install.isMobile ? 'Home Screen' : 'device'}
          </p>
          <p className="mt-0.5 text-[12px] leading-snug text-subtle">
            Full-screen app · all {STUDIOS.length} studios work 100% offline.
          </p>
        </div>
        <button
          type="button"
          aria-label="Dismiss install banner"
          onClick={install.dismissBanner}
          className="press-scale inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-muted hover:bg-white/[0.08] hover:text-white sm:hidden"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          disabled={install.installing}
          onClick={handleAction}
          className="press-scale inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-xl bg-sky-400 px-4 text-[13px] font-semibold text-obsidian shadow-[0_6px_20px_rgba(56,189,248,0.28)] hover:bg-sky-300 disabled:opacity-60 sm:w-auto sm:rounded-full sm:px-3.5 sm:text-[12.5px]"
        >
          {install.hasNativePrompt ? (
            <>
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{install.installing ? 'Installing…' : 'Install'}</span>
            </>
          ) : (
            <>
              <Smartphone className="h-3.5 w-3.5" aria-hidden="true" />
              <span>How to Save</span>
            </>
          )}
        </button>
        <button
          type="button"
          aria-label="Dismiss install banner"
          onClick={install.dismissBanner}
          className="press-scale hidden h-10 w-10 shrink-0 items-center justify-center rounded-full text-muted hover:bg-white/[0.08] hover:text-white sm:inline-flex"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

interface InstallAppSheetProps {
  install: PwaInstallState;
}

type GuideTab = 'ios-chrome' | 'ios-safari' | 'android-chrome';

function defaultTabFor(platform: InstallPlatform): GuideTab {
  if (platform === 'ios-chrome') return 'ios-chrome';
  if (platform === 'ios-safari') return 'ios-safari';
  return 'android-chrome';
}

/**
 * Apple-style slide-up bottom sheet that visually shows mobile & desktop Chrome/Safari users
 * how to save Open Science Infra to their Home Screen for full-screen offline use.
 */
export function InstallAppSheet({ install }: InstallAppSheetProps) {
  const [tab, setTab] = useState<GuideTab>(() => defaultTabFor(install.platform));

  useEffect(() => {
    setTab(defaultTabFor(install.platform));
  }, [install.platform]);

  useEffect(() => {
    if (!install.sheetOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') install.closeSheet();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [install]);

  if (!install.sheetOpen) return null;

  const isIosTab = tab === 'ios-chrome' || tab === 'ios-safari';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="install-sheet-title"
      className="fixed inset-0 z-[75] flex items-end justify-center bg-black/75 backdrop-blur-md sm:items-center sm:p-6"
      onClick={install.closeSheet}
    >
      <div
        className="animate-sheet relative max-h-[88dvh] w-full max-w-md overflow-y-auto rounded-t-[28px] border border-white/[0.12] bg-[#0c0f17] px-5 pt-3 pb-[max(env(safe-area-inset-bottom,0px),20px)] shadow-[0_28px_80px_rgba(0,0,0,0.8)] sm:rounded-[28px] sm:pb-6"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Subtle ambient glow behind app icon */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-20 left-1/2 h-48 w-64 -translate-x-1/2 rounded-full opacity-35 blur-3xl"
          style={{
            background: 'radial-gradient(closest-side, rgba(56,189,248,0.65), rgba(167,139,250,0.25), transparent)',
          }}
        />

        {/* Drag indicator */}
        <div aria-hidden="true" className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/[0.2] sm:hidden" />

        {/* Close button */}
        <button
          type="button"
          aria-label="Close install guide"
          onClick={install.closeSheet}
          className="press-scale absolute top-3.5 right-3.5 inline-flex h-10 w-10 items-center justify-center rounded-full border border-white/[0.1] bg-white/[0.05] text-subtle hover:text-white"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>

        {/* Mini Home Screen Icon Preview + Headline */}
        <div className="relative flex flex-col items-center pt-1 text-center">
          <div className="flex flex-col items-center gap-1.5">
            <img
              src="/icons/apple-touch-icon.png"
              alt="OSI Lab app icon"
              className="h-16 w-16 rounded-[16px] border border-white/[0.16] shadow-[0_14px_34px_rgba(0,0,0,0.6)]"
            />
            <span className="font-mono text-[10.5px] font-medium tracking-wide text-subtle">OSI Lab</span>
          </div>

          <h2 id="install-sheet-title" className="mt-3 text-[20px] leading-tight font-bold tracking-[-0.025em] text-white">
            Save OSI Lab to your phone
          </h2>
          <p className="mt-1.5 max-w-xs text-[13px] leading-relaxed text-subtle">
            Add it to your Home Screen once. All {STUDIOS.length} scientific studios launch full-screen and work offline.
          </p>

          {/* 3 benefit pills */}
          <div className="mt-3.5 flex flex-wrap justify-center gap-1.5 font-mono text-[10.5px]">
            <span className="inline-flex items-center gap-1 rounded-full border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 text-ink">
              <Sparkles className="h-3 w-3 text-sky-300" aria-hidden="true" />
              Full-Screen
            </span>
            <span className="inline-flex items-center gap-1 rounded-full border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 text-ink">
              <WifiOff className="h-3 w-3 text-emerald-300" aria-hidden="true" />
              100% Offline
            </span>
            <span className="inline-flex items-center gap-1 rounded-full border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 text-ink">
              <Check className="h-3 w-3 text-violet-300" aria-hidden="true" />
              No App Store
            </span>
          </div>
        </div>

        {/* Browser switcher pill */}
        <div
          role="tablist"
          aria-label="Choose browser"
          className="mt-4 grid grid-cols-3 gap-1 rounded-xl border border-white/[0.09] bg-white/[0.03] p-1"
        >
          {(
            [
              { id: 'ios-chrome', label: 'iOS Chrome' },
              { id: 'ios-safari', label: 'iOS Safari' },
              { id: 'android-chrome', label: 'Android / PC' },
            ] as const
          ).map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(item.id)}
                className={`rounded-lg px-2 py-2 text-[11.5px] font-medium transition-colors ${
                  active
                    ? 'bg-white/[0.12] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]'
                    : 'text-muted hover:text-subtle'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {/* Directional browser cue */}
        {isIosTab && (
          <div className="mt-3.5 flex items-center justify-center gap-2 rounded-xl border border-sky-400/25 bg-sky-400/[0.08] px-3 py-2 text-[12px] font-medium text-sky-200">
            {tab === 'ios-chrome' ? (
              <>
                <ArrowUp className="animate-nudge-up h-4 w-4 shrink-0 text-sky-300" aria-hidden="true" />
                <span>Share button is at the top of Chrome</span>
              </>
            ) : (
              <>
                <ArrowDown className="animate-nudge-down h-4 w-4 shrink-0 text-sky-300" aria-hidden="true" />
                <span>Share button is at the bottom of Safari</span>
              </>
            )}
          </div>
        )}

        {/* Step-by-step instructions */}
        <div className="mt-3.5 space-y-2.5">
          {tab === 'ios-chrome' && (
            <>
              <StepRow
                num={1}
                icon={<Share className="h-4 w-4 text-sky-300" aria-hidden="true" />}
                title="Tap Share in Chrome’s top bar"
                detail="Look for the box with an upward arrow next to the address bar."
              />
              <StepRow
                num={2}
                icon={<PlusSquare className="h-4 w-4 text-violet-300" aria-hidden="true" />}
                title="Scroll and tap “Add to Home Screen”"
                detail="You can add it right from Chrome—no need to switch browsers."
              />
              <StepRow
                num={3}
                icon={<Check className="h-4 w-4 text-emerald-300" aria-hidden="true" />}
                title="Tap “Add” in the top-right corner"
                detail="OSI Lab appears on your Home Screen like a native app."
              />
            </>
          )}

          {tab === 'ios-safari' && (
            <>
              <StepRow
                num={1}
                icon={<Share className="h-4 w-4 text-sky-300" aria-hidden="true" />}
                title="Tap Share in Safari’s bottom toolbar"
                detail="The square icon with an upward arrow at the bottom center."
              />
              <StepRow
                num={2}
                icon={<PlusSquare className="h-4 w-4 text-violet-300" aria-hidden="true" />}
                title="Scroll down and tap “Add to Home Screen”"
                detail="If it isn’t listed yet, scroll to “Edit Actions” to enable it."
              />
              <StepRow
                num={3}
                icon={<Check className="h-4 w-4 text-emerald-300" aria-hidden="true" />}
                title="Tap “Add” in the top-right corner"
                detail="OSI Lab launches full-screen with all 6 studios cached offline."
              />
            </>
          )}

          {tab === 'android-chrome' && (
            <>
              {install.hasNativePrompt && (
                <button
                  type="button"
                  disabled={install.installing}
                  onClick={() => void install.installOrOpenSheet()}
                  className="press-scale flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl bg-sky-400 px-4 text-[14px] font-semibold text-obsidian shadow-[0_10px_28px_rgba(56,189,248,0.35)] hover:bg-sky-300 disabled:opacity-60"
                >
                  <Download className="h-4 w-4" aria-hidden="true" />
                  <span>{install.installing ? 'Installing…' : 'Install Open Science Infra'}</span>
                </button>
              )}
              <StepRow
                num={1}
                icon={<MoreVertical className="h-4 w-4 text-sky-300" aria-hidden="true" />}
                title="Open Chrome’s menu (⋮) or address-bar install icon"
                detail="Top-right corner of Chrome on Android, macOS, Windows, or Linux."
              />
              <StepRow
                num={2}
                icon={<Download className="h-4 w-4 text-emerald-300" aria-hidden="true" />}
                title="Tap “Install app” or “Add to Home screen”"
                detail="Installs OSI Lab as a standalone offline app in one tap."
              />
            </>
          )}
        </div>

        {/* Footer dismiss button */}
        <button
          type="button"
          onClick={install.closeSheet}
          className="press-scale mt-4 flex min-h-11 w-full items-center justify-center rounded-2xl border border-white/[0.1] bg-white/[0.05] text-[13.5px] font-medium text-ink hover:bg-white/[0.09]"
        >
          Maybe later
        </button>
      </div>
    </div>
  );
}

interface StepRowProps {
  num: number;
  icon: React.ReactNode;
  title: string;
  detail: string;
}

function StepRow({ num, icon, title, detail }: StepRowProps) {
  return (
    <div className="flex items-start gap-3 rounded-2xl border border-white/[0.08] bg-white/[0.03] px-3.5 py-2.5 text-left">
      <span className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-white/[0.1] bg-white/[0.05]">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[13px] leading-snug font-semibold text-white">
          <span className="mr-1.5 font-mono text-[11px] text-muted">{num}.</span>
          {title}
        </p>
        <p className="mt-0.5 text-[11.5px] leading-snug text-muted">{detail}</p>
      </div>
    </div>
  );
}
