import { vi } from 'vitest';
import type { HandoffPayload, PickedFile } from '@osi/mobile-kit';
import type { HubPlatform } from '../lib/platform';
import { STUDIOS, type StudioEntry } from '../lib/studios';

/** A made-up App #7 that exists only in this fixture: proves the UI is registry-driven. */
export const SEVENTH_STUDIO: StudioEntry = {
  schemaVersion: 1,
  slug: 'spectrolab',
  name: 'SpectroLab',
  version: '0.0.1',
  discipline: 'chemistry',
  tagline: 'UV-Vis, FTIR & Raman spectroscopy',
  replaces: 'OPUS & Spectragryph',
  accentHex: '#34d399',
  icon: null,
  entry: './studios/spectrolab/index.html',
  pluginName: 'spectrolab',
  urlScheme: 'spectrolab',
  supportedExtensions: ['spc', 'spa', 'ome.zarr'],
  handoffIn: ['text/csv'],
  handoffOut: ['image/svg+xml'],
  minRamMb: 256,
  supportsApplePencil: false,
  requiresCamera: true,
  requiresVideoExport: false,
  odrPacks: [],
  bundled: true,
};

/** Every generated studio forced to local `bundled` entry (so unit tests stay invariant across R2 builds), plus App #7. */
export function fixtureStudios(): StudioEntry[] {
  return [
    ...STUDIOS.map((s) => ({
      ...s,
      entry: `./studios/${s.slug}/index.html`,
      bundled: true,
      deliveryMode: undefined,
    })),
    SEVENTH_STUDIO,
  ];
}

export const FIXTURE_HANDOFF: HandoffPayload = {
  handoffId: 'h_42',
  fromStudio: 'flowcyto',
  toStudio: 'sigcurve',
  mimeType: 'application/x-prism-pzfx',
  label: 'Gate frequencies',
  fileName: 'gates.pzfx',
  filePath: 'OSI-Vault/Handoff/h_42/gates.pzfx',
  createdAtIso: '2026-12-22T09:00:00.000Z',
};

export const FIXTURE_VAULT: PickedFile[] = [
  { path: 'OSI-Vault/Plasmids/pUC19.dna', name: 'pUC19.dna', extension: 'dna', sizeBytes: 4000 },
  { path: 'OSI-Vault/Imaging/cells.ome.tif', name: 'cells.ome.tif', extension: 'tif', sizeBytes: 9000 },
];

export function fakePlatform(overrides: Partial<HubPlatform> = {}): HubPlatform {
  return {
    mode: 'native',
    getSystemInfo: vi.fn(async () => ({
      deviceClass: 'ipad' as const,
      osVersion: '18.2',
      memoryTierMb: 8192,
      safeAreaInsets: { top: 24, right: 0, bottom: 20, left: 0 },
      vaultRoot: 'OSI-Vault',
      strictOffline: false,
      applePencilSupported: true,
    })),
    setStrictOffline: vi.fn(async (enabled: boolean) => enabled),
    pickFiles: vi.fn(async () => []),
    pickFolder: vi.fn(async () => null),
    listHandoffs: vi.fn(async () => [FIXTURE_HANDOFF]),
    vaultList: vi.fn(async () => FIXTURE_VAULT),
    haptic: vi.fn(),
    onHandoffReceived: vi.fn(() => () => {}),
    onOpenFile: vi.fn(() => () => {}),
    ...overrides,
  };
}
