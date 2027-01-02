import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { HandoffPayload, PickedFile } from '@osi/mobile-kit';
import App from '../App';
import { STUDIOS } from '../lib/studios';
import { groupVaultFiles } from '../lib/vault';
import type { HubRun } from '../lib/runs';
import { fakePlatform, fixtureStudios, SEVENTH_STUDIO } from '../test/fixtures';
import {
  CommandPalette,
  isEditableTarget,
  sanitizeAccentHex,
  sanitizeDisplayText,
  sanitizeHandoffId,
  sanitizeStudioSlug,
  sanitizeVaultFilePath,
  scoreCommandItem,
} from './CommandPalette';

function makeRun(overrides: Partial<HubRun> = {}): HubRun {
  return {
    runId: 'run_20261224_alpha01',
    title: 'CD8 Cytokine Panel Batch 04',
    studioSlug: 'flowcyto',
    source: 'drop',
    createdAtIso: '2026-12-24T10:00:00.000Z',
    studyState: 'EXPLORATORY',
    privacyTier: 'summary_only',
    clinicalStrictOffline: false,
    blinded: true,
    blindSeed: 12345,
    referenceChecked: false,
    spotCheckIds: null,
    confirmedSpotCheckIds: [],
    qcComplete: false,
    items: [
      {
        sampleId: 'S01',
        artifactId: 'run_20261224_alpha01_S01',
        fileName: 'SecretTreatment_Donor09_KO.fcs',
        path: 'OSI-Vault/Cytometry/SecretTreatment_Donor09_KO.fcs',
        sizeBytes: 2048,
        sha256: null,
        clinical: false,
        calibration: null,
        metrics: [],
        flags: [],
        params: {},
        manualOverride: false,
        decision: 'pending',
        decisionReason: null,
        recomputePending: false,
        thumbnailDataUrl: null,
      },
    ],
    design: null,
    ledgerEvents: [],
    reviews: [],
    palette: 'okabe-ito',
    ...overrides,
  };
}

