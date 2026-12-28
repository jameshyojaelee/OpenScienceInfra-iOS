import { osiPlatform } from '@osi/mobile-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNativePlatform } from './platform';
import { buildBatchRefsManifest } from './routing';

function selectFiles(names: string[]) {
  const files = names.map((name, i) => {
    const bytes = new TextEncoder().encode(`mm\n${18 + i}\n`);
    return Object.assign(new File([bytes], name), { arrayBuffer: async () => bytes.buffer });
  });
  vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
    Object.defineProperty(this, 'files', { value: files });
    this.dispatchEvent(new Event('change'));
  });
}

describe('desktop document picker fallback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ['plot.csv', 'plot.csv', 'sigcurve', 'plot.csv'],
    ['run?2.csv', 'run_2.csv', 'sigcurve', 'run_2.csv'],
    ['notes.unknownext', 'notes.unknownext', 'handoff', 'Imports/notes.unknownext'],
  ])('keeps the bytes for %s and %s separate across imports', async (first, second, target, existing) => {
    vi.stubGlobal('__OSI_HOST__', { platform: 'macos' });
    vi.spyOn(osiPlatform, 'pickFiles').mockRejectedValue('pick_files is not available on this platform');
    selectFiles([first, second]);
    const prior = `${target}/${existing}`;
    const vault = new Map([[prior, 'mm\n17\n']]);
    vi.spyOn(osiPlatform, 'vaultWriteBytes').mockImplementation(async (studio, relativeName, payload) => {
      const path = `${studio}/${relativeName}`;
      const name = relativeName.split('/').at(-1)!;
      const data = atob(payload);
      vault.set(path, data);
      return { path, name, extension: name.split('.').at(-1)!, sizeBytes: data.length };
    });

    const platform = createNativePlatform();
    const files = await platform.pickFiles([]);
    const batch = buildBatchRefsManifest('test', target, files);
    const again = await platform.pickFiles([]);
    expect(batch.files.map((f) => vault.get(f.path))).toEqual(['mm\n18\n', 'mm\n19\n']);
    expect(vault.get(prior)).toBe('mm\n17\n');
    expect(again.map((f) => vault.get(f.path))).toEqual(['mm\n18\n', 'mm\n19\n']);
    expect(vault.size).toBe(5);
    for (const file of files) {
      expect(file.name).toBe(second);
      expect(file.path.startsWith(target === 'handoff' ? 'handoff/Imports/' : `${target}/`)).toBe(true);
    }
  });
});
