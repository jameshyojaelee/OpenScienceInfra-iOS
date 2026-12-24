import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import App from './App';
import { createPreviewPlatform } from './lib/platform';

describe('<App /> Hub end-to-end workflows', () => {
  it('routes through Home drop strip -> picture disambiguator -> Blinded Contact Sheet -> Recipe/Share -> Connect AI -> Catalog -> Tools', async () => {
    const navigate = vi.fn();
    render(<App platform={createPreviewPlatform()} navigate={navigate} />);

    // 1. Clean Home starts with drop strip and studio grid (no fake example runs or redundant starter packs)
    expect(screen.getByTestId('drop-zone-home')).toBeTruthy();
    expect(screen.queryByTestId('recent-run')).toBeNull();
    expect(screen.getAllByTestId('studio-card').length).toBeGreaterThanOrEqual(7);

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

    expect(await screen.findByTestId('clinical-offline-notice')).toBeTruthy();
    expect(screen.getByTestId('picture-question')).toBeTruthy();
    fireEvent.click(screen.getByTestId('picture-pixelogy'));

    // Start Run -> opens Blinded Contact Sheet QC
    fireEvent.click(await screen.findByTestId('start-run'));
    expect(await screen.findByTestId('contact-sheet-qc')).toBeTruthy();
    expect(screen.getByTestId('blind-status')).toBeTruthy();

    // Open Recipe & Share Drawer from Contact Sheet (clinical .svs run keeps raw-data export blocked)
    fireEvent.click(screen.getByTestId('open-recipe'));
    expect(await screen.findByRole('tab', { name: /Methods/i })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Share/i }));
    expect(screen.queryByRole('checkbox', { name: /Include raw data/i })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });

    // Return Home -> created runs now appear in Continue
    fireEvent.click(screen.getByTestId('nav-home'));
    expect(screen.getAllByTestId('recent-run').length).toBeGreaterThanOrEqual(1);

    // 3. Open Connect AI modal and verify privacy note & browser-chat panel
    fireEvent.click(screen.getByTestId('open-connect-ai'));
    expect(await screen.findByTestId('privacy-banner')).toBeTruthy();
    expect(screen.getByTestId('privacy-banner').textContent).toContain('Raw files stay on device');
    fireEvent.click(screen.getByTestId('ai-browser'));
    expect(await screen.findByTestId('chat-blocked')).toBeTruthy(); // clinical .svs run stays blocked
    fireEvent.click(screen.getByRole('button', { name: /Close/i }));

    // 4. Switch to Catalog -> clean studio cards without fake demo buttons -> open Lab Skills Tools
    fireEvent.click(screen.getByTestId('nav-store'));
    expect(await screen.findByTestId('store-catalog')).toBeTruthy();
    expect(screen.queryByTestId('store-install-sigcurve')).toBeNull();

    fireEvent.click(screen.getByTestId('store-open-autoui-lab-skills'));
    expect(await screen.findByTestId('auto-ui-renderer')).toBeTruthy();
    expect(screen.getByTestId('widget-plate-map')).toBeTruthy();

    expect(screen.getByTestId('autoui-preview-banner')).toBeTruthy();
    fireEvent.click(screen.getByTestId('auto-ui-submit'));
    expect(screen.getByTestId('autoui-cli-command').textContent).toContain('openscienceinfra run lab-skills qpcr_quant --args');
    expect(screen.queryByTestId('auto-ui-results')).toBeNull();
  });
});
