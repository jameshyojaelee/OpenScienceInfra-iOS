/**
 * Web PWA R2 Decoupling & Registry v2 Client Loader / Verifier (`app.openscienceinfra.com`).
 *
 * Implements:
 * - Lazy Tier-0 bundle resolution (Cloudflare R2 CDN with automatic GitHub Pages fallback)
 * - "Open in Desktop" (`openscienceinfra://open?...`) deep links
 * - Client-side TUF-style registry checks (schema, expiration, monotonic rollback, revocation,
 *   and SHA-256 bundle integrity)
 * - Ed25519 signature verification, only when the caller supplies trusted keys. Without keys a
 *   catalog is reported as `unverified_preview`, never as verified.
 * - Permission escalation diffing requiring explicit user re-consent on upgrade
 */

import type { OsiPrivacyFloor, OsiStorePermissions } from '@osi/mobile-kit';
import { canonicalJson } from './runs';

export type RegistryRuntime =
  | 'web-wasm'
  | 'mcp-stdio'
  | 'mcp-http'
  | 'native-sidecar'
  | 'uv-python'
  | 'cli';

export type RegistryTier = 'A' | 'B' | 'C';
export type RegistryDiscipline = 'biology' | 'chemistry' | 'analysis';
export type RuntimeLane = 'tier-0' | 'tier-1' | 'tier-2';

export interface RegistryPlatformArtifact {
  url: string;
  sizeBytes: number;
  sha256: string;
}

export interface RegistrySignature {
  keyId: string;
  sigHex: string;
}

export interface RegistrySigning {
  targetsVersion: number;
  expiresIso: string;
  signatures: RegistrySignature[];
}

export interface RegistryProvenance {
  repo: string;
  commit: string;
  attestation?: string;
}

export interface RegistryAppPermissions extends OsiStorePermissions {
  privacyFloor: OsiPrivacyFloor;
}

export interface RegistryAppEntry {
  id: string;
  version: string;
  tier: RegistryTier;
  discipline: RegistryDiscipline;
  engineOwner: string;
  runtime: RegistryRuntime;
  description: string;
  tags: string[];
  minHostVersion: string;
  platforms: Record<string, RegistryPlatformArtifact>;
  manifestSha256: string;
  toolManifestSha256: string;
  provenance?: RegistryProvenance;
  revoked?: boolean;
  /** Optional display metadata used by Store UI (omitted from strict registry.v2 JSON). */
  displayName?: string;
  accentHex?: string;
  externalReference?: boolean;
  permissions?: RegistryAppPermissions;
}

export interface RegistryV2 {
  schemaVersion: 'registry.v2';
  generatedAtIso: string;
  signing: RegistrySigning;
  apps: RegistryAppEntry[];
}

export type RegistryErrorCode =
  | 'INVALID_SCHEMA'
  | 'MISSING_SIGNATURES'
  | 'INVALID_SIGNATURE'
  | 'REGISTRY_EXPIRED'
  | 'ROLLBACK_REJECTED'
  | 'HASH_MISMATCH'
  | 'APP_REVOKED';

export interface InstallVerificationResult {
  ok: boolean;
  code?: RegistryErrorCode;
  message?: string;
  targetsVersion?: number;
  computedSha256?: string;
  expectedSha256?: string;
  revokedAppIds?: string[];
}

/**
 * - `verified`: a trusted Ed25519 key signed this exact catalog.
 * - `unverified_preview`: nobody checked the signature. Fine for browsing, not for installing.
 * - `invalid`: the signature was checked and refused, or the catalog is malformed.
 */
export type RegistrySignatureStatus = 'verified' | 'unverified_preview' | 'invalid';

export interface RegistryVerificationResult extends InstallVerificationResult {
  signatureStatus: RegistrySignatureStatus;
}

export interface PermissionDiffResult {
  escalated: boolean;
  requiresReconsent: boolean;
  addedVaultRead: string[];
  addedVaultWrite: string[];
  addedNetworkAllowlist: string[];
  subprocessEscalated: boolean;
  privacyFloorRelaxed: boolean;
  fromPrivacyFloor: OsiPrivacyFloor;
  toPrivacyFloor: OsiPrivacyFloor;
  reasons: string[];
}

export interface BundleResolution {
  appId: string;
  version: string;
  source: 'r2' | 'github-pages';
  url: string;
  r2Url: string;
  githubFallbackUrl: string;
  desktopDeepLink: string;
  externalReference: boolean;
}

export interface DesktopDeepLinkOptions {
  filePath?: string;
  handoffId?: string;
  runId?: string;
}

export interface ResolveStudioBundleOptions extends DesktopDeepLinkOptions {
  registry?: RegistryV2;
  r2Reachable?: boolean;
  r2Configured?: boolean;
  r2Origin?: string;
}

export interface VerifyRegistryOptions {
  nowIso?: string;
  storedTargetsVersion?: number;
  targetAppId?: string;
  allowRevokedInCatalog?: boolean;
}

/**
 * Ed25519 public keys by `keyId`: 64 hex characters, or the 32 bytes as the desktop host's
 * `trusted_keys.json` stores them.
 */
export type TrustedRegistryKeys = Readonly<Record<string, string | readonly number[] | Uint8Array>>;

export interface VerifySignedRegistryOptions extends VerifyRegistryOptions {
  trustedKeys?: TrustedRegistryKeys;
  /** Refuse the catalog unless a trusted key signed it. Implied by `trustedKeys`. */
  requireSignature?: boolean;
}

export const R2_BUNDLES_ORIGIN = 'https://bundles.openscienceinfra.com';
export const GITHUB_PAGES_ORIGIN = 'https://jameshyojaelee.github.io';

