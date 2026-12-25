import type { HandoffPayload, PickedFile } from '@osi/mobile-kit';

const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
// Strip ASCII control characters and Unicode BiDi override/isolate controls to prevent filename/extension spoofing.
const UNSAFE_DISPLAY_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function sanitizeDisplayText(input: unknown, maxLen = 240): string {
  if (typeof input !== 'string') return '';
  const cleaned = input.replace(UNSAFE_DISPLAY_CHARS_RE, '').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

export function normalizeSha256Hex(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!SHA256_HEX_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function shortSha256(digestHex: string): string {
  return digestHex.slice(0, 8);
}

export type VaultProvenanceStatus = 'verified' | 'unverified' | 'invalid';

export interface VaultFileProvenance {
  status: VaultProvenanceStatus;
  sha256: string | null;
  shortSha256: string | null;
  badgeLabel: string;
  detail: string;
}

export function verifyVaultFileProvenance(file: PickedFile): VaultFileProvenance {
  const raw = file.sha256;
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return {
      status: 'unverified',
      sha256: null,
      shortSha256: null,
      badgeLabel: 'Unpinned',
      detail: 'No SHA-256 content digest recorded for this entry',
    };
  }
  const valid = normalizeSha256Hex(raw);
  if (!valid) {
    return {
      status: 'invalid',
      sha256: null,
      shortSha256: null,
      badgeLabel: 'Digest invalid',
      detail: 'Recorded SHA-256 digest is malformed (expected 64 hex characters)',
    };
  }
  const short = shortSha256(valid);
  return {
    status: 'verified',
    sha256: valid,
    shortSha256: short,
    badgeLabel: `sha256:${short}`,
    detail: `Verified SHA-256: ${valid}`,
  };
}

export type HandoffProvenanceStatus = 'verified' | 'legacy' | 'invalid';

export interface HandoffProvenanceVerdict {
  status: HandoffProvenanceStatus;
  isV2: boolean;
  isSvg: boolean;
  rawSha256: string | null;
  cleanSha256: string | null;
  sourceSha256: string | null;
  svgFirewallVerified: boolean;
  inputLineageCount: number;
  badgeLabel: string;
  detail: string;
}

function isSvgHandoffPayload(handoff: HandoffPayload): boolean {
  const baseMime = (handoff.mimeType || '').split(';')[0]?.trim().toLowerCase() ?? '';
  const lowerFile = (handoff.fileName || '').trim().toLowerCase();
  return (
    Boolean(handoff.payloadContract?.startsWith('osi.panel.svg')) ||
    baseMime === 'image/svg+xml' ||
    lowerFile.endsWith('.svg')
  );
}

export function verifyHandoffProvenance(handoff: HandoffPayload): HandoffProvenanceVerdict {
  const isV2 =
    handoff.schemaVersion === 'osi-handoff-v2' || handoff.protocol === 'osi-handoff-v2';
  const isSvg = isSvgHandoffPayload(handoff);

  const hasRawField = handoff.rawSha256 !== undefined && handoff.rawSha256 !== null && handoff.rawSha256 !== '';
  const hasShaField = handoff.sha256 !== undefined && handoff.sha256 !== null && handoff.sha256 !== '';
  const hasCleanField =
    handoff.cleanSha256 !== undefined && handoff.cleanSha256 !== null && handoff.cleanSha256 !== '';

  const normRaw = hasRawField ? normalizeSha256Hex(handoff.rawSha256) : null;
  const normSha = hasShaField ? normalizeSha256Hex(handoff.sha256) : null;
  const normClean = hasCleanField ? normalizeSha256Hex(handoff.cleanSha256) : null;

  const invalid = (reason: string): HandoffProvenanceVerdict => ({
    status: 'invalid',
    isV2,
    isSvg,
    rawSha256: normRaw ?? normSha,
    cleanSha256: normClean,
    sourceSha256: null,
    svgFirewallVerified: false,
    inputLineageCount: 0,
    badgeLabel: 'Digest mismatch',
    detail: reason,
  });

  if ((hasRawField && !normRaw) || (hasShaField && !normSha)) {
    return invalid('Malformed rawSha256 / sha256 digest on handoff envelope');
  }
  if (normRaw && normSha && normRaw !== normSha) {
    return invalid('Envelope rawSha256 disagrees with sha256');
  }
  if (hasCleanField && !normClean) {
    return invalid('Malformed cleanSha256 digest on handoff envelope');
  }

  const primaryRaw = normRaw ?? normSha;

  const provObj =
    handoff.provenance && typeof handoff.provenance === 'object' ? handoff.provenance : null;
  const rawSourceField = provObj?.['sourceSha256'];
  let normSource: string | null = null;
  if (rawSourceField !== undefined && rawSourceField !== null && rawSourceField !== '') {
    normSource = normalizeSha256Hex(rawSourceField);
    if (!normSource) {
      return invalid('Malformed provenance.sourceSha256 digest');
    }
  }

  const rawRecipeField = handoff.recipeSha256 ?? provObj?.['reproScriptSha256'];
  if (rawRecipeField !== undefined && rawRecipeField !== null && rawRecipeField !== '') {
    if (!normalizeSha256Hex(rawRecipeField)) {
      return invalid('Malformed recipeSha256 / reproScriptSha256 digest');
    }
  }

  const rawInputsList =
    handoff.rawInputSha256s ??
    (Array.isArray(provObj?.['rawInputSha256s']) ? (provObj['rawInputSha256s'] as unknown[]) : []);
  for (const entry of rawInputsList) {
    if (!normalizeSha256Hex(entry)) {
      return invalid('Malformed digest in rawInputSha256s provenance chain');
    }
  }

  if (Array.isArray(handoff.attachedFiles)) {
    for (const att of handoff.attachedFiles) {
      if (!normalizeSha256Hex(att?.sha256)) {
        return invalid('Malformed SHA-256 digest on attached sidecar file');
      }
    }
  }

  if (isSvg && handoff.payloadContract && !handoff.payloadContract.startsWith('osi.panel.svg')) {
    return invalid(`SVG handoff carries mismatched non-SVG contract (${handoff.payloadContract})`);
  }

  if (!isSvg && normClean && primaryRaw && normClean !== primaryRaw) {
    return invalid('Non-SVG handoff cleanSha256 does not match rawSha256');
  }

  if (isV2) {
    if (!primaryRaw) {
      return invalid('osi-handoff-v2 envelope is missing rawSha256');
    }
    if (isSvg && !normClean) {
      return invalid('osi-handoff-v2 SVG panel is missing firewall cleanSha256');
    }
  }

  if (!primaryRaw) {
    return {
      status: 'legacy',
      isV2: false,
      isSvg,
      rawSha256: null,
      cleanSha256: null,
      sourceSha256: normSource,
      svgFirewallVerified: false,
      inputLineageCount: rawInputsList.length,
      badgeLabel: 'v1 · Unpinned',
      detail: 'Legacy v1 handoff without SHA-256 content digest',
    };
  }

  if (isSvg && !normClean && isV2) {
    return invalid('SVG handoff missing sanitized cleanSha256');
  }

  const short = shortSha256(primaryRaw);
  const svgFirewallVerified = isSvg && Boolean(normClean);
  return {
    status: 'verified',
    isV2: isV2 || Boolean(handoff.payloadContract),
    isSvg,
    rawSha256: primaryRaw,
    cleanSha256: normClean,
    sourceSha256: normSource ?? primaryRaw,
    svgFirewallVerified,
    inputLineageCount: rawInputsList.length,
    badgeLabel: `${isV2 ? 'v2 · ' : ''}sha256:${short}`,
    detail: svgFirewallVerified && normClean
      ? `Verified raw SHA-256 (${primaryRaw}) & SVG firewall clean SHA-256 (${normClean})`
      : `Verified SHA-256: ${primaryRaw}`,
  };
}
