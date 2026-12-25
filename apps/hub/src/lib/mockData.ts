import type { HandoffPayload, PickedFile } from '@osi/mobile-kit';

/**
 * Browser-preview fixtures. Used ONLY when no Tauri IPC bridge exists
 * (`npm run dev:hub`, Playwright); never as a fallback for failed native calls.
 */
export const MOCK_HANDOFFS: readonly HandoffPayload[] = [
  {
    schemaVersion: 'osi-handoff-v2',
    protocol: 'osi-handoff-v2',
    handoffId: 'preview-handoff-gates',
    fromStudio: 'flowcyto',
    toStudio: 'sigcurve',
    fromApp: 'flowcyto',
    toApp: 'sigcurve',
    payloadContract: 'osi.table/1',
    mimeType: 'application/x-prism-pzfx',
    label: 'CD8+ IFN-γ gate frequencies (n = 12)',
    artifactId: '01950000-0000-7000-8000-000000000101',
    fileName: 'cd8-ifng-gates.pzfx',
    filePath: 'OSI-Vault/Handoff/preview-handoff-gates/payload/cd8-ifng-gates.pzfx',
    sizeBytes: 18_432,
    rawSha256: '4a8f91e02b7c3d56e1890a4fc2b17e93d5081a6bc4e2970f13d8c6a5b29e4011',
    sha256: '4a8f91e02b7c3d56e1890a4fc2b17e93d5081a6bc4e2970f13d8c6a5b29e4011',
    provenance: {
      sourceSha256: '4a8f91e02b7c3d56e1890a4fc2b17e93d5081a6bc4e2970f13d8c6a5b29e4011',
      rawInputSha256s: [
        '91c4e2b80f3a7d156c82e09b4a3d7f1285e6c0b9a4f21d37e8c5b60a19f4d201',
        '72d5f3c91a4b8e267d93f10c5b4e802396f7d1cab5032e48f9d6c71b20a5e302',
      ],
    },
    rawInputSha256s: [
      '91c4e2b80f3a7d156c82e09b4a3d7f1285e6c0b9a4f21d37e8c5b60a19f4d201',
      '72d5f3c91a4b8e267d93f10c5b4e802396f7d1cab5032e48f9d6c71b20a5e302',
    ],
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
    schemaVersion: 'osi-handoff-v2',
    protocol: 'osi-handoff-v2',
    handoffId: 'preview-handoff-map',
    fromStudio: 'pstash',
    toStudio: 'figsmith',
    fromApp: 'pstash',
    toApp: 'figsmith',
    payloadContract: 'osi.panel.svg/1',
    mimeType: 'image/svg+xml',
    label: 'pUC19-EGFP plasmid map',
    artifactId: '01950000-0000-7000-8000-000000000103',
    fileName: 'pUC19-EGFP.svg',
    filePath: 'OSI-Vault/Handoff/preview-handoff-map/payload/pUC19-EGFP.svg',
    sizeBytes: 14_920,
    rawSha256: 'b7e3c9105f2a84d61c39e07b4d2a68f5910c3e7ab4d82516f09e3c7b2a518d44',
    sha256: 'b7e3c9105f2a84d61c39e07b4d2a68f5910c3e7ab4d82516f09e3c7b2a518d44',
    cleanSha256: 'e391a6d408c27b5f1940e8d36a2c7b9504f1e8a2c73b9d6051e4a8c27b39f510',
    provenance: {
      sourceSha256: 'b7e3c9105f2a84d61c39e07b4d2a68f5910c3e7ab4d82516f09e3c7b2a518d44',
      rawInputSha256s: ['5c18a3f90d2e7b4618c9f0a34d2e7b8591c03f6ad4b82e17f09a3c6b2d518e77'],
    },
    rawInputSha256s: ['5c18a3f90d2e7b4618c9f0a34d2e7b8591c03f6ad4b82e17f09a3c6b2d518e77'],
    createdAtIso: '2026-12-20T14:05:00.000Z',
  },
];

const file = (folder: string, name: string, sizeBytes: number, sha256: string): PickedFile => {
  const dot = name.lastIndexOf('.');
  return {
    path: `OSI-Vault/${folder}/${name}`,
    name,
    extension: dot >= 0 ? name.slice(dot + 1).toLowerCase() : '',
    sizeBytes,
    sha256,
  };
};

export const MOCK_VAULT_FILES: readonly PickedFile[] = [
  file('Plasmids', 'pUC19-EGFP.dna', 48_210, '5c18a3f90d2e7b4618c9f0a34d2e7b8591c03f6ad4b82e17f09a3c6b2d518e77'),
  file('Plasmids', 'pLKO.1-shTP53.gb', 31_877, '8f24d1b6c9e03a7541b8d2e96f0c3a5718e4b9d20a6c7f3851d9e2b4c7a06182'),
  file('Plasmids', 'Sanger_clone3_F.ab1', 212_640, '19a7c3e5b8d02f4691c8e3a75b2d90f4681c3e5a7b9d20468f1c3e5a7b9d2043'),
  file('Cytometry', 'PBMC_stim_CD8.fcs', 18_402_311, '91c4e2b80f3a7d156c82e09b4a3d7f1285e6c0b9a4f21d37e8c5b60a19f4d201'),
  file('Cytometry', 'Tcell_panel.wsp', 402_118, '72d5f3c91a4b8e267d93f10c5b4e802396f7d1cab5032e48f9d6c71b20a5e302'),
  file('Imaging', 'HeLa_confocal_z42.ome.tif', 148_220_014, '3e8b19c4d7f02a6581b9e3c74a2d6f0891c5e3b7a4d820659f1b3e7c4a2d6f08'),
  file('Imaging', 'western_actin.tiff', 6_440_210, '6d4f28a1c9e30b7542d8f1a69c3e7b0584d2f9a1c6e30b7542d8f1a69c3e7b09'),
  file('Chemistry', 'ibrutinib_scaffold.chemz', 84_102, 'a2c7e9f10b4d836591a2c7e9f10b4d836591a2c7e9f10b4d836591a2c7e9f110'),
  file('Chemistry', 'compound12_1H.jdx', 1_204_998, 'c4e8a2d60f1b937582c4e8a2d60f1b937582c4e8a2d60f1b937582c4e8a2d611'),
  file('Stats', 'IC50_dose_response.pzfx', 96_310, 'd7f1b5c93a2e840619d7f1b5c93a2e840619d7f1b5c93a2e840619d7f1b5c912'),
  file('Stats', 'qPCR_ddCt.csv', 12_008, 'e9a3c7d15b4f062831e9a3c7d15b4f062831e9a3c7d15b4f062831e9a3c7d113'),
  file('Figures', 'Fig2_mechanism.figsmith', 2_310_442, 'f1b5d9e37c6a284053f1b5d9e37c6a284053f1b5d9e37c6a284053f1b5d9e314'),
];
