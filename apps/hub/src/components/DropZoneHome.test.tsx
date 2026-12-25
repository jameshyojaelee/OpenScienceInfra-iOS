import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { FOLDER_PREF_PREFIX, SAMPLE_RECENT_RUNS, type DroppedFile } from '../lib/runs';
import { DropZoneHome, type DropZoneHomeProps } from './DropZoneHome';

const store = new Map<string, string>();

function setup(over: Partial<DropZoneHomeProps> = {}) {
  const props = {
    recentRuns: [] as DropZoneHomeProps['recentRuns'],
    onStartRuns: vi.fn(),
    onOpenContactSheet: vi.fn(),
    onOpenRecipe: vi.fn(),
    onOpenPack: vi.fn(),
    onOpenStore: vi.fn(),
  };
  return { ...render(<DropZoneHome {...props} {...over} />), props };
}

/** A browser file, with the folder path a folder picker would give it. */
function file(name: string, folder?: string, body: BlobPart = 'x') {
  const f = new File([body], name);
  if (folder) Object.defineProperty(f, 'webkitRelativePath', { value: `${folder}/${name}` });
  return f;
}

const drop = (files: File[]) => fireEvent.drop(screen.getByTestId('drop-zone-home'), { dataTransfer: { files, items: [] } });

beforeEach(() => {
  store.clear();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
});

