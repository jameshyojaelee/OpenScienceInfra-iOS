import { describe, expect, it } from 'vitest';
import { OKABE_ITO } from './runs';
import { STARTER_PACKS, findStarterPack } from './starterPacks';

describe('starter packs', () => {
  it('lists the five labs with their apps', () => {
    expect(STARTER_PACKS.map((p) => [p.name, p.apps.map((a) => a.slug)])).toEqual([
      ['Immunology', ['flowcyto', 'sigcurve', 'figsmith']],
      ['Cell Biology', ['pixelogy', 'cytocount', 'sigcurve']],
      ['Molecular Cloning', ['pstash', 'lab-skills', 'figsmith']],
      ['Histology', ['pixelogy', 'figsmith']],
      ['MedChem', ['bondsmith', 'sigcurve', 'figsmith']],
    ]);
  });

  it('uses only okabe-ito colours, one per app, with distinct pack accents', () => {
    for (const pack of STARTER_PACKS) {
      for (const hex of [pack.accentHex, ...pack.seriesHex]) expect(OKABE_ITO).toContain(hex);
      expect(new Set(pack.seriesHex).size).toBe(pack.apps.length);
    }
    expect(new Set(STARTER_PACKS.map((p) => p.accentHex)).size).toBe(5);
  });

  it('marks CytoCount as an external reference and nothing else', () => {
    expect(STARTER_PACKS.flatMap((p) => p.apps).filter((a) => a.external).map((a) => a.slug)).toEqual(['cytocount']);
  });

  it('keeps only histology strictly offline', () => {
    expect(STARTER_PACKS.filter((p) => p.privacyTier === 'strict_offline').map((p) => p.id)).toEqual(['histology']);
  });

  it('finds a pack by ID', () => {
    expect(findStarterPack('medchem')?.name).toBe('MedChem');
    expect(findStarterPack('nope')).toBeNull();
  });
});
