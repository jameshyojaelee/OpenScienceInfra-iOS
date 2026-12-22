import type { HandoffPayload, PickedFile } from '@osi/mobile-kit';

/**
 * Browser-preview fixtures. Used ONLY when no Tauri IPC bridge exists
 * (`npm run dev:hub`, Playwright); never as a fallback for failed native calls.
 */
export const MOCK_HANDOFFS: readonly HandoffPayload[] = [
  {
    handoffId: 'preview-handoff-gates',
    fromStudio: 'flowcyto',
    toStudio: 'sigcurve',
    mimeType: 'application/x-prism-pzfx',
    label: 'CD8+ IFN-γ gate frequencies (n = 12)',
    fileName: 'cd8-ifng-gates.pzfx',
    filePath: 'OSI-Vault/Handoff/preview-handoff-gates/cd8-ifng-gates.pzfx',
    createdAtIso: '2026-12-22T09:12:00.000Z',
  },
  {
    handoffId: 'preview-handoff-blot',
    fromStudio: 'pixelogy',
    toStudio: 'figsmith',
    mimeType: 'image/tiff',
    label: 'Western blot, β-actin normalized',
    fileName: 'western-actin.tiff',
    filePath: 'OSI-Vault/Handoff/preview-handoff-blot/western-actin.tiff',
    createdAtIso: '2026-12-21T17:40:00.000Z',
  },
  {
    handoffId: 'preview-handoff-map',
    fromStudio: 'pstash',
    toStudio: 'figsmith',
    mimeType: 'image/svg+xml',
    label: 'pUC19-EGFP plasmid map',
    fileName: 'pUC19-EGFP.svg',
    filePath: 'OSI-Vault/Handoff/preview-handoff-map/pUC19-EGFP.svg',
    createdAtIso: '2026-12-20T14:05:00.000Z',
  },
];

const file = (folder: string, name: string, sizeBytes: number): PickedFile => {
  const dot = name.lastIndexOf('.');
  return {
    path: `OSI-Vault/${folder}/${name}`,
    name,
    extension: dot >= 0 ? name.slice(dot + 1).toLowerCase() : '',
    sizeBytes,
  };
};

export const MOCK_VAULT_FILES: readonly PickedFile[] = [
  file('Plasmids', 'pUC19-EGFP.dna', 48_210),
  file('Plasmids', 'pLKO.1-shTP53.gb', 31_877),
  file('Plasmids', 'Sanger_clone3_F.ab1', 212_640),
  file('Cytometry', 'PBMC_stim_CD8.fcs', 18_402_311),
  file('Cytometry', 'Tcell_panel.wsp', 402_118),
  file('Imaging', 'HeLa_confocal_z42.ome.tif', 148_220_014),
  file('Imaging', 'western_actin.tiff', 6_440_210),
  file('Chemistry', 'ibrutinib_scaffold.chemz', 84_102),
  file('Chemistry', 'compound12_1H.jdx', 1_204_998),
  file('Stats', 'IC50_dose_response.pzfx', 96_310),
  file('Stats', 'qPCR_ddCt.csv', 12_008),
  file('Figures', 'Fig2_mechanism.figsmith', 2_310_442),
];
