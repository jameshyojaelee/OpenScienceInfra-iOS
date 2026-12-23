import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  SAMPLE_RECENT_RUNS,
  blindedSamples,
  createRunFromDrop,
  findItem,
  inspectDroppedFiles,
  sampleLabel,
  type HubRun,
  type ReviewWrite,
} from '../lib/runs';
import { ContactSheetQc, type ContactSheetQcProps, type RecomputeUpdates } from './ContactSheetQc';

const flow = SAMPLE_RECENT_RUNS[0]!;
const histology = SAMPLE_RECENT_RUNS[1]!;
const viability = SAMPLE_RECENT_RUNS[2]!;

function setup(run: HubRun, over: Partial<ContactSheetQcProps> = {}) {
  const state = { run };
  const onRecordReview = vi.fn((_review: ReviewWrite): void | Promise<void> => undefined);
  function Harness() {
    const [current, setCurrent] = useState(run);
    state.run = current;
    return <ContactSheetQc run={current} onRunChange={setCurrent} onRecordReview={onRecordReview} {...over} />;
  }
  return { ...render(<Harness />), state, onRecordReview };
}

const number = (run: HubRun, sampleId: string) => sampleLabel(run, sampleId).replace(/\D/g, '');
const card = (run: HubRun, sampleId: string) => screen.getByTestId(`contact-card-${number(run, sampleId)}`);
const disabled = (testId: string) => (screen.getByTestId(testId) as HTMLButtonElement).disabled;
const press = async (el: HTMLElement, key: string) => {
  await act(async () => {
    fireEvent.keyDown(el, { key });
  });
};
const click = async (el: HTMLElement) => {
  await act(async () => {
    fireEvent.click(el);
  });
};
const step = (n: number) => click(screen.getByTestId(`qc-step-${n}`));

/** Steps 1 to 4, up to the point where QC can be closed. */
async function finishQc(run: HubRun) {
  await step(1);
  await click(screen.getByTestId('reference-ok'));
  await step(3);
  for (const item of run.items.filter((i) => i.flags.length > 0)) await press(card(run, item.sampleId), 'a');
  await step(4);
  for (let left = screen.queryAllByTestId('spot-ok'); left.length > 0; left = screen.queryAllByTestId('spot-ok')) await click(left[0]!);
}

describe('ContactSheetQc workflow', () => {
  it('has the four steps and starts on the reference check', () => {
    setup(flow);
    expect(screen.getAllByTestId(/^qc-step-/).map((b) => b.querySelector('span')!.textContent)).toEqual([
      '1. Reference Check',
      '2. Blinded Contact Sheet',
      '3. Flagged Triage',
      '4. 5 Spot Checks',
    ]);
    expect(screen.getByTestId('qc-step-1').getAttribute('aria-current')).toBe('step');
    expect(screen.getByRole('img', { name: /with its overlay/ })).toBeTruthy();
  });

  it('runs from reference check to unblinding', async () => {
    const { state } = setup(flow);
    expect(disabled('unblind-toggle')).toBe(true);
    await finishQc(flow);
    expect(disabled('complete-qc')).toBe(false);
    await click(screen.getByTestId('complete-qc'));
    expect(screen.getByTestId('qc-complete')).toBeTruthy();
    expect(disabled('unblind-toggle')).toBe(true);
    expect(screen.getByTestId('unblind-help').textContent).toBe('Confirm the study design first.');

    await click(screen.getByTestId('confirm-design'));
    expect(state.run.studyState).toBe('LOCKED');
    expect(screen.getByTestId('design-confirmed').textContent).toContain('donor, crossed design, n = 6');
    await click(screen.getByTestId('unblind-toggle'));
    expect(state.run).toMatchObject({ studyState: 'UNBLINDED', blinded: false });
    // Nothing is written to disk here, so the page must not say that it was.
    expect(screen.getByTestId('unblind-help').textContent).toBe(
      'Unblinded in this session. Save or export the run ledger to record it permanently.',
    );
    await step(2);
    expect(within(card(state.run, 'S01')).getByTestId('condition-label').textContent).toBe('Unstimulated');
    expect(screen.queryByTestId(/^accept-/)).toBeNull();
    expect(disabled('unblind-toggle')).toBe(true);
  });

  it('keeps unblinding shut when only the design is confirmed', async () => {
    setup(flow);
    await click(screen.getByTestId('confirm-design'));
    expect(disabled('unblind-toggle')).toBe(true);
    expect(screen.getByTestId('unblind-help').textContent).toBe('Finish QC first.');
  });
});

