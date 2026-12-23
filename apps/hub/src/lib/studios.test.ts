import { describe, expect, it } from 'vitest';
import { countByDiscipline, filterStudios, hexToRgba, REGISTRY, STUDIOS, type StudioEntry } from './studios';
import { groupVaultFiles, vaultFolderOf } from './vault';
import { MOCK_VAULT_FILES } from './mockData';
import { fixtureStudios, SEVENTH_STUDIO } from '../test/fixtures';

describe('generated studios.json registry', () => {
  it('conforms to the merged manifest shape', () => {
    expect(REGISTRY.host.bundleId).toBe('com.openscienceinfra.app');
    expect(STUDIOS.length).toBeGreaterThan(0);
    for (const s of STUDIOS) {
      expect(s.schemaVersion).toBe(1);
      expect(['biology', 'chemistry', 'analysis']).toContain(s.discipline);
      expect(s.accentHex).toMatch(/^#[0-9a-f]{6}$/i);
      const isR2Lazy = (s as StudioEntry & { deliveryMode?: string }).deliveryMode === 'r2-lazy';
      const validEntry = isR2Lazy
        ? s.entry.startsWith(`https://bundles.openscienceinfra.com/${s.slug}/`)
        : s.entry.startsWith(`./studios/${s.slug}/`);
      expect(validEntry).toBe(true);
      expect(typeof s.bundled).toBe('boolean');
    }
  });
});

describe('discipline filtering', () => {
  const studios = fixtureStudios();

  it('"all" returns every studio in registry order', () => {
    expect(filterStudios(studios, 'all').map((s) => s.slug)).toEqual(studios.map((s) => s.slug));
  });

  it.each(['biology', 'chemistry', 'analysis'] as const)('"%s" returns only that discipline', (d) => {
    const out = filterStudios(studios, d);
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((s) => s.discipline === d)).toBe(true);
    expect(out.length).toBe(studios.filter((s) => s.discipline === d).length);
  });

  it('places App #7 under its declared discipline', () => {
    expect(filterStudios(studios, 'chemistry').map((s) => s.slug)).toContain(SEVENTH_STUDIO.slug);
    expect(filterStudios(studios, 'biology').map((s) => s.slug)).not.toContain(SEVENTH_STUDIO.slug);
  });

  it('counts per discipline add up to the total', () => {
    const c = countByDiscipline(studios);
    expect(c.biology + c.chemistry + c.analysis).toBe(c.all);
    expect(c.all).toBe(studios.length);
  });
});

describe('vault grouping', () => {
  it('derives the top-level folder under the vault root', () => {
    expect(vaultFolderOf('OSI-Vault/Imaging/a.tif')).toBe('Imaging');
    expect(vaultFolderOf('/var/mobile/Containers/Data/Application/X/Documents/OSI-Vault/Imaging/run1/z/a.tif')).toBe('Imaging');
    expect(vaultFolderOf('/Documents/OSI-Vault/Stats/vault/x.csv')).toBe('Stats');
    expect(vaultFolderOf('/Vault/Plasmids/p.dna')).toBe('Plasmids');
    expect(vaultFolderOf('OSI-Vault/a.tif')).toBe('Other');
    expect(vaultFolderOf('a.tif')).toBe('Other');
  });

  it('hides handoff payloads but keeps Handoff/Imports', () => {
    expect(vaultFolderOf('/Docs/OSI-Vault/Handoff/3f2a/gates.pzfx')).toBeNull();
    expect(vaultFolderOf('/Docs/OSI-Vault/Handoff/Imports/odd.xyz')).toBe('Imports');
  });

  it('groups nested absolute vault paths by top-level folder, Imports and Other last', () => {
    const root = '/var/mobile/Documents/OSI-Vault';
    const files = [
      { path: `${root}/Handoff/Imports/notes.weird`, name: 'notes.weird', extension: 'weird', sizeBytes: 1 },
      { path: `${root}/Handoff/0b1c/gates.pzfx`, name: 'gates.pzfx', extension: 'pzfx', sizeBytes: 1 },
      { path: `${root}/Imaging/exp7/cells.ome.tif`, name: 'cells.ome.tif', extension: 'tif', sizeBytes: 1 },
      { path: `${root}/Chemistry/nmr/1/fid`, name: 'fid', extension: '', sizeBytes: 1 },
      { path: `${root}/Plasmids/pUC19.dna`, name: 'pUC19.dna', extension: 'dna', sizeBytes: 1 },
      { path: `${root}/loose.csv`, name: 'loose.csv', extension: 'csv', sizeBytes: 1 },
    ];
    const groups = groupVaultFiles(files, STUDIOS);
    expect(groups.map((g) => g.folder)).toEqual(['Plasmids', 'Imaging', 'Chemistry', 'Imports', 'Other']);
    const chem = groups.find((g) => g.folder === 'Chemistry')!;
    expect(chem.files[0]?.studio?.slug).toBe('bondsmith'); // no extension: falls back to folder owner
    expect(groups.find((g) => g.folder === 'Imports')!.files[0]?.studio).toBeNull();
    expect(groups.find((g) => g.folder === 'Other')!.files[0]?.studio?.slug).toBe('sigcurve');
  });

  it('groups the preview vault into the six canonical folders, each routed to its owner', () => {
    const groups = groupVaultFiles(MOCK_VAULT_FILES, STUDIOS);
    expect(groups.map((g) => g.folder)).toEqual(['Plasmids', 'Cytometry', 'Imaging', 'Chemistry', 'Stats', 'Figures']);
    for (const g of groups) {
      for (const v of g.files) expect(v.studio?.slug).toBe(g.owner?.slug);
    }
  });
});

it('hexToRgba converts and falls back safely', () => {
  expect(hexToRgba('#a78bfa', 0.5)).toBe('rgba(167, 139, 250, 0.5)');
  expect(hexToRgba('#fff', 1)).toBe('rgba(255, 255, 255, 1)');
  expect(hexToRgba('nope', 1)).toBe('rgba(96, 165, 250, 1)');
});
