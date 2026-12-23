import { OKABE_ITO } from './runs';

/** "Your Lab" starter packs: pick a kind of lab, get the apps for its everyday tasks. */

export type StarterPackId = 'immunology' | 'cell_biology' | 'molecular_cloning' | 'histology' | 'medchem';

export interface StarterPackApp {
  slug: string;
  name: string;
  /** Lives in its own repository. The Hub links to it and does not ship it in the pack. */
  external?: true;
}

export interface StarterPack {
  id: StarterPackId;
  name: string;
  /** What the lab wants done, in their words. */
  tasks: readonly string[];
  apps: readonly StarterPackApp[];
  /** File types this pack starts from. */
  extensions: readonly string[];
  /** Always one of `OKABE_ITO`. */
  accentHex: string;
  seriesHex: readonly string[];
  privacyTier: 'summary_only' | 'strict_offline';
}

const FLOWCYTO: StarterPackApp = { slug: 'flowcyto', name: 'FlowCyto' };
const SIGCURVE: StarterPackApp = { slug: 'sigcurve', name: 'SigCurve' };
const FIGSMITH: StarterPackApp = { slug: 'figsmith', name: 'FigSmith' };
const PIXELOGY: StarterPackApp = { slug: 'pixelogy', name: 'Pixelogy' };

const [ORANGE, SKY, GREEN, , BLUE, VERMILION, PURPLE] = OKABE_ITO;

export const STARTER_PACKS: readonly StarterPack[] = [
  {
    id: 'immunology',
    name: 'Immunology',
    tasks: ['Gate flow cytometry samples', 'Fit cytokine curves', 'Assemble figure panels'],
    apps: [FLOWCYTO, SIGCURVE, FIGSMITH],
    extensions: ['fcs', 'csv', 'pzfx'],
    accentHex: SKY,
    seriesHex: [SKY, ORANGE, GREEN],
    privacyTier: 'summary_only',
  },
  {
    id: 'cell_biology',
    name: 'Cell Biology',
    tasks: ['Measure microscopy images', 'Count live and dead cells', 'Plot proliferation'],
    apps: [PIXELOGY, { slug: 'cytocount', name: 'CytoCount', external: true }, SIGCURVE],
    extensions: ['tif', 'png', 'heic', 'csv'],
    accentHex: GREEN,
    seriesHex: [GREEN, VERMILION, BLUE],
    privacyTier: 'summary_only',
  },
  {
    id: 'molecular_cloning',
    name: 'Molecular Cloning',
    tasks: ['Draw plasmid maps', 'Check Sanger reads', 'Quantify gels and qPCR'],
    apps: [{ slug: 'pstash', name: 'pStash' }, { slug: 'lab-skills', name: 'Lab Skills (qPCR and gel)' }, FIGSMITH],
    extensions: ['gb', 'dna', 'ab1', 'csv'],
    accentHex: PURPLE,
    seriesHex: [PURPLE, SKY, ORANGE],
    privacyTier: 'summary_only',
  },
  {
    id: 'histology',
    name: 'Histology',
    tasks: ['Open whole-slide images offline', 'Measure calibrated regions', 'Build figure panels'],
    apps: [PIXELOGY, FIGSMITH],
    extensions: ['svs', 'ndpi', 'qptiff', 'tif'],
    accentHex: VERMILION,
    seriesHex: [VERMILION, BLUE],
    privacyTier: 'strict_offline',
  },
  {
    id: 'medchem',
    name: 'MedChem',
    tasks: ['Build SAR tables', 'Check 1D NMR', 'Fit IC50 dose-response curves'],
    apps: [{ slug: 'bondsmith', name: 'BondSmith' }, SIGCURVE, FIGSMITH],
    extensions: ['mol', 'sdf', 'jdx', 'csv'],
    accentHex: ORANGE,
    seriesHex: [ORANGE, BLUE, GREEN],
    privacyTier: 'summary_only',
  },
];

export function findStarterPack(id: string): StarterPack | null {
  return STARTER_PACKS.find((p) => p.id === id) ?? null;
}