describe('blinding', () => {
  it('puts no condition, file name or file-order ID anywhere in the page', async () => {
    const { container } = setup(flow);
    for (const n of [1, 2, 3, 4]) {
      await step(n);
      expect(container.innerHTML).not.toMatch(/unstimulated|anti-?cd3|donor\d|\.fcs|art_tcell|\bS\d\d\b/i);
    }
    await step(2);
    expect(screen.getAllByTestId('condition-label').every((l) => l.textContent === 'Condition hidden')).toBe(true);
    expect(screen.getAllByTestId(/^contact-card-/)[0]!.textContent).toContain('Sample #01');
  });

  it('keeps the file table free of sample numbers', async () => {
    setup(flow);
    await click(screen.getByTestId('design-table-toggle'));
    const table = screen.getByTestId('design-table');
    expect(table.textContent).toContain('donor1_unstimulated.fcs');
    expect(table.textContent).not.toMatch(/Sample #/);
  });
});

describe('calibration', () => {
  it('shows the scale, and withholds areas when it is refused', async () => {
    setup(histology);
    expect(screen.getByTestId('calibration-badge').dataset.status).toMatch(/measured|bound/);
    expect(screen.getByTestId('scale-bar')).toBeTruthy();
    const refused = histology.items.find((i) => i.calibration!.status === 'refused')!;
    fireEvent.change(screen.getByTestId('reference-select'), { target: { value: number(histology, refused.sampleId) } });
    expect(screen.getByTestId('calibration-badge').dataset.status).toBe('refused');
    expect(screen.getByTestId('calibration-refused')).toBeTruthy();
    expect(screen.queryByTestId('scale-bar')).toBeNull();
    const section = screen.getByRole('region', { name: 'Reference Check' });
    expect(section.textContent).toContain('Withheld (no scale)');
    expect(section.textContent).not.toMatch(/\d µm²|1 µm\/px/);
  });

  it('says when no scale is needed', () => {
    setup(flow);
    expect(screen.getByTestId('calibration-badge').dataset.status).toBe('not_needed');
  });
});

describe('triage', () => {
  it('tells technical flags and biological outliers apart', async () => {
    setup(flow);
    await step(3);
    expect(screen.getAllByTestId(/^contact-card-/)).toHaveLength(3);
    expect(screen.getAllByTestId('flag-technical')).toHaveLength(2);
    const outlier = screen.getByTestId('flag-biological');
    expect(outlier.textContent).toContain('Biological Outlier: Extreme MFI shift');
    expect(outlier.textContent).toContain('Keep it unless you find a technical cause');
  });

  it('accepts with A, saves the review, and moves to the next open card', async () => {
    const { state, onRecordReview } = setup(flow);
    await step(2);
    const [first, second] = blindedSamples(flow);
    await press(card(flow, first!.item.sampleId), 'a');
    expect(findItem(state.run, first!.item.sampleId).decision).toBe('approved');
    const { path, record } = onRecordReview.mock.calls[0]![0];
    expect(path).toMatch(new RegExp(`^Reviews/${first!.item.artifactId}/[0-9a-f-]{36}\\.json$`));
    expect(record).toMatchObject({ schemaVersion: 'review.v1', decision: 'approved', blindedAtReview: true });
    expect(document.activeElement).toBe(card(flow, second!.item.sampleId));
  });

  it('excludes with X only after a reason is given, and warns about biology', async () => {
    const { state, onRecordReview } = setup(flow);
    await step(3);
    await press(card(flow, 'S06'), 'x');
    expect(screen.getByTestId('biology-warning')).toBeTruthy();
    expect(disabled('reason-submit')).toBe(true);
    fireEvent.change(screen.getByTestId('reason-input'), { target: { value: '   ' } });
    expect(disabled('reason-submit')).toBe(true);
    fireEvent.submit(screen.getByTestId('reason-input').closest('form')!);
    expect(onRecordReview).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('reason-input'), { target: { value: 'Laser fault in the run log' } });
    await click(screen.getByTestId('reason-submit'));
    expect(onRecordReview.mock.calls[0]![0].record).toMatchObject({ decision: 'rejected', reason: 'Laser fault in the run log' });
    expect(findItem(state.run, 'S06').decision).toBe('rejected');
  });

  it('changes nothing when the review cannot be saved', async () => {
    const onRecordReview = vi.fn(async () => { throw new Error('disk full'); });
    const { state } = setup(flow, { onRecordReview });
    await step(2);
    await press(card(flow, 'S01'), 'a');
    expect(screen.getByTestId('qc-error').textContent).toContain('could not be saved');
    expect(findItem(state.run, 'S01').decision).toBe('pending');
  });

  it('keeps both decisions when two saves overlap', async () => {
    const finish: Array<() => void> = [];
    const { state } = setup(flow, { onRecordReview: () => new Promise<void>((ok) => finish.push(ok)) });
    await step(2);
    await press(card(flow, 'S01'), 'a');
    await press(card(flow, 'S01'), 'a');
    await press(card(flow, 'S02'), 'a');
    expect(finish).toHaveLength(2);
    await act(async () => finish.reverse().forEach((f) => f()));
    expect(state.run.items.slice(0, 3).map((i) => i.decision)).toEqual(['approved', 'approved', 'pending']);
    expect(state.run.reviews).toHaveLength(2);
  });

  it('ignores browser shortcuts such as Ctrl+A', async () => {
    const { onRecordReview } = setup(flow);
    await step(2);
    fireEvent.keyDown(card(flow, 'S01'), { key: 'a', ctrlKey: true });
    fireEvent.keyDown(card(flow, 'S01'), { key: 'x', metaKey: true });
    expect(onRecordReview).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('will not accept files that have no results', async () => {
    const dropped = createRunFromDrop(inspectDroppedFiles([{ name: 'a.fcs' }]));
    const { onRecordReview } = setup(dropped);
    expect(disabled('reference-ok')).toBe(true);
    expect(screen.queryByRole('img', { name: /Example drawing/ })).toBeNull();
    await step(2);
    expect(disabled('accept-01')).toBe(true);
    await press(screen.getByTestId('contact-card-01'), 'a');
    expect(onRecordReview).not.toHaveBeenCalled();
    expect(screen.getByTestId('qc-error').textContent).toContain('no results');
  });

  it('lets a pulled table be accepted, and says that its contents are not shown', async () => {
    const size = { key: 'size_bytes', label: 'File size', value: 18, unit: 'B' };
    const file = { ...flow.items[0]!, sampleId: 'S01', artifactId: 'pull_1', flags: [], metrics: [size], thumbnailDataUrl: null, sizeBytes: 18, sha256: 'a'.repeat(64) };
    const pulled: HubRun = {
      ...flow,
      source: 'pulled',
      design: null,
      items: [
        { ...file, fileName: 'counts.csv', calibration: null },
        { ...file, sampleId: 'S02', artifactId: 'pull_2', fileName: 'field.tif', calibration: { status: 'refused', umPerPx: null } },
      ],
    };
    const { onRecordReview } = setup(pulled);
    await step(2);
    const table = card(pulled, 'S01');
    expect(table.textContent).toContain('Its contents are not shown here');
    expect(table.textContent).not.toContain('no results');
    expect(disabled(`accept-${number(pulled, 'S02')}`)).toBe(true);
    await click(screen.getByTestId(`accept-${number(pulled, 'S01')}`));
    expect(onRecordReview.mock.calls.map(([r]) => [r.record.artifactId, r.record.decision])).toEqual([['pull_1', 'approved']]);
  });
});

describe('safe template re-apply', () => {
  const openFix = async (sampleId = 'S04', value = '1300') => {
    await step(3);
    await press(card(flow, sampleId), 'f');
    fireEvent.change(screen.getByTestId('param-cd69PositiveThreshold'), { target: { value } });
  };

  it('previews the impact of all three scopes and needs a real change', async () => {
    setup(flow);
    await step(3);
    await press(card(flow, 'S04'), 'f');
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getAllByTestId(/^reapply-(only|flagged|all)/).map((b) => b.textContent)).toEqual([
      'Only this sample1 sample will change. 0 hand-edited samples will be kept as is.',
      'Flagged with same reason2 samples will change. 0 hand-edited samples will be kept as is.',
      'All unedited11 samples will change. 1 hand-edited sample will be kept as is.',
    ]);
    expect(disabled('reapply-only-this')).toBe(true);
    const input = screen.getByTestId('param-cd69PositiveThreshold');
    fireEvent.change(input, { target: { value: '' } });
    expect(disabled('reapply-only-this')).toBe(true);
    fireEvent.change(input, { target: { value: '1300' } });
    expect(disabled('reapply-only-this')).toBe(false);
    expect(screen.getByTestId('reapply-changes').textContent).toBe('cd69 positive threshold: 1200 to 1300');
  });

  it.each([
    ['reapply-only-this', ['S04']],
    ['reapply-flagged-same-reason', ['S04', 'S09']],
    ['reapply-all-unedited', flow.items.map((i) => i.sampleId).filter((id) => id !== 'S08')],
  ])('%s changes the right samples and never the hand-edited one', async (button, expected) => {
    const { state, onRecordReview } = setup(flow);
    await openFix();
    await click(screen.getByTestId(button));
    const changed = state.run.items.filter((i) => i.params.cd69PositiveThreshold === 1300).map((i) => i.sampleId);
    expect(changed).toEqual(expected);
    expect(findItem(state.run, 'S08')).toBe(findItem(flow, 'S08'));
    expect(onRecordReview.mock.calls[0]![0].record).toMatchObject({
      decision: 'needs_revision',
      reason: expect.stringContaining('cd69PositiveThreshold 1200 to 1300'),
    });
  });

  it('keeps changed samples open until the engine returns new results', async () => {
    let finish!: (updates: RecomputeUpdates) => void;
    const onRecompute = vi.fn((_run: HubRun, _ids: string[]) => new Promise<RecomputeUpdates>((ok) => { finish = ok; }));
    const { state } = setup({ ...flow, source: 'pulled' }, { onRecompute });
    await openFix();
    await click(screen.getByTestId('reapply-flagged-same-reason'));
    expect(onRecompute.mock.calls[0]![1]).toEqual(['S04', 'S09']);
    expect(findItem(onRecompute.mock.calls[0]![0], 'S09').params.cd69PositiveThreshold).toBe(1300);
    expect(screen.getByTestId('recompute-banner').textContent).toContain('2 samples with new settings and old numbers');
    expect(disabled(`accept-${number(flow, 'S04')}`)).toBe(true);
    await act(async () => finish({ S04: { flags: [] } }));
    expect(screen.queryByTestId('recompute-banner')).toBeNull();
    expect(findItem(state.run, 'S04')).toMatchObject({ flags: [], recomputePending: false });
  });

  it('offers a retry when recomputing fails, and says what to do without an engine', async () => {
    const onRecompute = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce({});
    const first = setup({ ...flow, source: 'pulled' }, { onRecompute });
    await openFix();
    await click(screen.getByTestId('reapply-only-this'));
    expect(screen.getByTestId('qc-error').textContent).toContain('could not be computed');
    await click(screen.getByTestId('recompute-retry'));
    expect(first.state.run.items.some((i) => i.recomputePending)).toBe(false);
    first.unmount();

    setup({ ...flow, source: 'pulled' });
    await openFix();
    await click(screen.getByTestId('reapply-only-this'));
    expect(screen.getByTestId('recompute-banner').textContent).toContain('Run them again in FlowCyto');
  });

  it('opens an AI suggestion filled in but not applied', () => {
    const { state } = setup(flow, { initialFix: { sampleId: 'S04', params: { cd69PositiveThreshold: 1450 } } });
    expect((screen.getByTestId('param-cd69PositiveThreshold') as HTMLInputElement).value).toBe('1450');
    expect(findItem(state.run, 'S04').params.cd69PositiveThreshold).toBe(1200);
  });

  it('closes on Escape without changing anything', async () => {
    const { state } = setup(flow);
    await openFix();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(state.run).toBe(flow);
  });
});

describe('spot checks', () => {
  it('wait for triage, then need all five', async () => {
    setup(flow);
    await step(4);
    expect(screen.getByTestId('spot-waiting')).toBeTruthy();
    expect(disabled('complete-qc')).toBe(true);
    await step(3);
    for (const id of ['S04', 'S06', 'S09']) await press(card(flow, id), 'a');
    await step(4);
    expect(screen.getAllByTestId('spot-check-card')).toHaveLength(5);
    expect(screen.getByTestId('qc-blockers').textContent).toContain('Confirm 5 more spot checks.');
  });

  it('a failed check goes to triage and a new set is drawn', async () => {
    const { state } = setup(flow);
    await step(3);
    for (const id of ['S04', 'S06', 'S09']) await press(card(flow, id), 'a');
    await step(4);
    const failed = state.run.spotCheckIds![0]!;
    await click(screen.getAllByTestId('spot-problem')[0]!);
    fireEvent.change(screen.getByTestId('reason-input'), { target: { value: 'Gate cuts the population' } });
    await click(screen.getByTestId('reason-submit'));
    await waitFor(() => expect(screen.getByTestId('qc-step-3').getAttribute('aria-current')).toBe('step'));
    expect(card(flow, failed).dataset.decision).toBe('needs_revision');
    expect(state.run.spotCheckIds).toBeNull();
  });
});

describe('design card', () => {
  it('refuses a design the table contradicts', async () => {
    const { state } = setup(flow);
    fireEvent.click(screen.getByTestId('design-nested'));
    await click(screen.getByTestId('confirm-design'));
    expect(screen.getByTestId('design-error').textContent).toContain('more than one condition');
    expect(state.run.design?.source).toBe('inferred_from_filename');
  });

  it('lets a dropped run be described file by file', async () => {
    const { state } = setup(createRunFromDrop(inspectDroppedFiles([{ name: 'a.fcs' }, { name: 'b.fcs' }])));
    expect(screen.getByTestId('design-summary').textContent).toContain('2 samples need a unit or condition');
    await click(screen.getByTestId('confirm-design'));
    for (const name of ['a', 'b']) {
      fireEvent.change(screen.getByLabelText(`Unit ID for ${name}.fcs`), { target: { value: `mouse_${name}` } });
      fireEvent.change(screen.getByLabelText(`Condition for ${name}.fcs`), { target: { value: name === 'a' ? 'control' : 'treated' } });
    }
    fireEvent.change(screen.getByTestId('design-unit'), { target: { value: 'mouse' } });
    await click(screen.getByTestId('confirm-design'));
    expect(state.run.design).toMatchObject({ source: 'user_confirmed', experimentalUnit: 'mouse', unitVsCondition: 'nested' });
  });
});

it('opens a finished run read-only', () => {
  setup(viability);
  expect(screen.getByTestId('qc-complete')).toBeTruthy();
  expect(screen.getByTestId('blind-status').textContent).toBe('Unblinded');
});
