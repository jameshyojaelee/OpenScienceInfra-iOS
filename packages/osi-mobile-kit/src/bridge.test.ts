import { afterEach, describe, expect, it, vi } from 'vitest';
import { getOsiHost, invokeOsiPlatform, invokeStudio, isOsiMobileHost, osiPlatform } from './bridge';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('@osi/mobile-kit bridge', () => {
  it('reports no host and no IPC outside Tauri', async () => {
    expect(getOsiHost()).toBeNull();
    expect(isOsiMobileHost()).toBe(false);
    await expect(invokeOsiPlatform('get_system_info')).rejects.toThrow(/unavailable/);
  });

  it('namespaces shared platform commands as plugin:osi-platform|<cmd>', async () => {
    const invoke = vi.fn(async () => true);
    vi.stubGlobal('window', { __TAURI__: { core: { invoke } } });
    await osiPlatform.setStrictOffline(true);
    expect(invoke).toHaveBeenCalledWith('plugin:osi-platform|set_strict_offline', { enabled: true });
  });

  it('namespaces studio commands only inside the OSI host', async () => {
    const invoke = vi.fn(async () => null);
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    await invokeStudio('pstash', 'open_file', { path: 'a.dna' });
    expect(invoke).toHaveBeenLastCalledWith('open_file', { path: 'a.dna' });

    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke }, __OSI_HOST__: { studioSlug: 'pstash' } });
    await invokeStudio('pstash', 'open_file', { path: 'a.dna' });
    expect(invoke).toHaveBeenLastCalledWith('plugin:pstash|open_file', { path: 'a.dna' });
  });

  it('swallows haptic failures', async () => {
    await expect(osiPlatform.triggerHaptic('success')).resolves.toBeUndefined();
  });
});
