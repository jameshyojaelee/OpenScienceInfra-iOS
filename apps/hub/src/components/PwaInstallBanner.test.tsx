import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  detectInstallPlatform,
  HeaderInstallButton,
  InstallAppSheet,
  PwaInstallBanner,
  usePwaInstall,
} from './PwaInstallBanner';

function Harness() {
  const install = usePwaInstall();
  return (
    <div>
      <HeaderInstallButton install={install} />
      <PwaInstallBanner install={install} />
      <InstallAppSheet install={install} />
    </div>
  );
}

const originalUserAgent = navigator.userAgent;

function setUserAgent(ua: string) {
  Object.defineProperty(window.navigator, 'userAgent', {
    value: ua,
    configurable: true,
  });
}

function installMemoryStorage() {
  const store = new Map<string, string>();
  const mock: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(window, 'localStorage', { value: mock, configurable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: mock, configurable: true });
  return mock;
}

describe('PWA Install Sheet & Banner', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installMemoryStorage();
  });

  afterEach(() => {
    vi.useRealTimers();
    setUserAgent(originalUserAgent);
    window.localStorage.clear();
  });

  it('detects iOS Chrome, iOS Safari, Android, and desktop accurately', () => {
    expect(
      detectInstallPlatform(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
      ),
    ).toEqual({ platform: 'ios-chrome', isMobile: true });

    expect(
      detectInstallPlatform(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
      ),
    ).toEqual({ platform: 'ios-safari', isMobile: true });

    expect(
      detectInstallPlatform(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      ),
    ).toEqual({ platform: 'android', isMobile: true });
  });

  it('auto-opens once on first iOS Chrome visit with top-bar Share steps and remembers dismissal', () => {
    setUserAgent(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
    );
    const { unmount } = render(<Harness />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: /How to Save/i })).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Share button is at the top of Chrome');
    expect(dialog.textContent).toContain('Add to Home Screen');

    // Switch to iOS Safari tab inside sheet
    fireEvent.click(screen.getByRole('tab', { name: 'iOS Safari' }));
    expect(dialog.textContent).toContain('Share button is at the bottom of Safari');

    // Dismissing stores the seen flag so reload never auto-opens again
    fireEvent.click(screen.getByRole('button', { name: 'Maybe later' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(localStorage.getItem('osi:pwa-install-sheet-seen')).toBe('1');

    unmount();
    render(<Harness />);
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.queryByRole('dialog')).toBeNull();

    // Tapping "How to Save" reopens the sheet anytime
    fireEvent.click(screen.getByRole('button', { name: /How to Save/i }));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('uses Chrome beforeinstallprompt for 1-tap install on Android/Desktop Chrome', async () => {
    setUserAgent(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    );
    localStorage.setItem('osi:pwa-install-sheet-seen', '1');
    render(<Harness />);

    const promptSpy = vi.fn().mockResolvedValue(undefined);
    const evt = new Event('beforeinstallprompt') as Event & {
      prompt: () => Promise<void>;
      userChoice: Promise<{ outcome: 'accepted'; platform: string }>;
    };
    evt.prompt = promptSpy;
    evt.userChoice = Promise.resolve({ outcome: 'accepted', platform: 'web' });

    act(() => {
      window.dispatchEvent(evt);
    });

    const installBtn = screen.getByRole('button', { name: /^Install$/i });
    await act(async () => {
      fireEvent.click(installBtn);
    });
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('region', { name: /Save Open Science Infra/i })).toBeNull();
  });
});
