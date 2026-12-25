import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { HandoffPayload, PickedFile } from '@osi/mobile-kit';
import { HandoffInbox } from './HandoffInbox';
import { VaultBrowser } from './VaultBrowser';
import { verifyHandoffProvenance, verifyVaultFileProvenance } from '../lib/provenance';
import { STUDIOS } from '../lib/studios';
import { groupVaultFiles } from '../lib/vault';

const SHA_A = '4a8f91e02b7c3d56e1890a4fc2b17e93d5081a6bc4e2970f13d8c6a5b29e4011';
const SHA_B = '91c4e2b80f3a7d156c82e09b4a3d7f1285e6c0b9a4f21d37e8c5b60a19f4d201';
const SHA_C = 'e391a6d408c27b5f1940e8d36a2c7b9504f1e8a2c73b9d6051e4a8c27b39f510';

describe('VaultBrowser instant search, provenance filters, and SHA-256 verification badges', () => {
  const sampleFiles: PickedFile[] = [
    { path: 'OSI-Vault/Plasmids/pUC19.dna', name: 'pUC19.dna', extension: 'dna', sizeBytes: 4200, sha256: SHA_A },
    { path: 'OSI-Vault/Plasmids/c1.gb', name: 'c1.gb', extension: 'gb', sizeBytes: 1200, sha256: SHA_B },
    { path: 'OSI-Vault/Plasmids/c2.gb', name: 'c2.gb', extension: 'gb', sizeBytes: 1200, sha256: SHA_B },
    { path: 'OSI-Vault/Plasmids/c3.gb', name: 'c3.gb', extension: 'gb', sizeBytes: 1200, sha256: SHA_B },
    {
      path: 'OSI-Vault/Plasmids/deep_fifth_construct.ab1',
      name: 'deep_fifth_construct.ab1',
      extension: 'ab1',
      sizeBytes: 9800,
      sha256: SHA_C,
    },
    { path: 'OSI-Vault/Imaging/unpinned_slide.tif', name: 'unpinned_slide.tif', extension: 'tif', sizeBytes: 64000 },
    {
      path: 'OSI-Vault/Stats/tampered.csv',
      name: 'tampered\u202Egpj.csv',
      extension: 'csv',
      sizeBytes: 512,
      sha256: 'deadbeef16charfnv',
    },
  ];

  it('renders verified, unpinned, and invalid SHA-256 badges and strips BiDi spoofing characters', () => {
    const groups = groupVaultFiles(sampleFiles, STUDIOS);
    render(
      <VaultBrowser
        groups={groups}
        state="ready"
        studios={STUDIOS}
        onOpenFile={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    const badges = screen.getAllByTestId('vault-provenance-badge');
    const statuses = badges.map((b) => b.getAttribute('data-provenance-status'));
    expect(statuses).toContain('verified');
    expect(statuses).toContain('unverified');
    expect(statuses).toContain('invalid');
    expect(screen.getByText(`sha256:${SHA_A.slice(0, 8)}`)).toBeTruthy();
    expect(screen.getByText('Digest invalid')).toBeTruthy();
    // BiDi RLO (\u202E) MUST be stripped from rendered text
    expect(document.body.textContent).not.toContain('\u202E');
    expect(screen.getByText('tamperedgpj.csv')).toBeTruthy();
  });

  it('instantly searches across filenames, SHA-256 digests, and auto-expands beyond PREVIEW_LIMIT', () => {
    const onOpen = vi.fn();
    const groups = groupVaultFiles(sampleFiles, STUDIOS);
    render(
      <VaultBrowser
        groups={groups}
        state="ready"
        studios={STUDIOS}
        onOpenFile={onOpen}
        onRefresh={vi.fn()}
      />,
    );

    // Initially, 5th item in Plasmids (`deep_fifth_construct.ab1`) is collapsed behind PREVIEW_LIMIT=4
    expect(screen.queryByText('deep_fifth_construct.ab1')).toBeNull();

    const search = screen.getByTestId('vault-search-input');
    // Search by SHA-256 prefix of the 5th item -> auto-expands and finds it immediately!
    fireEvent.change(search, { target: { value: SHA_C.slice(0, 12) } });
    expect(screen.getByText('deep_fifth_construct.ab1')).toBeTruthy();
    expect(screen.getAllByTestId('vault-file')).toHaveLength(1);

    // Escape clears the search query
    fireEvent.keyDown(search, { key: 'Escape' });
    expect((search as HTMLInputElement).value).toBe('');

    // Provenance filter pills isolate Verified vs Unpinned/Invalid
    fireEvent.click(screen.getByTestId('vault-filter-verified'));
    expect(screen.getAllByTestId('vault-file')).toHaveLength(5);

    fireEvent.click(screen.getByTestId('vault-filter-attention'));
    expect(screen.getAllByTestId('vault-file')).toHaveLength(2);

    // Empty-filter state + Clear filter reset
    fireEvent.change(search, { target: { value: 'nonexistent-sha-xyz' } });
    const empty = screen.getByTestId('vault-empty-filter');
    fireEvent.click(within(empty).getByRole('button', { name: 'Clear filter' }));
    expect((search as HTMLInputElement).value).toBe('');
  });
});

describe('HandoffInbox instant search, v2 cryptographic verification badges, and tamper detection', () => {
  const handoffs: HandoffPayload[] = [
    {
      schemaVersion: 'osi-handoff-v2',
      protocol: 'osi-handoff-v2',
      handoffId: 'h-valid-svg',
      fromStudio: 'pstash',
      toStudio: 'figsmith',
      payloadContract: 'osi.panel.svg/1',
      mimeType: 'image/svg+xml',
      label: 'pUC19 plasmid map',
      fileName: 'pUC19.svg',
      filePath: 'OSI-Vault/Handoff/h-valid-svg/payload/pUC19.svg',
      rawSha256: SHA_A,
      sha256: SHA_A,
      cleanSha256: SHA_C,
      provenance: { sourceSha256: SHA_A, rawInputSha256s: [SHA_B] },
      rawInputSha256s: [SHA_B],
      createdAtIso: '2026-12-24T12:00:00Z',
    },
    {
      handoffId: 'h-legacy-v1',
      fromStudio: 'pixelogy',
      toStudio: 'figsmith',
      mimeType: 'image/tiff',
      label: 'Legacy blot v1',
      fileName: 'blot.tiff',
      filePath: 'OSI-Vault/Handoff/h-legacy-v1/blot.tiff',
      createdAtIso: '2026-12-23T12:00:00Z',
    },
    {
      schemaVersion: 'osi-handoff-v2',
      handoffId: 'h-tampered-mismatch',
      fromStudio: 'flowcyto',
      toStudio: 'sigcurve',
      payloadContract: 'osi.table/1',
      mimeType: 'text/csv',
      label: 'Tampered table\u202E',
      fileName: 'gates.csv',
      filePath: 'OSI-Vault/Handoff/h-tampered-mismatch/payload/gates.csv',
      rawSha256: SHA_A,
      sha256: SHA_B, // disagrees with rawSha256!
      createdAtIso: '2026-12-22T12:00:00Z',
    },
  ];

  it('distinguishes verified v2 (with SVG firewall cleanSha256), legacy v1, and tampered digests', () => {
    render(
      <HandoffInbox
        handoffs={handoffs}
        state="ready"
        studios={STUDIOS}
        onOpen={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    const badges = screen.getAllByTestId('handoff-provenance-badge');
    expect(badges.map((b) => b.getAttribute('data-provenance-status'))).toEqual([
      'verified',
      'legacy',
      'invalid',
    ]);
    expect(screen.getByTestId('handoff-svg-firewall-badge').textContent).toBe(
      `SVG clean:${SHA_C.slice(0, 8)}`,
    );
    expect(screen.getByTestId('handoff-lineage-badge').textContent).toBe('1 input');
    expect(document.body.textContent).not.toContain('\u202E');

    // Filter by Verified v2
    fireEvent.click(screen.getByTestId('handoff-filter-verified'));
    expect(screen.getAllByTestId('handoff-item')).toHaveLength(1);

    // Search by SVG firewall cleanSha256 prefix
    fireEvent.click(screen.getByTestId('handoff-filter-all'));
    const search = screen.getByTestId('handoff-search-input');
    fireEvent.change(search, { target: { value: SHA_C.slice(0, 10) } });
    expect(screen.getAllByTestId('handoff-item')).toHaveLength(1);
    expect(screen.getByText('pUC19 plasmid map')).toBeTruthy();

    // Empty search + clear filter
    fireEvent.change(search, { target: { value: 'no-matching-handoff-999' } });
    const empty = screen.getByTestId('handoff-empty-filter');
    fireEvent.click(within(empty).getByRole('button', { name: 'Clear filter' }));
    expect(screen.getAllByTestId('handoff-item')).toHaveLength(3);
  });

  it('flags contract-mismatched SVG, missing v2 cleanSha256, and malformed rawInputSha256s in verifyHandoffProvenance', () => {
    expect(
      verifyHandoffProvenance({
        schemaVersion: 'osi-handoff-v2',
        handoffId: 'h1',
        fromStudio: 'pstash',
        toStudio: 'figsmith',
        payloadContract: 'osi.table/1',
        mimeType: 'image/svg+xml',
        label: 'evil',
        fileName: 'evil.svg',
        filePath: 'x',
        rawSha256: SHA_A,
        createdAtIso: '2026-12-24T00:00:00Z',
      }).status,
    ).toBe('invalid');

    expect(
      verifyHandoffProvenance({
        schemaVersion: 'osi-handoff-v2',
        handoffId: 'h2',
        fromStudio: 'pstash',
        toStudio: 'figsmith',
        payloadContract: 'osi.panel.svg/1',
        mimeType: 'image/svg+xml',
        label: 'missing-clean',
        fileName: 'panel.svg',
        filePath: 'x',
        rawSha256: SHA_A,
        createdAtIso: '2026-12-24T00:00:00Z',
      }).status,
    ).toBe('invalid');

    expect(
      verifyHandoffProvenance({
        schemaVersion: 'osi-handoff-v2',
        handoffId: 'h3',
        fromStudio: 'flowcyto',
        toStudio: 'sigcurve',
        payloadContract: 'osi.table/1',
        mimeType: 'text/csv',
        label: 'bad-lineage',
        fileName: 'table.csv',
        filePath: 'x',
        rawSha256: SHA_A,
        rawInputSha256s: ['not-64-hex'],
        createdAtIso: '2026-12-24T00:00:00Z',
      }).status,
    ).toBe('invalid');

    expect(
      verifyVaultFileProvenance({
        path: 'OSI-Vault/Stats/a.csv',
        name: 'a.csv',
        extension: 'csv',
        sizeBytes: 10,
        sha256: 'not-a-sha256',
      }).status,
    ).toBe('invalid');

    // Downgraded SVG handoff (stripped schemaVersion/protocol, carries rawSha256 without cleanSha256) MUST still be invalid
    expect(
      verifyHandoffProvenance({
        handoffId: 'h-downgraded-svg',
        fromStudio: 'pstash',
        toStudio: 'figsmith',
        mimeType: 'image/svg+xml',
        label: 'downgraded',
        fileName: 'panel.svg',
        filePath: 'x',
        rawSha256: SHA_A,
        createdAtIso: '2026-12-24T00:00:00Z',
      }).status,
    ).toBe('invalid');
  });

  it('quarantines invalid handoffs in HandoffInbox by disabling Open', () => {
    const onOpen = vi.fn();
    render(
      <HandoffInbox
        handoffs={handoffs}
        state="ready"
        studios={STUDIOS}
        onOpen={onOpen}
        onRefresh={vi.fn()}
      />,
    );
    const items = screen.getAllByTestId('handoff-item');
    const tamperedCard = items[2]!;
    const quarantinedBtn = within(tamperedCard).getByRole('button', { name: /Quarantined/i }) as HTMLButtonElement;
    expect(quarantinedBtn.disabled).toBe(true);
    fireEvent.click(quarantinedBtn);
    expect(onOpen).not.toHaveBeenCalled();
  });
});
