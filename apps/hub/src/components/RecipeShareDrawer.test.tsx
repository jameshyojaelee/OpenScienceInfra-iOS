import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { SAMPLE_RECENT_RUNS, createRunFromDrop, inspectDroppedFiles, type HubRun } from '../lib/runs';
import { RecipeShareDrawer, type RecipeShareDrawerProps } from './RecipeShareDrawer';

const flow = SAMPLE_RECENT_RUNS[0]!;
const histology = SAMPLE_RECENT_RUNS[1]!;

function setup(run: HubRun = flow, over: Partial<RecipeShareDrawerProps> = {}) {
  const props = { run, onClose: vi.fn(), onOpenPulledRun: vi.fn() };
  return { ...render(<RecipeShareDrawer {...props} {...over} />), props };
}

const click = async (testId: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(testId));
  });
};

const writeText = vi.fn(async (_text: string) => {});
beforeEach(() => {
  writeText.mockClear();
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});

describe('RecipeShareDrawer', () => {
  it('shows Methods from steps that ran, with a verified ledger', async () => {
    setup();
    const text = screen.getByTestId('methods-text').textContent!;
    expect(text).toContain('FlowCyto 0.1.13');
    expect(text).not.toMatch(/t-test/);
    expect(screen.getByText(/Written from 3 steps that ran\. 1 refused or failed attempt is left out\./)).toBeTruthy();
    expect(screen.getByTestId('ledger-chain-status').dataset.status).toBe('verified');
    await click('copy-methods');
    expect(writeText).toHaveBeenCalledWith(text);
  });

  it('warns when the ledger was edited', () => {
    setup({ ...flow, ledgerEvents: flow.ledgerEvents.map((e, i) => (i === 1 ? { ...e, params: {} } : e)) });
    expect(screen.getByTestId('ledger-chain-status').dataset.status).toBe('broken');
    expect(screen.getByRole('alert').textContent).toContain('broken at entry 2');
  });

  it('shows the recipe and the command, both copyable', async () => {
    setup();
    await click('drawer-tab-recipe');
    expect(screen.getByTestId('osi-yaml').textContent).toMatch(/^osi: 1\n/);
    await click('copy-cli');
    expect(writeText).toHaveBeenCalledWith('openscienceinfra recipe run osi.yaml --offline --locked');
  });

  it('explains when nothing has run', async () => {
    setup(createRunFromDrop(inspectDroppedFiles([{ name: 'a.fcs' }])));
    expect(screen.getByTestId('methods-text').textContent).toContain('nothing to report');
    await click('drawer-tab-recipe');
    expect(screen.getByTestId('recipe-error').textContent).toContain('No analysis has run yet');
    await click('drawer-tab-share');
    expect(screen.getByTestId('share-error')).toBeTruthy();
  });

  it('shares without raw data by default, and hands the host a real zip', async () => {
    const onSavePackage = vi.fn(async () => {});
    setup(flow, { onSavePackage });
    await click('drawer-tab-share');
    expect((screen.getByTestId('include-raw') as HTMLInputElement).checked).toBe(false);
    await click('save-package');
    const [pkg, zip] = onSavePackage.mock.calls[0] as unknown as [{ includesRawData: boolean; rawFiles: unknown[] }, Uint8Array];
    expect(pkg).toMatchObject({ includesRawData: false, rawFiles: [] });
    expect([...zip.slice(0, 2)]).toEqual([0x50, 0x4b]);
    await click('include-raw');
    expect(screen.getByTestId('share-files').textContent).toContain('+ 12 raw files');
    expect(screen.queryByTestId('clinical-raw-warning')).toBeNull();
  });

  it('warns when clinical raw files would go along', async () => {
    setup(histology, { onSavePackage: vi.fn() });
    await click('drawer-tab-share');
    expect(screen.queryByTestId('clinical-raw-warning')).toBeNull();
    await click('include-raw');
    expect(screen.getByTestId('clinical-raw-warning').textContent).toContain('identify a patient');
  });

  it('cannot promise raw files in a browser', async () => {
    setup();
    await click('drawer-tab-share');
    const box = screen.getByTestId('include-raw') as HTMLInputElement;
    expect([box.checked, box.disabled]).toEqual([false, true]);
    expect(screen.getByText('Raw files can only be added in the desktop app.')).toBeTruthy();
  });

  it('shows the SLURM submit script for a cluster', async () => {
    setup();
    await click('drawer-tab-share');
    expect(screen.queryByTestId('submit-script')).toBeNull();
    await click('share-cluster_slurm');
    expect(screen.getByTestId('submit-script').textContent).toContain('recipe check osi.yaml --locked');
    expect(screen.getByTestId('share-files').textContent).toContain('compiled/01-event_qc.sbatch');
  });

  it('reports a package that could not be saved', async () => {
    setup(flow, { onSavePackage: async () => { throw new Error('disk full'); } });
    await click('drawer-tab-share');
    await click('save-package');
    expect(screen.getByRole('alert').textContent).toBe('The package could not be saved.');
  });

  it('opens pulled outputs blinded, and explains bad files', async () => {
    const { props } = setup();
    await click('drawer-tab-pull');
    const box = screen.getByTestId('pull-json');
    expect((screen.getByTestId('open-pulled') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(box, { target: { value: '{"schema":"x"}' } });
    await click('open-pulled');
    expect(screen.getByRole('alert').textContent).toContain('not a contact-sheet.json');
    expect(props.onOpenPulledRun).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: JSON.stringify({ schema: 'osi.contact-sheet/1', runId: 'r1', studioSlug: 'flowcyto', blinded: false, items: [{ sampleId: 'S01', fileName: 'a.fcs' }] }) } });
    expect(screen.getByRole('button', { name: 'Open Pulled Outputs in Contact Sheet' })).toBeTruthy();
    await click('open-pulled');
    expect(props.onOpenPulledRun.mock.calls[0]![0]).toMatchObject({ runId: 'r1', blinded: true, source: 'pulled' });
  });

  it('is a labelled dialog with arrow-key tabs, Escape, and focus kept inside', () => {
    const { props } = setup();
    const dialog = screen.getByRole('dialog', { name: 'How This Was Made & Share' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(screen.getByTestId('drawer-tab-methods'), { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByTestId('drawer-tab-recipe'));
    expect(screen.getByRole('tabpanel', { name: 'Recipe & CLI' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it('rejects >10 MB pull files before reading text and blocks export/copy when ledger chain is broken', async () => {
    const tampered = {
      ...flow,
      ledgerEvents: flow.ledgerEvents.map((e, i) => (i === 0 ? { ...e, entryHash: 'f'.repeat(64) } : e)),
    };
    setup(tampered, { onSavePackage: vi.fn() });
    expect((screen.getByTestId('copy-methods') as HTMLButtonElement).disabled).toBe(true);

    await click('drawer-tab-recipe');
    expect((screen.getByTestId('copy-yaml') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('copy-cli') as HTMLButtonElement).disabled).toBe(true);

    await click('drawer-tab-share');
    expect((screen.getByTestId('save-package') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('copy-package') as HTMLButtonElement).disabled).toBe(true);

    await click('drawer-tab-pull');
    const textSpy = vi.fn(async () => '{}');
    const hugeFile = {
      name: 'huge.json',
      size: 11 * 1024 * 1024,
      text: textSpy,
    } as unknown as File;
    await act(async () => {
      fireEvent.drop(screen.getByTestId('pull-json'), { dataTransfer: { files: [hugeFile] } });
    });
    expect(textSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('10 MB max');
  });
});