describe('DropZoneHome', () => {
  it('shows what was dropped and starts one run per studio', async () => {
    const { props } = setup();
    drop([file('a.fcs'), file('b.fcs'), file('c.csv'), file('d.xyz')]);
    expect((await screen.findByTestId('drop-group-cytometry')).textContent).toBe('Flow cytometry: 2');
    expect(screen.getByTestId('drop-group-table').textContent).toBe('Tables: 1');
    expect(screen.getByText('1 file not recognised and left out.')).toBeTruthy();
    expect(screen.getByText(/Creates 2 runs/)).toBeTruthy();
    expect(screen.queryByTestId('clinical-offline-notice')).toBeNull();
    fireEvent.click(screen.getByTestId('start-run'));
    const runs = props.onStartRuns.mock.calls[0]![0];
    expect(runs.map((r: { studioSlug: string }) => r.studioSlug)).toEqual(['flowcyto', 'sigcurve']);
    expect(runs.every((r: { blinded: boolean }) => r.blinded)).toBe(true);
    expect(screen.queryByTestId('drop-breakdown')).toBeNull();
  });

  it('takes files from the input, and reads bytes as well as names', async () => {
    setup();
    const dicom = new Uint8Array(140);
    dicom.set(new TextEncoder().encode('DICM'), 128);
    fireEvent.change(screen.getByTestId('file-input'), { target: { files: [file('scan.png', undefined, dicom)] } });
    expect((await screen.findByTestId('clinical-offline-notice')).textContent).toContain('strict_offline');
    expect(screen.queryByTestId('picture-question')).toBeNull();
  });

  it('asks one picture question, remembers it by default, and routes the next drop by itself', async () => {
    const { props } = setup();
    fireEvent.change(screen.getByTestId('folder-input'), { target: { files: [file('1.tif', 'counts'), file('2.tif', 'counts')] } });
    expect(await screen.findByText('What kind of images are in counts?')).toBeTruthy();
    expect((screen.getByTestId('start-run') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('remember-folder') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cell counts (CytoCount)' }));
    expect(store.get(`${FOLDER_PREF_PREFIX}counts`)).toBe('cytocount');
    fireEvent.click(screen.getByTestId('start-run'));

    fireEvent.change(screen.getByTestId('folder-input'), { target: { files: [file('3.tif', 'counts')] } });
    await screen.findByTestId('drop-breakdown');
    expect(screen.queryByTestId('picture-question')).toBeNull();
    fireEvent.click(screen.getByTestId('start-run'));
    expect(props.onStartRuns.mock.calls.map((c) => c[0][0].studioSlug)).toEqual(['cytocount', 'cytocount']);
  });

  it('does not save the answer when asked not to, or when there is no folder', async () => {
    setup();
    fireEvent.change(screen.getByTestId('folder-input'), { target: { files: [file('1.tif', 'gels')] } });
    fireEvent.click(await screen.findByTestId('remember-folder'));
    fireEvent.click(screen.getByTestId('picture-pixelogy'));
    drop([file('loose.png')]);
    expect(await screen.findByText('What kind of images are in this drop?')).toBeTruthy();
    const box = screen.getByTestId('remember-folder') as HTMLInputElement;
    expect([box.checked, box.disabled]).toEqual([false, true]);
    fireEvent.click(screen.getByTestId('picture-pixelogy'));
    expect(store.size).toBe(0);
  });

  it('walks a dropped folder, including listings that come in batches', async () => {
    const { props } = setup();
    const leaf = (name: string) => ({
      isFile: true, isDirectory: false, name, fullPath: `/plate/${name}`,
      file: (ok: (f: File) => void) => ok(new File(['x'], name)),
    });
    const batches = [[leaf('a.fcs')], [leaf('b.fcs'), leaf('.DS_Store')], []];
    const folder = {
      isFile: false, isDirectory: true, name: 'plate', fullPath: '/plate',
      createReader: () => ({ readEntries: (ok: (e: unknown[]) => void) => ok(batches.shift() ?? []) }),
    };
    fireEvent.drop(screen.getByTestId('drop-zone-home'), { dataTransfer: { files: [], items: [{ webkitGetAsEntry: () => folder }] } });
    fireEvent.click(await screen.findByTestId('start-run'));
    expect(props.onStartRuns.mock.calls[0]![0][0].items.map((i: { path: string }) => i.path)).toEqual(['plate/a.fcs', 'plate/b.fcs']);
  });

  it('uses the native picker and native drops when the host has them', async () => {
    const pickFiles = vi.fn(async (): Promise<DroppedFile[]> => [{ name: 'a.gb', path: '/v/a.gb', sizeBytes: 1 }]);
    const { props, rerender } = setup({ pickFiles });
    fireEvent.click(screen.getByTestId('choose-files'));
    expect(await screen.findByTestId('drop-group-plasmid')).toBeTruthy();
    rerender(<DropZoneHome {...props} incomingFiles={[{ name: 'b.sdf', path: '/v/b.sdf' }]} />);
    expect(await screen.findByTestId('drop-group-chemistry')).toBeTruthy();
    expect(screen.queryByTestId('drop-group-plasmid')).toBeNull();
  });

  it('says so when files cannot be read', async () => {
    setup({ pickFiles: async () => { throw new Error('denied'); } });
    fireEvent.click(screen.getByTestId('choose-files'));
    expect((await screen.findByRole('alert')).textContent).toContain('could not be read');
  });

  it('will not start a run from files no studio opens', async () => {
    setup();
    drop([file('notes.xyz')]);
    expect(((await screen.findByTestId('start-run')) as HTMLButtonElement).disabled).toBe(true);
  });

  it('lists recent runs with state, progress and both ways back in', () => {
    const { props } = setup({ recentRuns: SAMPLE_RECENT_RUNS });
    const cards = screen.getAllByTestId('recent-run');
    expect(cards.map((c) => within(c).getByTestId('study-state').textContent)).toEqual(['EXPLORATORY', 'EXPLORATORY', 'UNBLINDED']);
    expect(cards.map((c) => within(c).getByRole('progressbar').getAttribute('aria-valuenow'))).toEqual(['0', '0', '100']);
    expect(within(cards[0]!).getByText('Example data')).toBeTruthy();
    fireEvent.click(within(cards[1]!).getByTestId('resume-contact-sheet'));
    fireEvent.click(within(cards[2]!).getByTestId('resume-recipe'));
    expect(props.onOpenContactSheet).toHaveBeenCalledWith(SAMPLE_RECENT_RUNS[1]);
    expect(props.onOpenRecipe).toHaveBeenCalledWith(SAMPLE_RECENT_RUNS[2]);
  });

  it('hides the Continue section when there are no runs', () => {
    setup();
    expect(screen.queryByText('Continue')).toBeNull();
    expect(screen.getByTestId('drop-zone-home')).toBeTruthy();
  });

  it('hashes host folder paths in localStorage and skips persisting folder prefs on clinical drops', async () => {
    const { rerender, props } = setup({
      incomingFiles: [{ name: 'cell1.tif', path: '/Users/clinician/SecretCohort/cell1.tif', sizeBytes: 10 }],
    });
    expect(await screen.findByTestId('picture-question')).toBeTruthy();
    fireEvent.click(screen.getByTestId('picture-cytocount'));
    // Cleartext host path MUST NOT appear in localStorage keys
    expect([...store.keys()].some((k) => k.includes('SecretCohort') || k.includes('/Users/'))).toBe(false);
    expect([...store.keys()].some((k) => k.startsWith(`${FOLDER_PREF_PREFIX}sha256:`))).toBe(true);

    // Mixed drop containing a clinical slide + loose folder image MUST NOT persist folder prefs to localStorage
    store.clear();
    rerender(
      <DropZoneHome
        {...props}
        incomingFiles={[
          { name: 'patient.svs', path: 'clinical_batch/patient.svs', sizeBytes: 100 },
          { name: 'overview.png', path: 'clinical_batch/overview.png', sizeBytes: 50 },
        ]}
      />,
    );
    expect(await screen.findByTestId('clinical-offline-notice')).toBeTruthy();
    fireEvent.click(screen.getByTestId('picture-pixelogy'));
    expect(store.size).toBe(0);
  });
});
