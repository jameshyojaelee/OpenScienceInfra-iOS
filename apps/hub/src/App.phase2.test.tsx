import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import App from './App';
import { createPreviewPlatform } from './lib/platform';

describe('<App /> Phase 2 full end-to-end Hub workflows', () => {
  it('routes through Home drop zone -> picture disambiguator -> Blinded Contact Sheet -> Safe Re-Apply -> Recipe/Share -> Connect AI -> Store -> Auto-UI', async () => {
    const navigate = vi.fn();
    render(<App platform={createPreviewPlatform()} navigate={navigate} />);

    // 1. Home view renders drop zone, recent Runs ("Continue"), and all 5 Starter Packs
    expect(screen.getByTestId('drop-zone-home')).toBeTruthy();
    expect(screen.getAllByTestId('recent-run').length).toBeGreaterThanOrEqual(2);
    for (const id of ['immunology', 'cell_biology', 'molecular_cloning', 'histology', 'medchem']) {
      expect(screen.getByTestId(`starter-pack-${id}`)).toBeTruthy();
    }

    // 2. Drop a mixed folder (.fcs, .tif, .svs, .csv) -> triggers clinical notice & 1-question picture disambiguator
    const dropZone = screen.getByTestId('drop-zone-home');
    const makeFile = (name: string, relPath: string) => {
      const f = new File(['mock-bytes'], name, { type: 'application/octet-stream' });
      Object.defineProperty(f, 'webkitRelativePath', { value: relPath });
      return f;
    };
    const mixedFiles = [
      makeFile('tube_01.fcs', 'exp42/tube_01.fcs'),
      makeFile('slide_a.svs', 'exp42/slide_a.svs'),
      makeFile('well_a1.tif', 'exp42/well_a1.tif'),
      makeFile('plate.csv', 'exp42/plate.csv'),
    ];
    await act(async () => {
      fireEvent.drop(dropZone, {
        dataTransfer: { files: mixedFiles, items: [] },
      });
    });

    // Clinical strict_offline warning & picture disambiguator appear
    expect(await screen.findByTestId('clinical-offline-notice')).toBeTruthy();
    expect(screen.getByTestId('picture-question')).toBeTruthy();
    fireEvent.click(screen.getByTestId('picture-pixelogy'));

    // Start Run -> opens Blinded Contact Sheet QC
    fireEvent.click(await screen.findByTestId('start-run'));
    expect(await screen.findByTestId('contact-sheet-qc')).toBeTruthy();
    expect(screen.getByTestId('blind-status')).toBeTruthy();

    // 3. Return Home and open the realistic FlowCyto sample run in Contact Sheet QC
    fireEvent.click(screen.getByTestId('nav-home'));
    const flowCard = screen
      .getAllByTestId('recent-run')
      .find((el) => /Example data/i.test(el.textContent ?? '') && /FlowCyto/i.test(el.textContent ?? ''));
    expect(flowCard).toBeTruthy();
    const resumeBtn = flowCard!.querySelector<HTMLButtonElement>('[data-testid="resume-contact-sheet"]')!;
    fireEvent.click(resumeBtn);
    expect(await screen.findByTestId('contact-sheet-qc')).toBeTruthy();

    // Move to Step 2 (Blinded Contact Sheet grid) and verify hand-edited sample badge & Safe Re-Apply modal
    fireEvent.click(screen.getByRole('button', { name: /Blinded Contact Sheet/i }));
    expect(await screen.findByTestId('contact-grid')).toBeTruthy();
    expect(screen.getAllByTestId('hand-edited').length).toBeGreaterThanOrEqual(1);

    // Click Fix on sample #01 -> Safe Template Re-Apply impact diff shows hand-edited override skipped
    fireEvent.click(screen.getByTestId('fix-01'));
    expect(await screen.findByTestId('reapply-all-unedited')).toBeTruthy();
    expect(screen.getByTestId('reapply-only-this')).toBeTruthy();
    expect(screen.getByTestId('reapply-flagged-same-reason')).toBeTruthy();
    fireEvent.click(screen.getByTestId('reapply-only-this'));

    // Open "How this was made" Recipe & Share Drawer from Contact Sheet
    fireEvent.click(screen.getByTestId('open-recipe'));
    expect(await screen.findByRole('tab', { name: /Methods/i })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Share/i }));
    const rawCheckbox = screen.getByRole('checkbox', { name: /Include raw data/i }) as HTMLInputElement;
    expect(rawCheckbox.checked).toBe(false);
    fireEvent.keyDown(document, { key: 'Escape' });

    // 4. Open Connect Your AI Wizard and verify privacy banner & browser-chat summary
    fireEvent.click(screen.getByTestId('open-connect-ai'));
    expect(await screen.findByTestId('privacy-banner')).toBeTruthy();
    expect(screen.getByTestId('privacy-banner').textContent).toContain(
      'Stays here: raw files. Sent to AI: results & plots you approve',
    );
    fireEvent.click(screen.getByTestId('ai-browser'));
    expect(await screen.findByTestId('chat-summary')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Close/i }));

    // 5. Switch to Store Catalog -> labelled preview of Install, Permission-Diff Re-Consent and Rollback Rejection, then Auto-UI
    fireEvent.click(screen.getByTestId('nav-store'));
    expect(await screen.findByTestId('store-catalog')).toBeTruthy();

    // A browser downloads and verifies nothing, and the Store says so
    expect(screen.getByTestId('store-preview-banner').textContent).toContain('without downloading binaries');
    fireEvent.click(screen.getByTestId('store-install-sigcurve'));
    expect(screen.getByTestId('store-sha-status-sigcurve').textContent).toContain('Preview only · not downloaded');
    expect(screen.getByTestId('store-catalog').textContent).not.toMatch(/SHA-256 Verified|Verified & installed/i);
    fireEvent.click(screen.getByTestId('store-upgrade-sigcurve'));
    expect(await screen.findByTestId('permission-reconsent-modal')).toBeTruthy();
    expect(screen.getByTestId('permission-diff-list')).toBeTruthy();
    fireEvent.click(screen.getByTestId('reconsent-cancel-btn'));

    // Trigger rollback rejection security alert
    fireEvent.click(screen.getByTestId('store-test-rollback-sigcurve'));
    expect(await screen.findByTestId('store-security-alert')).toBeTruthy();

    // Launch Tier-2 Lab Skills Auto-UI directly from Store
    fireEvent.click(screen.getByTestId('store-open-autoui-lab-skills'));
    expect(await screen.findByTestId('auto-ui-renderer')).toBeTruthy();
    expect(screen.getByTestId('widget-plate-map')).toBeTruthy();

    // No Python runtime: the inputs are checked and the command is shown, and there is no result to send to QC
    expect(screen.getByTestId('autoui-preview-banner')).toBeTruthy();
    fireEvent.click(screen.getByTestId('auto-ui-submit'));
    expect(screen.getByTestId('autoui-cli-command').textContent).toContain('openscienceinfra run lab-skills qpcr_quant --args');
    expect(screen.getByTestId('auto-ui-renderer').textContent).not.toContain('0.9984');
    expect(screen.queryByTestId('auto-ui-results')).toBeNull();
    expect(screen.queryByTestId('open-in-contact-sheet-btn')).toBeNull();
  });
});