describe('CommandPalette sanitization & scoring primitives', () => {
  it('strips control bytes, null bytes, RLO bidi spoofing, and lone UTF-16 surrogates', () => {
    // Right-to-Left Override (\u202E) extension-spoofing attack: "report\u202Efcs.exe"
    expect(sanitizeDisplayText('report\u202Efcs.exe\u0000\u0007\u001b[31m')).toBe(
      'reportfcs.exe[31m',
    );
    // Unpaired high/low surrogates stripped while valid emoji pair survives
    const withSurrogates = `Sample\uD800_\uDFFF_🧪_ok\n\tline2`;
    expect(sanitizeDisplayText(withSurrogates)).toBe('Sample__🧪_ok line2');
    // Code-point truncation never leaves a trailing lone surrogate
    const longEmoji = '🧪'.repeat(40);
    const truncated = sanitizeDisplayText(longEmoji, 10);
    expect(Array.from(truncated)).toHaveLength(10);
    expect(truncated.endsWith('…')).toBe(true);
    expect(sanitizeDisplayText(null)).toBe('');
    expect(sanitizeDisplayText(12345)).toBe('');
  });

  it('rejects path traversal, scheme injection, and malformed IDs while allowing scientific filenames', () => {
    expect(sanitizeVaultFilePath('OSI-Vault/Plasmids/pUC19.dna')).toBe(
      'OSI-Vault/Plasmids/pUC19.dna',
    );
    expect(sanitizeVaultFilePath('/Vault/Stats/10%_FBS_growth_curve.csv')).toBe(
      '/Vault/Stats/10%_FBS_growth_curve.csv',
    );
    expect(sanitizeVaultFilePath('preview://PBMC_stim.fcs')).toBe('preview://PBMC_stim.fcs');

    // Adversarial rejections
    expect(sanitizeVaultFilePath('../../etc/passwd')).toBeNull();
    expect(sanitizeVaultFilePath('OSI-Vault/Plasmids/../secret.key')).toBeNull();
    expect(sanitizeVaultFilePath('OSI-Vault/%2e%2e/secret.key')).toBeNull();
    expect(sanitizeVaultFilePath('OSI-Vault/%252e%252e/secret.key')).toBeNull();
    expect(sanitizeVaultFilePath('OSI-Vault/bad%2fname.dna')).toBeNull();
    expect(sanitizeVaultFilePath('OSI-Vault/bad%5cname.dna')).toBeNull();
    expect(sanitizeVaultFilePath('OSI-Vault/bad%00name.dna')).toBeNull();
    expect(sanitizeVaultFilePath('OSI-Vault/null\u0000byte.dna')).toBeNull();
    expect(sanitizeVaultFilePath('javascript:alert(1)')).toBeNull();
    expect(sanitizeVaultFilePath('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeVaultFilePath('https://evil.example/payload.fcs')).toBeNull();
    expect(sanitizeVaultFilePath('//evil.example/payload.fcs')).toBeNull();
    expect(sanitizeVaultFilePath('file:///etc/passwd')).toBeNull();
    expect(sanitizeVaultFilePath('a'.repeat(1025))).toBeNull();

    expect(sanitizeHandoffId('h_42')).toBe('h_42');
    expect(sanitizeHandoffId('preview-handoff-gates')).toBe('preview-handoff-gates');
    expect(sanitizeHandoffId('../escape')).toBeNull();
    expect(sanitizeHandoffId('h_42&file=/etc/passwd')).toBeNull();
    expect(sanitizeHandoffId('h_42/../../x')).toBeNull();
    expect(sanitizeHandoffId('javascript:alert(1)')).toBeNull();

    expect(sanitizeStudioSlug('FlowCyto')).toBe('flowcyto');
    expect(sanitizeStudioSlug('../flowcyto')).toBeNull();
    expect(sanitizeStudioSlug('flowcyto?run=1')).toBeNull();

    expect(sanitizeAccentHex('#38bdf8')).toBe('#38bdf8');
    expect(sanitizeAccentHex('#fff')).toBe('#fff');
    expect(sanitizeAccentHex('red; background:url(javascript:alert(1))')).toBe('#8a94a6');
  });

  it('handles regex metacharacters and ReDoS-shaped queries in linear time without throwing', () => {
    const candidate = {
      category: 'studios' as const,
      title: 'FlowCyto',
      subtitle: 'Flow, spectral & mass cytometry',
      keywords: ['flowcyto', 'fcs', 'biology'],
      fuzzyTargets: ['flowcyto', 'fcs'],
    };
    expect(() => scoreCommandItem(candidate, '(((a+)+)+$')).not.toThrow();
    expect(scoreCommandItem(candidate, '[unclosed\\*+?^$|')).toBe(0);
    expect(scoreCommandItem(candidate, '///')).toBe(0);
    expect(scoreCommandItem(candidate, '...')).toBe(0);
    // Fuzzy subsequence & extension queries match deterministically
    expect(scoreCommandItem(candidate, 'flcy')).toBeGreaterThan(0);
    expect(scoreCommandItem(candidate, '.fcs')).toBeGreaterThan(0);
  });
});

describe('<CommandPalette /> keyboard navigation, focus trap, and adversarial hardening', () => {
  it('toggles via Cmd+K / Ctrl+K, opens via `/`, blocks `/` in editable targets, and restores focus', async () => {
    const navigate = vi.fn();
    render(<App studios={fixtureStudios()} platform={fakePlatform()} navigate={navigate} />);
    await screen.findAllByTestId('handoff-item');

    const trigger = screen.getByTestId('command-palette-trigger');
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    // 1. Open with Cmd+K -> input receives focus automatically
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    const input = screen.getByTestId('command-palette-input') as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    // Key repeat on Cmd+K does not flicker-close
    fireEvent.keyDown(document, { key: 'k', metaKey: true, repeat: true });
    expect(screen.queryByTestId('command-palette')).toBeTruthy();

    // 2. Toggle closed with Ctrl+K -> restores focus back to the trigger button
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(screen.queryByTestId('command-palette')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // 3. Pressing `/` on non-editable element opens palette without typing `/` into the input
    fireEvent.keyDown(trigger, { key: '/' });
    const reopenedInput = screen.getByTestId('command-palette-input') as HTMLInputElement;
    expect(reopenedInput.value).toBe('');
    expect(document.activeElement).toBe(reopenedInput);

    // Close via Escape -> restores focus to trigger
    fireEvent.keyDown(reopenedInput, { key: 'Escape' });
    expect(screen.queryByTestId('command-palette')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // 4. Switch to Auto-UI Tools view and verify `/` is ignored inside <input>, <textarea>, <select>, and [contenteditable]
    fireEvent.click(screen.getByTestId('nav-autoui'));
    const textInputs = screen.getAllByRole('textbox');
    expect(textInputs.length).toBeGreaterThan(0);
    const formInput = textInputs[0]!;
    formInput.focus();
    fireEvent.keyDown(formInput, { key: '/' });
    expect(screen.queryByTestId('command-palette')).toBeNull();

    // Verify helper directly on textarea, select, and nested contenteditable
    const wrapper = document.createElement('div');
    wrapper.innerHTML = `
      <textarea id="ta"></textarea>
      <select id="sel"><option>a</option></select>
      <div id="ce" contenteditable="true"><span id="ce-child">text</span></div>
      <div id="non-ce" contenteditable="false"><span id="non-ce-child">text</span></div>
    `;
    document.body.appendChild(wrapper);
    try {
      const ta = wrapper.querySelector('#ta') as HTMLTextAreaElement;
      const sel = wrapper.querySelector('#sel') as HTMLSelectElement;
      const ceChild = wrapper.querySelector('#ce-child') as HTMLElement;
      const nonCeChild = wrapper.querySelector('#non-ce-child') as HTMLElement;

      expect(isEditableTarget(ta)).toBe(true);
      expect(isEditableTarget(sel)).toBe(true);
      expect(isEditableTarget(ceChild)).toBe(true);
      expect(isEditableTarget(nonCeChild)).toBe(false);

      ta.focus();
      fireEvent.keyDown(ta, { key: '/' });
      expect(screen.queryByTestId('command-palette')).toBeNull();

      fireEvent.keyDown(ceChild, { key: '/' });
      expect(screen.queryByTestId('command-palette')).toBeNull();
    } finally {
      wrapper.remove();
    }
  });

  it('supports ArrowUp/ArrowDown wrap-around, Enter selection, empty-state Enter safety, and Tab focus trap', async () => {
    const onLaunchStudio = vi.fn();
    const onOpenChange = vi.fn();
    const studios = STUDIOS.slice(0, 2);

    render(
      <CommandPalette
        open={true}
        onOpenChange={onOpenChange}
        studios={studios}
        autoUiPacks={[]}
        runs={[]}
        vaultGroups={[]}
        handoffs={[]}
        currentView="home"
        strictOffline={false}
        onLaunchStudio={onLaunchStudio}
        onOpenAutoUiTool={vi.fn()}
        onOpenRun={vi.fn()}
        onOpenVaultFile={vi.fn()}
        onOpenHandoff={vi.fn()}
        onSwitchView={vi.fn()}
        onOpenConnectAi={vi.fn()}
      />,
    );

    const dialog = screen.getByTestId('command-palette');
    const input = screen.getByTestId('command-palette-input');
    const closeBtn = screen.getByTestId('command-palette-close');
    const options = screen.getAllByRole('option');
    // 2 studios + 6 quick views = 8 options
    expect(options).toHaveLength(8);
    expect(options[0]!.getAttribute('aria-selected')).toBe('true');

    // ArrowUp from index 0 wraps to last option (index 7)
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(options[7]!.getAttribute('aria-selected')).toBe('true');

    // ArrowDown from last option wraps back to index 0
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options[0]!.getAttribute('aria-selected')).toBe('true');

    // Move down once -> second studio (`flowcyto`)
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options[1]!.getAttribute('aria-selected')).toBe('true');

    // Focus trap: Shift+Tab from first focusable (input) wraps to last focusable (close button)
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(closeBtn);

    // Tab from last focusable (close button) wraps back to input
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(input);

    // Press Enter on highlighted second studio -> launches `flowcyto` and closes
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onLaunchStudio).toHaveBeenCalledWith('flowcyto');

    // Empty search results: pressing Enter/ArrowDown/ArrowUp never throws or launches anything
    onLaunchStudio.mockClear();
    fireEvent.change(input, { target: { value: 'zzzz_nonexistent_query_999' } });
    expect(screen.getByTestId('command-palette-empty')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onLaunchStudio).not.toHaveBeenCalled();
  });

  it('prevents blinded sample filenames from leaking through search until the run is unblinded, and drops tampered paths/handoffs', () => {
    const onOpenRun = vi.fn();
    const onOpenVaultFile = vi.fn();
    const onOpenHandoff = vi.fn();

    const blindedRun = makeRun({ blinded: true });
    const maliciousVaultFiles: PickedFile[] = [
      {
        path: '../../etc/passwd',
        name: 'passwd.dna',
        extension: 'dna',
        sizeBytes: 120,
      },
      {
        path: 'javascript:alert(1)',
        name: 'xss.fcs',
        extension: 'fcs',
        sizeBytes: 120,
      },
      {
        path: 'OSI-Vault/Plasmids/rlo_\u202Edna.gb',
        name: 'rlo_path_rejected.gb',
        extension: 'gb',
        sizeBytes: 256,
      },
      {
        path: 'OSI-Vault/Plasmids/xss_display.gb',
        name: '<img src=x onerror=alert(1)>\u202Edna.gb',
        extension: 'gb',
        sizeBytes: 512,
      },
    ];
    const tamperedHandoffs: HandoffPayload[] = [
      {
        handoffId: '../evil_traversal',
        fromStudio: 'flowcyto',
        toStudio: 'sigcurve',
        mimeType: 'text/csv',
        label: 'Tampered Handoff',
        fileName: 'evil.csv',
        filePath: 'OSI-Vault/Handoff/evil.csv',
        createdAtIso: '2026-12-24T00:00:00.000Z',
      },
      {
        schemaVersion: 'osi-handoff-v2',
        handoffId: '11111111-2222-4333-8444-555555555555',
        fromStudio: 'pstash',
        toStudio: 'figsmith',
        payloadContract: 'osi.panel.svg/1',
        mimeType: 'image/svg+xml',
        label: 'Digest Mismatch SVG Handoff',
        fileName: 'forged.svg',
        filePath: 'OSI-Vault/Handoff/11111111-2222-4333-8444-555555555555/payload/forged.svg',
        rawSha256: 'a'.repeat(64),
        // Missing cleanSha256 -> verifyHandoffProvenance === 'invalid' -> quarantined!
        createdAtIso: '2026-12-24T00:00:00.000Z',
      },
    ];

    const groups = groupVaultFiles(maliciousVaultFiles, STUDIOS);

    const { rerender, container } = render(
      <CommandPalette
        open={true}
        onOpenChange={vi.fn()}
        studios={STUDIOS}
        runs={[blindedRun]}
        vaultGroups={groups}
        handoffs={tamperedHandoffs}
        currentView="home"
        strictOffline={false}
        onLaunchStudio={vi.fn()}
        onOpenAutoUiTool={vi.fn()}
        onOpenRun={onOpenRun}
        onOpenVaultFile={onOpenVaultFile}
        onOpenHandoff={onOpenHandoff}
        onSwitchView={vi.fn()}
        onOpenConnectAi={vi.fn()}
      />,
    );

    // Tampered traversal / javascript: / RLO-path / invalid-digest entries were dropped completely
    expect(screen.queryByText('passwd.dna')).toBeNull();
    expect(screen.queryByText('xss.fcs')).toBeNull();
    expect(screen.queryByText('rlo_path_rejected.gb')).toBeNull();
    expect(screen.queryByText('Tampered Handoff')).toBeNull();
    expect(screen.queryByText('Digest Mismatch SVG Handoff')).toBeNull();

    // Valid vault file with XSS & RLO payload in display name is rendered as inert sanitized text (zero <img> tags)
    expect(container.querySelectorAll('img')).toHaveLength(0);
    expect(screen.getByText('<img src=x onerror=alert(1)>dna.gb')).toBeTruthy();

    // Searching by blinded sample filename ("SecretTreatment_Donor09_KO") MUST NOT leak the blinded run
    const input = screen.getByTestId('command-palette-input');
    fireEvent.change(input, { target: { value: 'SecretTreatment_Donor09_KO' } });
    expect(screen.getByTestId('command-palette-empty')).toBeTruthy();

    // Prematurely flipped `blinded: false` without `qcComplete: true` & confirmed design STILL stays blinded (`isBlinded(run)`)
    const prematureUnblind = makeRun({ blinded: false, qcComplete: false });
    rerender(
      <CommandPalette
        open={true}
        onOpenChange={vi.fn()}
        studios={STUDIOS}
        runs={[prematureUnblind]}
        vaultGroups={groups}
        handoffs={tamperedHandoffs}
        currentView="home"
        strictOffline={false}
        onLaunchStudio={vi.fn()}
        onOpenAutoUiTool={vi.fn()}
        onOpenRun={onOpenRun}
        onOpenVaultFile={onOpenVaultFile}
        onOpenHandoff={onOpenHandoff}
        onSwitchView={vi.fn()}
        onOpenConnectAi={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByTestId('command-palette-input'), {
      target: { value: 'SecretTreatment_Donor09_KO' },
    });
    expect(screen.getByTestId('command-palette-empty')).toBeTruthy();

    // Searching by public run title DOES find the run
    fireEvent.change(input, { target: { value: 'CD8 Cytokine Panel' } });
    expect(screen.getByText('CD8 Cytokine Panel Batch 04')).toBeTruthy();

    // Once genuinely unblinded (`blinded: false`, `qcComplete: true`, `design.source: 'user_confirmed'`), sample filenames become searchable
    const unblindedRun = makeRun({
      blinded: false,
      qcComplete: true,
      studyState: 'UNBLINDED',
      design: {
        schemaVersion: 'design.v1',
        experimentalUnit: 'donor',
        unitVsCondition: 'nested',
        source: 'user_confirmed',
        samples: [{ sampleId: 'S01', unitId: 'donor9', condition: 'KO', role: 'test' }],
      },
    });
    rerender(
      <CommandPalette
        open={true}
        onOpenChange={vi.fn()}
        studios={STUDIOS}
        runs={[unblindedRun]}
        vaultGroups={groups}
        handoffs={tamperedHandoffs}
        currentView="home"
        strictOffline={false}
        onLaunchStudio={vi.fn()}
        onOpenAutoUiTool={vi.fn()}
        onOpenRun={onOpenRun}
        onOpenVaultFile={onOpenVaultFile}
        onOpenHandoff={onOpenHandoff}
        onSwitchView={vi.fn()}
        onOpenConnectAi={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByTestId('command-palette-input'), {
      target: { value: 'SecretTreatment_Donor09_KO' },
    });
    fireEvent.keyDown(screen.getByTestId('command-palette-input'), { key: 'Enter' });
    expect(onOpenRun).toHaveBeenCalledWith(unblindedRun);
  });
});

describe('<App /> end-to-end Command Palette workflows & Strict Offline isolation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('searches and launches all 7+ bundled studios, lab-skills Auto-UI tools, active runs, vault files, handoffs, and quick views', async () => {
    const navigate = vi.fn();
    const studios = fixtureStudios(); // all 7 bundled studios + SpectroLab
    render(<App studios={studios} platform={fakePlatform()} navigate={navigate} />);
    await screen.findAllByTestId('handoff-item');

    // 1. Open via header ⌘K trigger button and verify all 7 bundled studios (+ 8th fixture) are searchable
    fireEvent.click(screen.getByTestId('command-palette-trigger'));
    for (const studio of STUDIOS) {
      expect(screen.getByTestId(`command-item-studio:${studio.slug}`)).toBeTruthy();
    }
    expect(screen.getByTestId(`command-item-studio:${SEVENTH_STUDIO.slug}`)).toBeTruthy();

    // Fuzzy-launch BondSmith (`bdsm`) via Enter
    let input = screen.getByTestId('command-palette-input');
    fireEvent.change(input, { target: { value: 'bdsm' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(navigate).toHaveBeenLastCalledWith('./studios/bondsmith/index.html');
    expect(screen.queryByTestId('command-palette')).toBeNull();

    // 2. Launch Vault file (`pUC19.dna` -> pStash)
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    input = screen.getByTestId('command-palette-input');
    fireEvent.change(input, { target: { value: 'pUC19.dna' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(navigate).toHaveBeenLastCalledWith(
      './studios/pstash/index.html?file=OSI-Vault%2FPlasmids%2FpUC19.dna',
    );

    // 3. Launch Handoff Inbox item (`Gate frequencies` -> SigCurve)
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    input = screen.getByTestId('command-palette-input');
    fireEvent.change(input, { target: { value: 'Gate frequencies' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(navigate).toHaveBeenLastCalledWith('./studios/sigcurve/index.html?handoff=h_42');

    // 4. Open Catalog Auto-UI tool (`TapeStation Library QC`) and then switch directly to `Gel / Blot` & `Countess` via Cmd+K
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    input = screen.getByTestId('command-palette-input');
    fireEvent.change(input, { target: { value: 'tapestation' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByTestId('auto-ui-renderer')).toBeTruthy();
    expect(
      screen.getByTestId('auto-ui-capability-tapestation-qc').getAttribute('aria-selected'),
    ).toBe('true');
    fireEvent.click(screen.getByTestId('auto-ui-submit'));
    expect(screen.getByTestId('autoui-cli-command').textContent).toContain('tapestation_qc');

    // Switch to another Auto-UI capability (`Gel / Blot`) while already on the Tools view
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    input = screen.getByTestId('command-palette-input');
    fireEvent.change(input, { target: { value: 'Gel / Blot' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('auto-ui-capability-gel-quant').getAttribute('aria-selected')).toBe(
      'true',
    );

    // Switch again to `Countess 3` (`cell-count`) and build command
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    input = screen.getByTestId('command-palette-input');
    fireEvent.change(input, { target: { value: 'countess' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('auto-ui-capability-cell-count').getAttribute('aria-selected')).toBe(
      'true',
    );
    fireEvent.click(screen.getByTestId('auto-ui-submit'));
    expect(screen.getByTestId('autoui-cli-command').textContent).toContain('cell_count');

    // 5. Quick View switches: `Catalog` -> `Studios` -> `Connect AI`
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    fireEvent.change(screen.getByTestId('command-palette-input'), { target: { value: 'Catalog' } });
    fireEvent.keyDown(screen.getByTestId('command-palette-input'), { key: 'Enter' });
    expect(await screen.findByTestId('store-catalog')).toBeTruthy();

    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    fireEvent.change(screen.getByTestId('command-palette-input'), { target: { value: 'Studios' } });
    fireEvent.keyDown(screen.getByTestId('command-palette-input'), { key: 'Enter' });
    expect(await screen.findByTestId('drop-zone-home')).toBeTruthy();

    // Create an active Run via DropZoneHome, return to Catalog, and jump into the Run's Contact Sheet via Cmd+K
    const dropZone = screen.getByTestId('drop-zone-home');
    const fcsFile = new File(['FCS3.1'], 'tube_01.fcs', { type: 'application/octet-stream' });
    await act(async () => {
      fireEvent.drop(dropZone, { dataTransfer: { files: [fcsFile], items: [] } });
    });
    fireEvent.click(await screen.findByTestId('start-run'));
    expect(await screen.findByTestId('contact-sheet-qc')).toBeTruthy();

    // Switch away to Catalog, then search the active Run via Cmd+K to reopen Contact Sheet QC
    fireEvent.click(screen.getByTestId('nav-store'));
    expect(await screen.findByTestId('store-catalog')).toBeTruthy();

    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    fireEvent.change(screen.getByTestId('command-palette-input'), {
      target: { value: 'Contact Sheet' },
    });
    fireEvent.keyDown(screen.getByTestId('command-palette-input'), { key: 'Enter' });
    expect(await screen.findByTestId('contact-sheet-qc')).toBeTruthy();

    // Open Connect AI dialog via Cmd+K
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    fireEvent.change(screen.getByTestId('command-palette-input'), {
      target: { value: 'Connect AI' },
    });
    fireEvent.keyDown(screen.getByTestId('command-palette-input'), { key: 'Enter' });
    const aiDialog = await screen.findByRole('dialog', { name: 'Connect Your AI' });
    expect(aiDialog).toBeTruthy();

    // While Connect AI modal is open, pressing `/` must NOT open Command Palette
    fireEvent.keyDown(aiDialog, { key: '/' });
    expect(screen.queryByTestId('command-palette')).toBeNull();

    // Pressing Cmd+K while Connect AI is open opens Command Palette on top; Escape closes ONLY Command Palette and restores focus inside Connect AI
    const aiBrowserBtn = screen.getByTestId('ai-browser');
    aiBrowserBtn.focus();
    expect(document.activeElement).toBe(aiBrowserBtn);

    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    const layeredInput = screen.getByTestId('command-palette-input') as HTMLInputElement;
    expect(document.activeElement).toBe(layeredInput);
    fireEvent.change(layeredInput, { target: { value: 'flow' } });
    fireEvent.click(screen.getByTestId('command-palette-clear'));
    expect(layeredInput.value).toBe('');
    expect(document.activeElement).toBe(layeredInput);

    fireEvent.keyDown(layeredInput, { key: 'Escape' });
    expect(screen.queryByTestId('command-palette')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Connect Your AI' })).toBeTruthy();
    expect(document.activeElement).toBe(aiBrowserBtn);

    // Selecting a navigation action (e.g. `Catalog`) via Cmd+K while Connect AI is open dismisses Connect AI cleanly
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    fireEvent.change(screen.getByTestId('command-palette-input'), {
      target: { value: 'Catalog' },
    });
    fireEvent.keyDown(screen.getByTestId('command-palette-input'), { key: 'Enter' });
    expect(screen.queryByRole('dialog', { name: 'Connect Your AI' })).toBeNull();
    expect(await screen.findByTestId('store-catalog')).toBeTruthy();

    // Reopen Active Run -> open RecipeShareDrawer -> selecting `Connect AI` via Cmd+K dismisses RecipeShareDrawer so modals never stack
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    fireEvent.change(screen.getByTestId('command-palette-input'), {
      target: { value: 'Contact Sheet' },
    });
    fireEvent.keyDown(screen.getByTestId('command-palette-input'), { key: 'Enter' });
    expect(await screen.findByTestId('contact-sheet-qc')).toBeTruthy();
    fireEvent.click(screen.getByTestId('open-recipe'));
    expect(await screen.findByRole('tab', { name: /Methods/i })).toBeTruthy();

    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    fireEvent.change(screen.getByTestId('command-palette-input'), {
      target: { value: 'Connect AI' },
    });
    fireEvent.keyDown(screen.getByTestId('command-palette-input'), { key: 'Enter' });
    expect(screen.queryByRole('tab', { name: /Methods/i })).toBeNull();
    expect(await screen.findByRole('dialog', { name: 'Connect Your AI' })).toBeTruthy();

    // Close Connect AI, reopen Command Palette, and dismiss via backdrop mousedown
    fireEvent.click(screen.getByRole('button', { name: /Close/i }));
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    expect(screen.getByTestId('command-palette')).toBeTruthy();
    fireEvent.mouseDown(screen.getByTestId('command-palette-backdrop'));
    expect(screen.queryByTestId('command-palette')).toBeNull();
  });

  it('makes zero network calls under strictOffline even when launching r2-lazy remote studios', async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const navigate = vi.fn();

    const r2Studios = STUDIOS.map((s) => ({
      ...s,
      bundled: true,
      deliveryMode: 'r2-lazy' as const,
      entry: `https://bundles.openscienceinfra.com/${s.slug}/${s.version}/index.html`,
    }));
    const getSystemInfo = vi.fn(async () => ({
      deviceClass: 'ipad' as const,
      osVersion: '18.2',
      memoryTierMb: 8192,
      safeAreaInsets: { top: 24, right: 0, bottom: 20, left: 0 },
      vaultRoot: 'OSI-Vault',
      strictOffline: true,
      applePencilSupported: true,
    }));

    render(<App studios={r2Studios} platform={fakePlatform({ getSystemInfo })} navigate={navigate} />);
    const offlineSwitch = screen.getByRole('switch', { name: 'Strict Offline Mode' });
    await waitFor(() => expect(offlineSwitch.getAttribute('aria-checked')).toBe('true'));

    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    expect(screen.getByTestId('command-palette-offline-badge')).toBeTruthy();
    const pstashOption = screen.getByTestId('command-item-studio:pstash');
    expect(within(pstashOption).getByText('Offline blocked')).toBeTruthy();

    fireEvent.click(pstashOption);
    expect(await screen.findByText(/Strict Offline Mode blocked loading pStash/i)).toBeTruthy();
    expect(navigate).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('shows Offline blocked badge on native iOS Tauri runtime when studio.entry is an explicit remote URL under strictOffline', async () => {
    window.__TAURI_INTERNALS__ = {
      invoke: vi.fn() as unknown as <T = unknown>(
        cmd: string,
        args?: Record<string, unknown>,
      ) => Promise<T>,
    };
    try {
      const remoteEntryStudios = STUDIOS.map((s) =>
        s.slug === 'pstash'
          ? { ...s, bundled: true, deliveryMode: undefined, entry: 'https://bundles.openscienceinfra.com/pstash/0.2.1/index.html' }
          : { ...s, bundled: true, deliveryMode: 'r2-lazy' as const, entry: './studios/' + s.slug + '/index.html' },
      );
      const getSystemInfo = vi.fn(async () => ({
        deviceClass: 'ipad' as const,
        osVersion: '18.2',
        memoryTierMb: 8192,
        safeAreaInsets: { top: 24, right: 0, bottom: 20, left: 0 },
        vaultRoot: 'OSI-Vault',
        strictOffline: true,
        applePencilSupported: true,
      }));
      render(
        <App
          studios={remoteEntryStudios}
          platform={fakePlatform({ getSystemInfo })}
          navigate={vi.fn()}
        />,
      );
      const offlineSwitch = screen.getByRole('switch', { name: 'Strict Offline Mode' });
      await waitFor(() => expect(offlineSwitch.getAttribute('aria-checked')).toBe('true'));

      fireEvent.keyDown(document, { key: 'k', metaKey: true });
      // Remote HTTP(S) entry shows 'Offline blocked' even on native iOS Tauri runtime (matching App.tsx launch guard)
      expect(within(screen.getByTestId('command-item-studio:pstash')).getByText('Offline blocked')).toBeTruthy();
      // Local bundled entry on native iOS does NOT show 'Offline blocked'
      expect(within(screen.getByTestId('command-item-studio:flowcyto')).queryByText('Offline blocked')).toBeNull();
    } finally {
      delete window.__TAURI_INTERNALS__;
    }
  });
});