export const GITHUB_REPO_BY_APP_ID: Readonly<Record<string, string>> = {
  pstash: 'pStash',
  flowcyto: 'FlowCyto',
  pixelogy: 'Pixelogy',
  cytocount: 'CytoCount',
  bondsmith: 'BondSmith',
  sigcurve: 'SigCurve',
  figsmith: 'FigSmith',
  'lab-skills': 'lab-skills',
  'rdkit-sidecar': 'BondSmith',
};

export const APP_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  sigcurve: 'SigCurve',
  pstash: 'pStash',
  flowcyto: 'FlowCyto',
  pixelogy: 'Pixelogy',
  bondsmith: 'BondSmith',
  figsmith: 'FigSmith',
  cytocount: 'CytoCount',
  'rdkit-sidecar': 'BondSmith RDKit Sidecar',
  'lab-skills': 'Lab Skills',
};

export const APP_DEFAULT_PERMISSIONS: Readonly<Record<string, RegistryAppPermissions>> = {
  sigcurve: {
    vaultRead: ['Stats/**', 'Cytometry/**', 'Imaging/**', 'Chemistry/**', 'Raw/**'],
    vaultWrite: ['Stats/**', 'Figures/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
  pstash: {
    vaultRead: ['Plasmids/**', 'Raw/**'],
    vaultWrite: ['Plasmids/**', 'Figures/**', 'Handoff/**'],
    networkAllowlist: ['www.addgene.org', 'eutils.ncbi.nlm.nih.gov'],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
  flowcyto: {
    vaultRead: ['Cytometry/**', 'Raw/**'],
    vaultWrite: ['Cytometry/**', 'Figures/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
  pixelogy: {
    vaultRead: ['Imaging/**', 'Raw/**'],
    vaultWrite: ['Imaging/**', 'Figures/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
  bondsmith: {
    vaultRead: ['Chemistry/**', 'Raw/**'],
    vaultWrite: ['Chemistry/**', 'Figures/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
  figsmith: {
    vaultRead: ['Figures/**', 'Cytometry/**', 'Imaging/**', 'Stats/**', 'Plasmids/**', 'Chemistry/**', 'Handoff/**'],
    vaultWrite: ['Figures/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
  cytocount: {
    vaultRead: ['CellCounts/**', 'Raw/**'],
    vaultWrite: ['CellCounts/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'strict_offline',
  },
  'rdkit-sidecar': {
    vaultRead: ['Chemistry/**', 'Raw/**'],
    vaultWrite: ['Chemistry/**', 'Handoff/**'],
    networkAllowlist: [],
    subprocess: true,
    privacyFloor: 'strict_offline',
  },
  'lab-skills': {
    vaultRead: ['Stats/**', 'Raw/**'],
    vaultWrite: ['Stats/**', 'Figures/**'],
    networkAllowlist: [],
    subprocess: false,
    privacyFloor: 'summary_only',
  },
};

/** Stands in for a signature until a release key signs `registry.json`. It must never verify. */
export const SIG_PLACEHOLDER_128 =
  '4f8a9c2e1b7d03f6a5c8e21490bd3f712a6c4e809f1b2d53a7c9e0145f8a2b3c' +
  '9d1e4f7a2c5b8013e6f9a2d4c7b0e3f5a8c1d4e7f0a3b6c9d2e5f8a1b4c7d0e3';

export const DEFAULT_R2_REGISTRY: RegistryV2 = {
  schemaVersion: 'registry.v2',
  generatedAtIso: '2026-12-23T00:00:00Z',
  signing: {
    targetsVersion: 2,
    expiresIso: '2027-12-31T23:59:59Z',
    signatures: [
      {
        keyId: 'osi-release-ed25519-2026',
        sigHex: SIG_PLACEHOLDER_128,
      },
    ],
  },
  apps: [
    {
      id: 'sigcurve',
      displayName: 'SigCurve',
      accentHex: '#0072B2',
      version: '0.3.2',
      tier: 'A',
      discipline: 'analysis',
      engineOwner: 'SigCurve',
      runtime: 'web-wasm',
      description: 'Zero-Rust Tier-0 biostatistics, 43 curve models, nonlinear regression & publication graphing.',
      tags: ['tier-0', 'zero-rust', 'biostatistics', 'curve-fitting', 'prism'],
      minHostVersion: '0.1.0',
      platforms: {
        'web-r2': {
          url: `${R2_BUNDLES_ORIGIN}/sigcurve/0.3.2/index.html`,
          sizeBytes: 1_840_000,
          sha256: '9b16390d98b15ba77f04b692241b60e0f1ecd6ee7187f0f3f2d852bf106079c9',
        },
        'web-github-pages': {
          url: `${GITHUB_PAGES_ORIGIN}/SigCurve/`,
          sizeBytes: 1_840_000,
          sha256: '9b16390d98b15ba77f04b692241b60e0f1ecd6ee7187f0f3f2d852bf106079c9',
        },
      },
      manifestSha256: '9b16390d98b15ba77f04b692241b60e0f1ecd6ee7187f0f3f2d852bf106079c9',
      toolManifestSha256: '1f2e3d4c5b6a798807162534435261708f9e0d1c2b3a495867768594a3b2c1d0',
      provenance: {
        repo: 'https://github.com/jameshyojaelee/SigCurve',
        commit: '0f4dab03dbdf8ae96a03c2816023259be958ae47',
        attestation: 'slsa-v1-github-actions',
      },
      revoked: false,
      permissions: APP_DEFAULT_PERMISSIONS.sigcurve,
    },
    {
      id: 'pstash',
      displayName: 'pStash',
      accentHex: '#CC79A7',
      version: '0.2.1',
      tier: 'A',
      discipline: 'biology',
      engineOwner: 'pStash',
      runtime: 'web-wasm',
      description: 'Molecular cloning, plasmid maps, Gibson/Golden Gate assembly & Sanger sequencing trace checks.',
      tags: ['tier-0', 'cloning', 'plasmids', 'genbank', 'sanger'],
      minHostVersion: '0.1.0',
      platforms: {
        'web-r2': {
          url: `${R2_BUNDLES_ORIGIN}/pstash/0.2.1/index.html`,
          sizeBytes: 4_120_000,
          sha256: '1ea3ffb0f6c5423400bbc826a15e468f7f4771af9628ea9e6514a0f76d919f11',
        },
        'web-github-pages': {
          url: `${GITHUB_PAGES_ORIGIN}/pStash/`,
          sizeBytes: 4_120_000,
          sha256: '1ea3ffb0f6c5423400bbc826a15e468f7f4771af9628ea9e6514a0f76d919f11',
        },
      },
      manifestSha256: '1ea3ffb0f6c5423400bbc826a15e468f7f4771af9628ea9e6514a0f76d919f11',
      toolManifestSha256: '2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70819',
      provenance: {
        repo: 'https://github.com/jameshyojaelee/pStash',
        commit: '799189b529b2cb3503add7020b21433853e8f0b4',
        attestation: 'slsa-v1-github-actions',
      },
      revoked: false,
      permissions: APP_DEFAULT_PERMISSIONS.pstash,
    },
    {
      id: 'flowcyto',
      displayName: 'FlowCyto',
      accentHex: '#56B4E9',
      version: '0.1.13',
      tier: 'A',
      discipline: 'biology',
      engineOwner: 'FlowCyto',
      runtime: 'web-wasm',
      description: 'Conventional flow, 64-detector spectral unmixing & CyTOF cytometry gating in WebAssembly.',
      tags: ['tier-0', 'cytometry', 'fcs', 'spectral', 'gating'],
      minHostVersion: '0.1.0',
      platforms: {
        'web-r2': {
          url: `${R2_BUNDLES_ORIGIN}/flowcyto/0.1.13/index.html`,
          sizeBytes: 6_450_000,
          sha256: 'ba1365ea0ddb4ca6b55405f3ec811063e3320fe0364631d4465f2cab05d0ed8c',
        },
        'web-github-pages': {
          url: `${GITHUB_PAGES_ORIGIN}/FlowCyto/`,
          sizeBytes: 6_450_000,
          sha256: 'ba1365ea0ddb4ca6b55405f3ec811063e3320fe0364631d4465f2cab05d0ed8c',
        },
      },
      manifestSha256: 'ba1365ea0ddb4ca6b55405f3ec811063e3320fe0364631d4465f2cab05d0ed8c',
      toolManifestSha256: '3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a',
      provenance: {
        repo: 'https://github.com/jameshyojaelee/FlowCyto',
        commit: '41c1af5e0e631990e9c509af15fcd6ef92ff6576',
        attestation: 'slsa-v1-github-actions',
      },
      revoked: false,
      permissions: APP_DEFAULT_PERMISSIONS.flowcyto,
    },
    {
      id: 'pixelogy',
      displayName: 'Pixelogy',
      accentHex: '#E69F00',
      version: '0.2.0',
      tier: 'A',
      discipline: 'biology',
      engineOwner: 'Pixelogy',
      runtime: 'web-wasm',
      description: 'Bio-imaging, 3D confocal, blots, gels & calibrated spatial ROI analysis (canonical um_per_px).',
      tags: ['tier-0', 'imaging', 'microscopy', 'gels', 'blots'],
      minHostVersion: '0.1.0',
      platforms: {
        'web-r2': {
          url: `${R2_BUNDLES_ORIGIN}/pixelogy/0.2.0/index.html`,
          sizeBytes: 7_280_000,
          sha256: 'a6a0de5d767e3b94763e517aa9a1b944d17ddbb9c0f37aef08faec36890461ee',
        },
        'web-github-pages': {
          url: `${GITHUB_PAGES_ORIGIN}/Pixelogy/`,
          sizeBytes: 7_280_000,
          sha256: 'a6a0de5d767e3b94763e517aa9a1b944d17ddbb9c0f37aef08faec36890461ee',
        },
      },
      manifestSha256: 'a6a0de5d767e3b94763e517aa9a1b944d17ddbb9c0f37aef08faec36890461ee',
      toolManifestSha256: '4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b',
      provenance: {
        repo: 'https://github.com/jameshyojaelee/Pixelogy',
        commit: '1888ad49a346f1ef4cba34f918044bb54cb1f034',
        attestation: 'slsa-v1-github-actions',
      },
      revoked: false,
      permissions: APP_DEFAULT_PERMISSIONS.pixelogy,
    },
    {
      id: 'bondsmith',
      displayName: 'BondSmith',
      accentHex: '#D55E00',
      version: '0.4.0',
      tier: 'A',
      discipline: 'chemistry',
      engineOwner: 'BondSmith',
      runtime: 'web-wasm',
      description: 'Publication chemical CAD, RDKit WASM descriptors & 120fps Bruker 1D NMR spectroscopy.',
      tags: ['tier-0', 'chemistry', 'nmr', 'chemdraw', 'rdkit'],
      minHostVersion: '0.1.0',
      platforms: {
        'web-r2': {
          url: `${R2_BUNDLES_ORIGIN}/bondsmith/0.4.0/index.html`,
          sizeBytes: 11_900_000,
          sha256: '0aeaaedb724517808f9c5ffdf50b251936199937360179425e79f99bee789f51',
        },
        'web-github-pages': {
          url: `${GITHUB_PAGES_ORIGIN}/BondSmith/`,
          sizeBytes: 11_900_000,
          sha256: '0aeaaedb724517808f9c5ffdf50b251936199937360179425e79f99bee789f51',
        },
      },
      manifestSha256: '0aeaaedb724517808f9c5ffdf50b251936199937360179425e79f99bee789f51',
      toolManifestSha256: '5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c',
      provenance: {
        repo: 'https://github.com/jameshyojaelee/BondSmith',
        commit: '734133526e547afbaa931be2563aaffbeaa64fd5',
        attestation: 'slsa-v1-github-actions',
      },
      revoked: false,
      permissions: APP_DEFAULT_PERMISSIONS.bondsmith,
    },
    {
      id: 'figsmith',
      displayName: 'FigSmith',
      accentHex: '#009E73',
      version: '0.2.1',
      tier: 'A',
      discipline: 'analysis',
      engineOwner: 'FigSmith',
      runtime: 'web-wasm',
      description: 'Scientific schematics, journal multi-panel plates & 60fps vector animations.',
      tags: ['tier-0', 'figures', 'svg', 'biorender', 'plates'],
      minHostVersion: '0.1.0',
      platforms: {
        'web-r2': {
          url: `${R2_BUNDLES_ORIGIN}/figsmith/0.2.1/index.html`,
          sizeBytes: 34_800_000,
          sha256: '0a76f30e14f7b0e0d25ff189a92b3f92fc60248f1a818db59a945376186fae15',
        },
        'web-github-pages': {
          url: `${GITHUB_PAGES_ORIGIN}/FigSmith/`,
          sizeBytes: 34_800_000,
          sha256: '0a76f30e14f7b0e0d25ff189a92b3f92fc60248f1a818db59a945376186fae15',
        },
      },
      manifestSha256: '0a76f30e14f7b0e0d25ff189a92b3f92fc60248f1a818db59a945376186fae15',
      toolManifestSha256: '6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d',
      provenance: {
        repo: 'https://github.com/jameshyojaelee/FigSmith',
        commit: 'ba76044ea7c29ef0e4e9853cde22fe1faf2756e2',
        attestation: 'slsa-v1-github-actions',
      },
      revoked: false,
      permissions: APP_DEFAULT_PERMISSIONS.figsmith,
    },
    {
      id: 'cytocount',
      displayName: 'CytoCount',
      accentHex: '#009E73',
      version: '2.7.2',
      tier: 'A',
      discipline: 'biology',
      engineOwner: 'CytoCount',
      runtime: 'web-wasm',
      description: 'External/reference on-device brightfield and fluorescence cell counting studio.',
      tags: ['tier-0', 'external-reference', 'cell-counting', 'viability'],
      minHostVersion: '0.1.0',
      platforms: {
        'web-r2': {
          url: `${R2_BUNDLES_ORIGIN}/cytocount/2.7.2/index.html`,
          sizeBytes: 1_261_418,
          sha256: '56d96e85171f8eda9694164ff2e34a1b0fef7ebf09606a4e812cd60ed11ec0ae',
        },
        'web-github-pages': {
          url: `${GITHUB_PAGES_ORIGIN}/CytoCount/`,
          sizeBytes: 1_261_418,
          sha256: '56d96e85171f8eda9694164ff2e34a1b0fef7ebf09606a4e812cd60ed11ec0ae',
        },
      },
      manifestSha256: '56d96e85171f8eda9694164ff2e34a1b0fef7ebf09606a4e812cd60ed11ec0ae',
      toolManifestSha256: '7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e',
      provenance: {
        repo: 'https://github.com/jameshyojaelee/CytoCount',
        commit: '0afc551',
        attestation: 'external-reference',
      },
      revoked: false,
      externalReference: true,
      permissions: APP_DEFAULT_PERMISSIONS.cytocount,
    },
    {
      id: 'rdkit-sidecar',
      displayName: 'BondSmith RDKit Sidecar',
      accentHex: '#D55E00',
      version: '1.0.0',
      tier: 'B',
      discipline: 'chemistry',
      engineOwner: 'BondSmith',
      runtime: 'native-sidecar',
      description: 'Native C++/Rust RDKit conformer, substructure & 1D NMR sidecar for OSI Desktop.',
      tags: ['tier-1', 'native-sidecar', 'chemistry', 'rdkit', 'desktop'],
      minHostVersion: '0.2.0',
      platforms: {
        'darwin-arm64': {
          url: `${R2_BUNDLES_ORIGIN}/rdkit-sidecar/1.0.0/rdkit-sidecar-darwin-arm64.tar.gz`,
          sizeBytes: 18_400_000,
          sha256: '8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8091',
        },
        'linux-x86_64': {
          url: `${R2_BUNDLES_ORIGIN}/rdkit-sidecar/1.0.0/rdkit-sidecar-linux-x86_64.tar.gz`,
          sizeBytes: 19_200_000,
          sha256: '9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8091a2',
        },
      },
      manifestSha256: '8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8091',
      toolManifestSha256: '8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f',
      provenance: {
        repo: 'https://github.com/jameshyojaelee/BondSmith',
        commit: '734133526e547afbaa931be2563aaffbeaa64fd5',
        attestation: 'slsa-v1-github-actions',
      },
      revoked: false,
      permissions: APP_DEFAULT_PERMISSIONS['rdkit-sidecar'],
    },
    {
      id: 'lab-skills',
      displayName: 'Lab Skills',
      accentHex: '#0072B2',
      version: '0.1.0',
      tier: 'C',
      discipline: 'analysis',
      engineOwner: 'lab-skills',
      runtime: 'uv-python',
      description: 'Reproducible wet-lab Python CLI pack (qPCR, gel quantification, TapeStation QC, cell counting) via Lane 3 Auto-UI.',
      tags: ['tier-2', 'uv-python', 'auto-ui', 'qpcr', 'gel-quant', 'tapestation'],
      minHostVersion: '0.2.0',
      platforms: {
        'any-python': {
          url: `${R2_BUNDLES_ORIGIN}/lab-skills/0.1.0/lab-skills-0.1.0.tar.gz`,
          sizeBytes: 1_240_000,
          sha256: 'c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c',
        },
      },
      manifestSha256: 'c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c',
      toolManifestSha256: 'd2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d',
      provenance: {
        repo: 'https://github.com/jameshyojaelee/lab-skills',
        commit: '20261223-lab-skills-v010',
        attestation: 'slsa-v1-github-actions',
      },
      revoked: false,
      permissions: APP_DEFAULT_PERMISSIONS['lab-skills'],
    },
  ],
};

/** Classify an app entry into its architectural execution lane. */
export function getAppRuntimeLane(app: Pick<RegistryAppEntry, 'runtime' | 'tier'>): RuntimeLane {
  if (app.runtime === 'web-wasm') return 'tier-0';
  if (app.runtime === 'native-sidecar') return 'tier-1';
  return 'tier-2';
}

export function getAppDisplayName(app: Pick<RegistryAppEntry, 'id' | 'displayName'>): string {
  return app.displayName ?? APP_DISPLAY_NAMES[app.id] ?? app.id;
}

export function getAppPermissions(app: RegistryAppEntry): RegistryAppPermissions {
  if (app.permissions) return app.permissions;
  return (
    APP_DEFAULT_PERMISSIONS[app.id] ?? {
      vaultRead: ['Raw/**'],
      vaultWrite: ['Handoff/**'],
      networkAllowlist: [],
      subprocess: app.runtime === 'native-sidecar',
      privacyFloor: 'summary_only',
    }
  );
}

/**
 * Build an "Open in Desktop" deep link (`openscienceinfra://open?...`) that hands off
 * a studio slug and optional file/handoff/run context from Web PWA to OSI Desktop.
 */
export function buildDesktopDeepLink(slug: string, options: DesktopDeepLinkOptions = {}): string {
  const cleanSlug = slug.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(cleanSlug)) {
    throw new Error(`Invalid studio slug for desktop deep link: ${slug}`);
  }
  const params = new URLSearchParams();
  params.set('studio', cleanSlug);
  if (options.filePath) params.set('filePath', options.filePath);
  if (options.handoffId) params.set('handoffId', options.handoffId);
  if (options.runId) params.set('runId', options.runId);
  return `openscienceinfra://open?${params.toString()}`;
}

const ALLOWED_WEB_BUNDLE_ORIGINS: ReadonlySet<string> = new Set([
  R2_BUNDLES_ORIGIN,
  GITHUB_PAGES_ORIGIN,
]);

function assertAllowedWebBundleUrl(candidateUrl: string, extraAllowedOrigin?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    throw new Error(`Invalid studio bundle URL in registry.v2: ${candidateUrl}`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`Studio bundle URL must use credential-free HTTPS: ${candidateUrl}`);
  }
  const allowed =
    ALLOWED_WEB_BUNDLE_ORIGINS.has(parsed.origin) ||
    (Boolean(extraAllowedOrigin) && parsed.origin === extraAllowedOrigin);
  if (!allowed) {
    throw new Error(`Untrusted studio bundle origin in registry.v2: ${parsed.origin}`);
  }
  return parsed.href;
}

function deriveGithubFallbackUrl(app: RegistryAppEntry): string {
  const explicit = app.platforms['web-github-pages']?.url;
  if (explicit) return assertAllowedWebBundleUrl(explicit);
  const repoFromProvenance = app.provenance?.repo?.split('/').filter(Boolean).pop()?.replace(/\.git$/i, '');
  const rawRepo = repoFromProvenance || GITHUB_REPO_BY_APP_ID[app.id] || app.id;
  const safeRepo = /^[A-Za-z0-9._-]{1,100}$/.test(rawRepo) && rawRepo !== '.' && rawRepo !== '..' ? rawRepo : app.id;
  return `${GITHUB_PAGES_ORIGIN}/${safeRepo}/`;
}

/**
 * Resolve a Tier-0 studio's lazy bundle URL from `registry.v2`:
 * - Primary: Cloudflare R2 CDN (`https://bundles.openscienceinfra.com/<id>/<version>/index.html`)
 * - Fallback: GitHub Pages (`https://jameshyojaelee.github.io/<repo>/`) when R2 is unreachable or unconfigured
 * - Always includes an "Open in Desktop" `openscienceinfra://open?...` deep link.
 */
export function resolveStudioBundleUrl(
  appOrSlug: string | RegistryAppEntry,
  options: ResolveStudioBundleOptions = {},
): BundleResolution {
  const registry = options.registry ?? DEFAULT_R2_REGISTRY;
  const entry =
    typeof appOrSlug === 'string'
      ? registry.apps.find((a) => a.id === appOrSlug.toLowerCase())
      : appOrSlug;

  if (!entry) {
    throw new Error(`Unknown studio in registry.v2: ${String(appOrSlug)}`);
  }

  const r2Origin = (options.r2Origin ?? R2_BUNDLES_ORIGIN).replace(/\/+$/, '');
  const extraOrigin = options.r2Origin ? new URL(r2Origin).origin : undefined;
  const rawR2Url =
    entry.platforms['web-r2']?.url ??
    `${r2Origin}/${entry.id}/${encodeURIComponent(entry.version)}/index.html`;
  const r2Url = assertAllowedWebBundleUrl(rawR2Url, extraOrigin);
  const githubFallbackUrl = deriveGithubFallbackUrl(entry);
  const r2Configured = options.r2Configured !== false && Boolean(r2Url);
  const r2Reachable = options.r2Reachable !== false;
  const useR2 = r2Configured && r2Reachable;

  return {
    appId: entry.id,
    version: entry.version,
    source: useR2 ? 'r2' : 'github-pages',
    url: useR2 ? r2Url : githubFallbackUrl,
    r2Url,
    githubFallbackUrl,
    desktopDeepLink: buildDesktopDeepLink(entry.id, {
      filePath: options.filePath,
      handoffId: options.handoffId,
      runId: options.runId,
    }),
    externalReference: Boolean(entry.externalReference || entry.tags.includes('external-reference')),
  };
}

const R2_PROBE_TIMEOUT_MS = 4000;

/**
 * Probe the R2 bundle URL via HEAD and fall back to GitHub Pages if the R2 origin is
 * unreachable, slow, refuses the cross-origin request, or responds with a non-OK status.
 */
export async function probeAndResolveStudioBundleUrl(
  appOrSlug: string | RegistryAppEntry,
  options: ResolveStudioBundleOptions & { fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<BundleResolution> {
  const primary = resolveStudioBundleUrl(appOrSlug, { ...options, r2Reachable: true });
  if (primary.source === 'github-pages') return primary;

  const fetchImpl = options.fetchFn ?? (typeof fetch === 'function' ? fetch : null);
  if (!fetchImpl) return primary;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? R2_PROBE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(primary.r2Url, { method: 'HEAD', signal: controller.signal });
    if (res.ok) return primary;
  } catch {
    // Fall through to GitHub Pages fallback
  } finally {
    clearTimeout(timer);
  }

  return resolveStudioBundleUrl(appOrSlug, { ...options, r2Reachable: false });
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SIG_HEX_128_RE = /^[0-9a-f]{128}$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isValidHttpsArtifactUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password && u.hostname.length > 0;
  } catch {
    return false;
  }
}

/** The fields the Store reads from every entry, so that a malformed catalog cannot break it. */
function isUsableEntry(value: unknown): value is RegistryAppEntry {
  if (!isRecord(value) || !isRecord(value.platforms) || !Array.isArray(value.tags)) return false;
  const platformEntries = Object.values(value.platforms);
  if (platformEntries.length === 0) return false;
  return (
    typeof value.id === 'string' &&
    /^[a-z0-9][a-z0-9-]{0,63}$/.test(value.id) &&
    ['version', 'runtime', 'tier', 'discipline', 'description', 'manifestSha256'].every(
      (key) => typeof value[key] === 'string' && (value[key] as string).trim().length > 0,
    ) &&
    SHA256_HEX_RE.test(value.manifestSha256 as string) &&
    (value.toolManifestSha256 === undefined ||
      (typeof value.toolManifestSha256 === 'string' && SHA256_HEX_RE.test(value.toolManifestSha256))) &&
    platformEntries.every(
      (p) =>
        isRecord(p) &&
        isValidHttpsArtifactUrl(p.url) &&
        (p.sizeBytes === undefined ||
          (typeof p.sizeBytes === 'number' && Number.isSafeInteger(p.sizeBytes) && p.sizeBytes >= 0)) &&
        typeof p.sha256 === 'string' &&
        SHA256_HEX_RE.test(p.sha256),
    )
  );
}

/**
 * Registry checks that need no key:
 * - `schemaVersion === 'registry.v2'`, well-formed entries, and signature fields of the right shape
 * - Rejects expired catalogs (`expiresIso <= now`) with `'REGISTRY_EXPIRED'`
 * - Rejects monotonic rollback (`targetsVersion < storedTargetsVersion`) with `'ROLLBACK_REJECTED'`
 * - Rejects revoked apps (`revoked: true`) with `'APP_REVOKED'`
 *
 * This does not verify any signature, so `signatureStatus` is never `'verified'` here. Use
 * {@link verifySignedRegistry} for that.
 */
export function verifyRegistryCatalog(
  catalog: unknown,
  options: VerifyRegistryOptions = {},
): RegistryVerificationResult {
  const malformed = (message: string, code: RegistryErrorCode = 'INVALID_SCHEMA'): RegistryVerificationResult => ({
    ok: false,
    code,
    message,
    signatureStatus: 'invalid',
  });

  if (!isRecord(catalog)) return malformed('Registry payload must be a JSON object.');
  if (catalog.schemaVersion !== 'registry.v2') {
    return malformed(
      `Unsupported registry schemaVersion: ${String(catalog.schemaVersion)} (expected "registry.v2").`,
    );
  }
  if (!isRecord(catalog.signing)) return malformed('Missing registry signing metadata.');

  const { targetsVersion, expiresIso, signatures } = catalog.signing;
  if (typeof targetsVersion !== 'number' || !Number.isSafeInteger(targetsVersion) || targetsVersion < 1) {
    return malformed('signing.targetsVersion must be a positive integer.');
  }
  if (
    !Array.isArray(signatures) ||
    signatures.length === 0 ||
    !signatures.every(
      (s: unknown) =>
        isRecord(s) &&
        typeof s.keyId === 'string' &&
        s.keyId.length > 0 &&
        typeof s.sigHex === 'string' &&
        SIG_HEX_128_RE.test(s.sigHex),
    )
  ) {
    return malformed('Registry catalog has no well-formed Ed25519 signature entries.', 'MISSING_SIGNATURES');
  }
  if (!Array.isArray(catalog.apps)) return malformed('Registry apps must be an array.');
  const badIndex = catalog.apps.findIndex((app) => !isUsableEntry(app));
  if (badIndex >= 0) return malformed(`Registry app #${badIndex + 1} is malformed.`);
  const apps = catalog.apps as RegistryAppEntry[];
  const seenIds = new Set<string>();
  for (const app of apps) {
    if (seenIds.has(app.id)) {
      return malformed(`Duplicate app id "${app.id}" in registry catalog.`);
    }
    seenIds.add(app.id);
  }

  const refused = (
    code: RegistryErrorCode,
    message: string,
    revokedAppIds?: string[],
  ): RegistryVerificationResult => ({
    ok: false,
    code,
    message,
    targetsVersion,
    signatureStatus: 'unverified_preview',
    ...(revokedAppIds ? { revokedAppIds } : {}),
  });

  const expiresMs = typeof expiresIso === 'string' ? Date.parse(expiresIso) : Number.NaN;
  const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
  if (Number.isNaN(expiresMs) || Number.isNaN(nowMs) || expiresMs <= nowMs) {
    return refused('REGISTRY_EXPIRED', `Registry catalog expired at ${String(expiresIso || 'unknown time')}.`);
  }

  if (options.storedTargetsVersion !== undefined) {
    if (
      typeof options.storedTargetsVersion !== 'number' ||
      !Number.isSafeInteger(options.storedTargetsVersion) ||
      options.storedTargetsVersion < 0
    ) {
      return refused('ROLLBACK_REJECTED', 'Invalid storedTargetsVersion.');
    }
    if (targetsVersion < options.storedTargetsVersion) {
      return refused(
        'ROLLBACK_REJECTED',
        `Monotonic rollback rejected: candidate targetsVersion ${targetsVersion} < stored ${options.storedTargetsVersion}.`,
      );
    }
  }

  if (options.targetAppId) {
    const target = apps.find((a) => a.id === options.targetAppId);
    if (target?.revoked === true) {
      return refused('APP_REVOKED', `App "${target.id}" is marked as revoked in the registry.`, [target.id]);
    }
  } else if (!options.allowRevokedInCatalog) {
    const revokedIds = apps.filter((a) => a.revoked === true).map((a) => a.id);
    if (revokedIds.length > 0) {
      return refused('APP_REVOKED', `Revoked app(s) rejected: ${revokedIds.join(', ')}.`, revokedIds);
    }
  }

  return { ok: true, targetsVersion, signatureStatus: 'unverified_preview' };
}

/** Bytes in a buffer of this realm, which WebCrypto requires. */
function ownBytes(values: ArrayLike<number>): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(values.length));
  out.set(values);
  return out;
}

const hexToBytes = (hex: string): Uint8Array<ArrayBuffer> =>
  ownBytes((hex.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)));

function publicKeyBytes(key: string | readonly number[] | Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (typeof key === 'string') return SHA256_HEX_RE.test(key) ? hexToBytes(key) : null;
  const isKey = key.length === 32 && Array.from(key).every((b) => Number.isInteger(b) && b >= 0 && b <= 255);
  return isKey ? ownBytes(key) : null;
}

/** Why no trusted key vouches for this catalog, or `null` when one does. */
async function findSignatureProblem(registry: RegistryV2, trustedKeys: TrustedRegistryKeys): Promise<string | null> {
  if (Object.keys(trustedKeys).length === 0) return 'No trusted registry key is configured.';
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return 'This browser cannot verify Ed25519 signatures here.';

  // The same bytes the desktop host checks: `Registry::targets_bytes` in osi-core.
  const { targetsVersion, expiresIso, signatures } = registry.signing;
  const signedBytes = ownBytes(
    new TextEncoder().encode(canonicalJson({ targetsVersion, expiresIso, apps: registry.apps })),
  );
  const reasons = new Set<string>();
  for (const { keyId, sigHex } of signatures) {
    const hex = sigHex.toLowerCase();
    const key = Object.hasOwn(trustedKeys, keyId) ? publicKeyBytes(trustedKeys[keyId]!) : null;
    if (/^0+$/.test(hex) || hex === SIG_PLACEHOLDER_128) {
      reasons.add(`The "${keyId}" signature is a placeholder.`);
    } else if (!key) {
      reasons.add(`"${keyId}" is not a trusted registry key.`);
    } else {
      try {
        const publicKey = await subtle.importKey('raw', key, { name: 'Ed25519' }, false, ['verify']);
        if (await subtle.verify({ name: 'Ed25519' }, publicKey, hexToBytes(hex), signedBytes)) return null;
        reasons.add(`The "${keyId}" signature does not match this catalog.`);
      } catch {
        reasons.add(`The "${keyId}" signature could not be checked in this browser.`);
      }
    }
  }
  return [...reasons].join(' ');
}

/**
 * {@link verifyRegistryCatalog}, plus a real Ed25519 check over the RFC 8785 canonical form of
 * `{ targetsVersion, expiresIso, apps }` when `trustedKeys` or `requireSignature` is set. One
 * signature from a trusted key is enough, as on the desktop host. Anything that cannot be checked
 * is refused with `'INVALID_SIGNATURE'`.
 *
 * With neither option the signature is not checked, and the result says `'unverified_preview'`.
 */
export async function verifySignedRegistry(
  catalog: unknown,
  options: VerifySignedRegistryOptions = {},
): Promise<RegistryVerificationResult> {
  const { trustedKeys, requireSignature, ...catalogOptions } = options;
  const checked = verifyRegistryCatalog(catalog, catalogOptions);
  if (checked.signatureStatus === 'invalid' || (!trustedKeys && !requireSignature)) return checked;

  const problem = await findSignatureProblem(catalog as RegistryV2, trustedKeys ?? {});
  if (problem !== null) {
    return {
      ok: false,
      code: 'INVALID_SIGNATURE',
      message: problem,
      targetsVersion: checked.targetsVersion,
      signatureStatus: 'invalid',
    };
  }
  return { ...checked, signatureStatus: 'verified' };
}

/**
 * Pure-JS FIPS 180-4 SHA-256 fallback used only when WebCrypto `crypto.subtle`
 * is unavailable (e.g., insecure HTTP dev context or stripped test globals).
 */
function sha256FallbackHex(bytes: Uint8Array): string {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, '0'))
    .join('');
}

function toBytes(input: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (typeof input === 'string') {
    return new TextEncoder().encode(input);
  }
  if (input instanceof Uint8Array) {
    return input;
  }
  return new Uint8Array(input);
}

/**
 * Compute lowercase 64-character SHA-256 hex digest via WebCrypto (`crypto.subtle.digest`)
 * with deterministic pure-JS FIPS 180-4 fallback.
 */
export async function computeSha256Hex(data: Uint8Array | ArrayBuffer | string): Promise<string> {
  const bytes = toBytes(data);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await subtle.digest('SHA-256', copy.buffer);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } catch {
      // Fallback if SubtleCrypto rejects in non-secure test harness
    }
  }
  return sha256FallbackHex(bytes);
}

/**
 * Verify downloaded bundle bytes against the registry's pinned SHA-256 digest.
 * Rejects any mismatch with error code `'HASH_MISMATCH'`.
 */
export async function verifyBundleSha256(
  data: Uint8Array | ArrayBuffer | string,
  expectedSha256: string,
): Promise<InstallVerificationResult> {
  const expected = expectedSha256.trim().toLowerCase();
  const computed = await computeSha256Hex(data);
  if (!SHA256_HEX_RE.test(expected) || computed !== expected) {
    return {
      ok: false,
      code: 'HASH_MISMATCH',
      computedSha256: computed,
      expectedSha256: expected,
      message: `Bundle SHA-256 mismatch: expected ${expected.slice(0, 12)}…, computed ${computed.slice(0, 12)}….`,
    };
  }
  return {
    ok: true,
    computedSha256: computed,
    expectedSha256: expected,
  };
}

const PRIVACY_FLOOR_RANK: Readonly<Record<OsiPrivacyFloor, number>> = {
  open_local_default: 0,
  summary_only: 1,
  strict_offline: 2,
};

function normalizeFloor(floor?: OsiPrivacyFloor): OsiPrivacyFloor {
  return floor ?? 'summary_only';
}

function addedItems(previous: readonly string[], next: readonly string[]): string[] {
  const prevSet = new Set(previous);
  return Array.from(new Set(next.filter((item) => !prevSet.has(item))));
}

/**
 * Compute permission escalations between an installed app version and a candidate upgrade.
 * Any added `vaultRead`, `vaultWrite`, `networkAllowlist`, `subprocess` escalation, or
 * `privacyFloor` relaxation requires explicit user re-consent before upgrading.
 */
export function diffAppPermissions(
  installed: Partial<OsiStorePermissions> | null | undefined,
  candidate: Partial<OsiStorePermissions>,
): PermissionDiffResult {
  const prevRead = installed?.vaultRead ?? [];
  const prevWrite = installed?.vaultWrite ?? [];
  const prevNet = installed?.networkAllowlist ?? [];
  const prevSubprocess = Boolean(installed?.subprocess);
  const fromPrivacyFloor = normalizeFloor(installed?.privacyFloor);

  const nextRead = candidate.vaultRead ?? [];
  const nextWrite = candidate.vaultWrite ?? [];
  const nextNet = candidate.networkAllowlist ?? [];
  const nextSubprocess = Boolean(candidate.subprocess);
  const toPrivacyFloor = normalizeFloor(candidate.privacyFloor);

  const addedVaultRead = addedItems(prevRead, nextRead);
  const addedVaultWrite = addedItems(prevWrite, nextWrite);
  const addedNetworkAllowlist = addedItems(prevNet, nextNet);
  const subprocessEscalated = !prevSubprocess && nextSubprocess;
  const privacyFloorRelaxed =
    PRIVACY_FLOOR_RANK[toPrivacyFloor] < PRIVACY_FLOOR_RANK[fromPrivacyFloor];

  const reasons: string[] = [];
  if (addedVaultRead.length > 0) {
    reasons.push(`Adds vault read scope: ${addedVaultRead.join(', ')}`);
  }
  if (addedVaultWrite.length > 0) {
    reasons.push(`Adds vault write scope: ${addedVaultWrite.join(', ')}`);
  }
  if (addedNetworkAllowlist.length > 0) {
    reasons.push(`Adds outbound network host(s): ${addedNetworkAllowlist.join(', ')}`);
  }
  if (subprocessEscalated) {
    reasons.push('Requests native subprocess execution');
  }
  if (privacyFloorRelaxed) {
    reasons.push(`Relaxes privacy floor from ${fromPrivacyFloor} to ${toPrivacyFloor}`);
  }

  const escalated = reasons.length > 0;
  return {
    escalated,
    requiresReconsent: escalated,
    addedVaultRead,
    addedVaultWrite,
    addedNetworkAllowlist,
    subprocessEscalated,
    privacyFloorRelaxed,
    fromPrivacyFloor,
    toPrivacyFloor,
    reasons,
  };
}

/**
 * Fetch `/registry.json` and check it with {@link verifySignedRegistry}.
 *
 * A catalog that fails is never returned: `registry` is then the bundled `DEFAULT_R2_REGISTRY`, and
 * `verification` says why the fetched one was refused. When there is nothing to check (offline, or
 * no `/registry.json`), `verification` describes the bundled default itself.
 */
export async function loadVerifiedRegistry(
  url = '/registry.json',
  options: VerifySignedRegistryOptions & { fetchFn?: typeof fetch; strictOffline?: boolean } = {},
): Promise<{ registry: RegistryV2; verification: RegistryVerificationResult; source: 'remote' | 'default' }> {
  const { fetchFn, strictOffline, ...verifyOptions } = options;
  const fetchImpl = strictOffline ? null : (fetchFn ?? (typeof fetch === 'function' ? fetch : null));
  let fetched: unknown;
  if (fetchImpl) {
    try {
      const res = await fetchImpl(url, { cache: 'no-cache' });
      if (res.ok) fetched = await res.json();
    } catch {
      // Offline, unreachable or not JSON: use the bundled default catalog.
    }
  }
  if (fetched !== undefined) {
    const verification = await verifySignedRegistry(fetched, verifyOptions);
    return verification.ok
      ? { registry: fetched as RegistryV2, verification, source: 'remote' }
      : { registry: DEFAULT_R2_REGISTRY, verification, source: 'default' };
  }
  const verification = await verifySignedRegistry(DEFAULT_R2_REGISTRY, verifyOptions);
  return { registry: DEFAULT_R2_REGISTRY, verification, source: 'default' };
}
