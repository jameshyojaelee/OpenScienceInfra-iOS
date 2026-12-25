import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  SAMPLE_RECENT_RUNS,
  blindedSamples,
  buildContactSheetAudit,
  buildContactSheetAuditJson,
  createRunFromDrop,
  findItem,
  inspectDroppedFiles,
  sampleLabel,
  verifyContactSheetAudit,
  type ContactSheetAuditV1,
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
    await click(screen.getByTestId(`fix-${number(flow, sampleId)}`));
    fireEvent.change(screen.getByTestId('param-cd69PositiveThreshold'), { target: { value } });
  };

  it('previews the impact of all three scopes and needs a real change', async () => {
    setup(flow);
    await step(3);
    await click(screen.getByTestId(`fix-${number(flow, 'S04')}`));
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

describe('keyboard review workflow, suppression, and undo stack', () => {
  const pressGlobal = async (key: string, opts: KeyboardEventInit = {}) => {
    await act(async () => {
      fireEvent.keyDown(window, { key, ...opts });
    });
  };

  it('navigates with J/ArrowRight and K/ArrowLeft, clamps at boundaries, and shows the obsidian keyboard legend', async () => {
    setup(flow);
    await step(2);
    const ordered = blindedSamples(flow);
    const legend = screen.getByTestId('keyboard-legend');
    expect(legend.textContent).toContain('Next');
    expect(legend.textContent).toContain('Prev');
    expect(legend.textContent).toContain('Pass');
    expect(legend.textContent).toContain('Flag');
    expect(legend.textContent).toContain('Exclude');
    expect(legend.textContent).toContain('Undo');

    // First card starts active; pressing K or ArrowLeft at index 0 clamps to Sample #01
    expect(card(flow, ordered[0]!.item.sampleId).getAttribute('data-active')).toBe('true');
    await pressGlobal('k');
    expect(document.activeElement).toBe(card(flow, ordered[0]!.item.sampleId));
    await pressGlobal('ArrowLeft');
    expect(document.activeElement).toBe(card(flow, ordered[0]!.item.sampleId));

    // J and ArrowRight step forward through shuffled samples
    await pressGlobal('j');
    expect(document.activeElement).toBe(card(flow, ordered[1]!.item.sampleId));
    expect(card(flow, ordered[1]!.item.sampleId).getAttribute('data-active')).toBe('true');
    await pressGlobal('ArrowRight');
    expect(document.activeElement).toBe(card(flow, ordered[2]!.item.sampleId));
    await pressGlobal('K');
    expect(document.activeElement).toBe(card(flow, ordered[1]!.item.sampleId));
    await pressGlobal('ArrowLeft');
    expect(document.activeElement).toBe(card(flow, ordered[0]!.item.sampleId));

    // Clamps cleanly at the last card
    for (let i = 0; i < ordered.length + 3; i += 1) {
      await pressGlobal('J');
    }
    const last = ordered[ordered.length - 1]!;
    expect(document.activeElement).toBe(card(flow, last.item.sampleId));
    expect(card(flow, last.item.sampleId).getAttribute('data-active')).toBe('true');
  });

  it('approves with P, flags for review with F, excludes with X, and queues flagged samples into triage', async () => {
    const { state, onRecordReview } = setup(flow);
    await step(2);
    const [s1, s2, s3, s4] = blindedSamples(flow);

    // P approves Sample #01 without needing prior card focus and advances to Sample #02
    await pressGlobal('p');
    expect(findItem(state.run, s1!.item.sampleId).decision).toBe('approved');
    expect(document.activeElement).toBe(card(flow, s2!.item.sampleId));

    // F flags Sample #02 as needs_revision and advances to Sample #03
    await pressGlobal('F');
    expect(findItem(state.run, s2!.item.sampleId)).toMatchObject({
      decision: 'needs_revision',
      decisionReason: 'Flagged for review',
    });
    expect(document.activeElement).toBe(card(flow, s3!.item.sampleId));

    // X opens mandatory exclusion ReasonDialog for Sample #03; submitting excludes and advances to Sample #04
    await pressGlobal('x');
    expect(screen.getByTestId('reason-dialog')).toBeTruthy();
    fireEvent.change(screen.getByTestId('reason-input'), { target: { value: 'Air bubble across optical window' } });
    await click(screen.getByTestId('reason-submit'));
    expect(findItem(state.run, s3!.item.sampleId)).toMatchObject({
      decision: 'rejected',
      decisionReason: 'Air bubble across optical window',
    });
    expect(document.activeElement).toBe(card(flow, s4!.item.sampleId));
    expect(onRecordReview).toHaveBeenCalledTimes(3);

    // Switching to Step 3 (Flagged Triage) includes the newly F-flagged sample
    await step(3);
    expect(card(state.run, s2!.item.sampleId).dataset.decision).toBe('needs_revision');
  });

  it('suppresses all shortcuts when typing in <input>, <textarea>, <select>, contenteditable, or when any modal is open', async () => {
    const { state, onRecordReview } = setup(flow);

    // 1. Step 1 <select>: shortcuts must not mutate samples
    const selectEl = screen.getByTestId('reference-select');
    selectEl.focus();
    for (const key of ['j', 'k', 'p', 'f', 'x', 'u']) {
      fireEvent.keyDown(selectEl, { key });
    }
    expect(onRecordReview).not.toHaveBeenCalled();

    // 2. Step 2 with focus inside <input> (design-unit and design-table inputs)
    await step(2);
    const unitInput = screen.getByTestId('design-unit');
    unitInput.focus();
    for (const key of ['j', 'k', 'ArrowRight', 'ArrowLeft', 'p', 'f', 'x', 'u']) {
      fireEvent.keyDown(unitInput, { key });
    }
    fireEvent.keyDown(unitInput, { key: 'z', metaKey: true });
    fireEvent.keyDown(unitInput, { key: 'z', ctrlKey: true });
    expect(onRecordReview).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();

    // 3. Contenteditable region inside the document
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    editable.tabIndex = 0;
    document.body.appendChild(editable);
    editable.focus();
    for (const key of ['p', 'f', 'x', 'j', 'k', 'u']) {
      fireEvent.keyDown(editable, { key });
    }
    editable.remove();
    expect(onRecordReview).not.toHaveBeenCalled();

    // 4. External modal open ([role="dialog"][aria-modal="true"], e.g. CommandPalette / ConnectAiWizard)
    const externalModal = document.createElement('div');
    externalModal.setAttribute('role', 'dialog');
    externalModal.setAttribute('aria-modal', 'true');
    const modalBtn = document.createElement('button');
    externalModal.appendChild(modalBtn);
    document.body.appendChild(externalModal);
    modalBtn.focus();
    for (const key of ['p', 'f', 'x', 'j', 'k', 'u']) {
      fireEvent.keyDown(modalBtn, { key });
    }
    fireEvent.keyDown(window, { key: 'p' });
    externalModal.remove();
    expect(onRecordReview).not.toHaveBeenCalled();

    // 5. Internal ReasonDialog open (<textarea> and non-input modal buttons): P/F/J/K/U/Cmd+Z suppressed
    await pressGlobal('p'); // 1st real decision on Sample #01
    expect(onRecordReview).toHaveBeenCalledTimes(1);
    await pressGlobal('x'); // Opens ReasonDialog for Sample #02
    const reasonBox = screen.getByTestId('reason-input');
    reasonBox.focus();
    for (const key of ['p', 'f', 'j', 'k', 'u']) {
      fireEvent.keyDown(reasonBox, { key });
    }
    fireEvent.keyDown(reasonBox, { key: 'z', metaKey: true });
    // Focus Close button inside ReasonDialog and press P / Cmd+Z: still suppressed because modal is open
    const closeBtn = within(screen.getByTestId('reason-dialog')).getByRole('button', { name: 'Close' });
    closeBtn.focus();
    fireEvent.keyDown(closeBtn, { key: 'p' });
    fireEvent.keyDown(closeBtn, { key: 'z', metaKey: true });
    expect(onRecordReview).toHaveBeenCalledTimes(1);
    expect(state.run.reviews).toHaveLength(1);
  });

  it('undoes review decisions in LIFO order via U, Cmd+Z, Ctrl+Z, and Undo button while keeping Vault reviews strictly append-only', async () => {
    const { state, onRecordReview } = setup(flow);
    await step(2);
    const [s1, s2, s3] = blindedSamples(flow);
    expect(disabled('undo-review')).toBe(true);

    // 1. Approve s1, then overwrite s1 with Flag ('needs_revision'), flag s2, exclude s3
    await pressGlobal('p');
    expect(findItem(state.run, s1!.item.sampleId).decision).toBe('approved');
    await press(card(flow, s1!.item.sampleId), 'f');
    expect(findItem(state.run, s1!.item.sampleId).decision).toBe('needs_revision');
    await press(card(flow, s2!.item.sampleId), 'f');
    expect(findItem(state.run, s2!.item.sampleId).decision).toBe('needs_revision');
    await press(card(flow, s3!.item.sampleId), 'x');
    fireEvent.change(screen.getByTestId('reason-input'), { target: { value: 'Fluidics clog' } });
    await click(screen.getByTestId('reason-submit'));
    expect(findItem(state.run, s3!.item.sampleId).decision).toBe('rejected');
    expect(screen.getByTestId('undo-review').textContent).toContain('Undo (4)');
    expect(onRecordReview).toHaveBeenCalledTimes(4);
    const originalReviewIds = state.run.reviews.map((r) => r.reviewId);

    // Cmd+Shift+Z (Redo) must NOT trigger undo
    await pressGlobal('z', { metaKey: true, shiftKey: true });
    expect(findItem(state.run, s3!.item.sampleId).decision).toBe('rejected');

    // Undo #4 with U -> s3 reverts to pending, regains focus, and persists a compensating Vault review
    await pressGlobal('u');
    expect(findItem(state.run, s3!.item.sampleId)).toMatchObject({ decision: 'pending', decisionReason: null });
    expect(document.activeElement).toBe(card(flow, s3!.item.sampleId));

    // Undo #3 with Cmd+Z -> s2 reverts to pending
    await pressGlobal('z', { metaKey: true });
    expect(findItem(state.run, s2!.item.sampleId).decision).toBe('pending');
    expect(document.activeElement).toBe(card(flow, s2!.item.sampleId));

    // Undo #2 with Ctrl+Z -> s1 reverts to intermediate 'approved' decision (not straight to pending!)
    await pressGlobal('z', { ctrlKey: true });
    expect(findItem(state.run, s1!.item.sampleId).decision).toBe('approved');
    expect(document.activeElement).toBe(card(flow, s1!.item.sampleId));

    // Undo #1 via legend Undo button -> s1 reverts to pending; Vault + run.reviews retain all 4 originals + 4 retractions
    await click(screen.getByTestId('undo-review'));
    expect(findItem(state.run, s1!.item.sampleId).decision).toBe('pending');
    expect(disabled('undo-review')).toBe(true);
    expect(onRecordReview).toHaveBeenCalledTimes(8);
    expect(state.run.reviews).toHaveLength(8);
    expect(state.run.reviews.slice(0, 4).map((r) => r.reviewId)).toEqual(originalReviewIds);
    expect(state.run.reviews.slice(4).map((r) => r.supersedesReviewId)).toEqual([...originalReviewIds].reverse());
    expect(verifyContactSheetAudit(buildContactSheetAuditJson(state.run))).toBe(true);
  });

  it('Loop 11 P0-1 & P1-1: fails closed when undo Vault write rejects, blocks Shift+key and off-grid button shortcuts, and guards strict_offline clipboard copy', async () => {
    let failNextWrite = false;
    const { state, onRecordReview, unmount } = setup(flow, {
      onRecordReview: async () => {
        if (failNextWrite) throw new Error('Disk full');
      },
    });
    await step(2);
    const [s1] = blindedSamples(flow);

    // Shift+P, Shift+F, Shift+X, Shift+J, Shift+K, Shift+U must NOT fire QC actions
    for (const key of ['P', 'A', 'F', 'X', 'J', 'K', 'U']) {
      await pressGlobal(key, { shiftKey: true });
    }
    expect(onRecordReview).not.toHaveBeenCalled();

    // Focusing an outside header button or DesignPanel switch must NOT trigger P/F/X on an off-screen card
    const exportBtn = screen.getByTestId('export-qc-audit');
    exportBtn.focus();
    for (const key of ['p', 'a', 'f', 'x']) {
      fireEvent.keyDown(exportBtn, { key });
    }
    expect(onRecordReview).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();

    // Record a real decision, then force Vault write failure on undo -> state & stack stay intact
    (document.activeElement as HTMLElement | null)?.blur?.();
    await pressGlobal('p');
    expect(findItem(state.run, s1!.item.sampleId).decision).toBe('approved');
    failNextWrite = true;
    await pressGlobal('u');
    expect(findItem(state.run, s1!.item.sampleId).decision).toBe('approved');
    expect(screen.getByTestId('qc-error').textContent).toContain('could not be saved');
    expect(screen.getByTestId('undo-review').textContent).toContain('Undo (1)');

    // Strict offline clinical run MUST block direct clipboard copy on Copy Audit JSON
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    unmount();
    const clinicalRun: HubRun = {
      ...flow,
      privacyTier: 'strict_offline',
      clinicalStrictOffline: true,
    };
    setup(clinicalRun);
    await click(screen.getByTestId('copy-qc-audit'));
    expect(writeText).not.toHaveBeenCalled();
    expect(screen.getByTestId('qc-error').textContent).toMatch(/Strict Offline Mode/i);
  });

  it('Loop 11 P0-1 & P2-1: invalidates overlapping undo snapshots after engine recompute updates metrics and syncs DesignPanel on in-place run changes', async () => {
    const onRecompute = vi.fn(async (_run: HubRun, sampleIds: string[]) =>
      Object.fromEntries(
        sampleIds.map((id) => [
          id,
          { metrics: [{ key: 'cd69_pct', label: 'CD69+', value: 99.1, unit: '%' }] },
        ]),
      ),
    );
    const { state, rerender } = setup(flow, { onRecompute });
    await step(3);
    await click(screen.getByTestId(`fix-${number(flow, 'S04')}`));
    fireEvent.change(screen.getByTestId('param-cd69PositiveThreshold'), { target: { value: '1450' } });
    await click(screen.getByTestId('reapply-only-this'));
    expect(onRecompute).toHaveBeenCalledTimes(1);
    expect(findItem(state.run, 'S04').metrics[0]?.value).toBe(99.1);
    // Overlapping undo entry was cleared so stale metrics cannot be restored over freshly recomputed results
    expect(disabled('undo-review')).toBe(true);

    // P2-1: updating run.design in-place (same runId) syncs DesignPanel inputs cleanly
    const updatedRun: HubRun = {
      ...state.run,
      design: {
        ...state.run.design!,
        experimentalUnit: 'mouse',
      },
    };
    rerender(
      <ContactSheetQc
        run={updatedRun}
        onRunChange={(next) => {
          state.run = next;
        }}
        onRecordReview={async () => {}}
      />,
    );
    expect((screen.getByTestId('design-unit') as HTMLInputElement).value).toBe('mouse');
  });

  it('invalidates drawn spot checks when undoing a flagged triage sample and disables undo once QC closes', async () => {
    const { state } = setup(flow);
    await step(1);
    await click(screen.getByTestId('reference-ok'));
    await step(3);
    for (const id of ['S04', 'S06', 'S09']) await press(card(flow, id), 'p');
    await step(4);
    expect(state.run.spotCheckIds).toHaveLength(5);

    // Undo last flagged triage approval -> spot checks must invalidate so triage cannot be bypassed
    await pressGlobal('u');
    expect(findItem(state.run, 'S09').decision).toBe('pending');
    expect(state.run.spotCheckIds).toBeNull();
    expect(disabled('complete-qc')).toBe(true);

    // Re-approve S09, confirm all 5 spot checks, and close QC -> undo must become unavailable
    await step(3);
    await press(card(flow, 'S09'), 'p');
    await step(4);
    for (let left = screen.queryAllByTestId('spot-ok'); left.length > 0; left = screen.queryAllByTestId('spot-ok')) {
      await click(left[0]!);
    }
    await click(screen.getByTestId('complete-qc'));
    expect(state.run.qcComplete).toBe(true);
    await pressGlobal('u');
    await pressGlobal('z', { metaKey: true });
    expect(findItem(state.run, 'S09').decision).toBe('approved');
  });
});

describe('deterministic Export QC Audit JSON, redaction, and sanitization', () => {
  it('exports and copies deterministic canonical osi.contact-sheet-audit/1 JSON with verified SHA-256 and zero blinded leaks', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const exported: Array<{ json: string; audit: ContactSheetAuditV1; fileName: string }> = [];
    const { state } = setup(flow, {
      onExportAudit: (json, audit, fileName) => {
        exported.push({ json, audit, fileName });
      },
    });

    await step(2);
    const [first, second] = blindedSamples(flow);
    await press(card(flow, first!.item.sampleId), 'p');
    await press(card(flow, second!.item.sampleId), 'f');

    await click(screen.getByTestId('export-qc-audit'));
    await click(screen.getByTestId('copy-qc-audit'));

    expect(exported).toHaveLength(1);
    const { json, audit, fileName } = exported[0]!;
    expect(fileName).toBe('run_example_tcell.qc-audit.json');
    expect(writeText).toHaveBeenCalledWith(json);

    // Deterministic across repeat calls
    expect(buildContactSheetAuditJson(state.run)).toBe(json);
    expect(verifyContactSheetAudit(json)).toBe(true);
    expect(audit.schema).toBe('osi.contact-sheet-audit/1');
    expect(audit.studyState).toBe('EXPLORATORY');
    expect(audit.blinded).toBe(true);
    expect(audit.redactedFilePaths).toBe(true);
    expect(audit.summary).toMatchObject({
      totalSamples: 12,
      approvedCount: 1,
      flaggedCount: 1,
      excludedCount: 0,
      pendingCount: 10,
      decidedCount: 1,
    });

    // ZERO raw fileName, path, condition, donor unitId, file-order sampleId, or artifactId in blinded export!
    expect(json).not.toMatch(/unstimulated|anti-?cd3|donor\d|\.fcs|Raw\/tcell|art_tcell|\bS\d\d\b/i);
    for (const s of audit.samples) {
      expect(s.fileName).toBeNull();
      expect(s.path).toBeNull();
      expect(s.condition).toBeNull();
      expect(s.unitId).toBeNull();
      expect(s.sampleId).toBeNull();
      expect(s.artifactId).toBeNull();
      expect(s.artifactSha256).toBeNull();
    }
    expect(audit.samples[0]).toMatchObject({
      label: 'Sample #01',
      decision: 'approved',
      blindedAtReview: true,
      reviewedAtIso: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });

    // Tampering with any field invalidates SHA-256 digest
    const tampered = json.replace('"approvedCount":1', '"approvedCount":2');
    expect(verifyContactSheetAudit(tampered)).toBe(false);
  });

  it('downloads via Blob object URL when no host onExportAudit hook is passed, and undoes multi-sample template re-apply', async () => {
    const blobs: Blob[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      if (blob instanceof Blob) blobs.push(blob);
      return 'blob:osi-hub-test/audit';
    });
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      const { state } = setup(flow);
      // Apply multi-sample template change on S04 + S09, then undo it with Cmd+Z
      await step(3);
      await click(screen.getByTestId(`fix-${number(flow, 'S04')}`));
      fireEvent.change(screen.getByTestId('param-cd69PositiveThreshold'), { target: { value: '1425' } });
      await click(screen.getByTestId('reapply-flagged-same-reason'));
      expect(findItem(state.run, 'S04').params.cd69PositiveThreshold).toBe(1425);
      expect(findItem(state.run, 'S09').params.cd69PositiveThreshold).toBe(1425);

      await act(async () => {
        fireEvent.keyDown(window, { key: 'z', metaKey: true });
      });
      expect(findItem(state.run, 'S04').params.cd69PositiveThreshold).toBe(1200);
      expect(findItem(state.run, 'S09').params.cd69PositiveThreshold).toBe(1200);

      // Trigger browser Blob download path
      await click(screen.getByTestId('export-qc-audit'));
      expect(clickSpy).toHaveBeenCalledOnce();
      expect(blobs).toHaveLength(1);
      const downloadedText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(blobs[0]!);
      });
      expect(downloadedText).toBe(buildContactSheetAuditJson(state.run));
      expect(verifyContactSheetAudit(downloadedText)).toBe(true);
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('keeps fileName and path strictly redacted after unblinding under summary_only and strict_offline, allowing them only under unblinded open_local_default', async () => {
    // 1. Unblinded summary_only run (viability): conditions shown, fileName/path STILL strictly null!
    const summaryAudit = buildContactSheetAudit(viability);
    const summaryJson = buildContactSheetAuditJson(viability);
    expect(summaryAudit).toMatchObject({
      studyState: 'UNBLINDED',
      blinded: false,
      privacyTier: 'summary_only',
      redactedFilePaths: true,
    });
    expect(summaryAudit.samples.every((s) => s.fileName === null && s.path === null)).toBe(true);
    expect(summaryAudit.samples.some((s) => s.condition === 'Vehicle')).toBe(true);
    expect(summaryJson).not.toMatch(/count_\d+\.tif|Raw\/viability/i);

    // 2. Unblinded strict_offline / clinical (.svs) run — even if someone misconfigured privacyTier as open_local_default!
    const clinicalUnblinded: HubRun = {
      ...viability,
      privacyTier: 'open_local_default',
      clinicalStrictOffline: false,
      items: viability.items.map((it, idx) => ({
        ...it,
        fileName: `patient_${idx + 1}.svs`,
        path: `/PHI/slides/patient_${idx + 1}.svs`,
      })),
    };
    const clinicalAudit = buildContactSheetAudit(clinicalUnblinded);
    const clinicalJson = buildContactSheetAuditJson(clinicalUnblinded);
    expect(clinicalAudit.privacyTier).toBe('strict_offline');
    expect(clinicalAudit.clinicalStrictOffline).toBe(true);
    expect(clinicalAudit.redactedFilePaths).toBe(true);
    expect(clinicalAudit.samples.every((s) => s.fileName === null && s.path === null && s.unitId === null)).toBe(true);
    expect(clinicalJson).not.toMatch(/patient_|\.svs|\/PHI\//i);

    // 3. Blinded LOCKED run with open_local_default — STILL redacts fileName, path, and conditions while blinded!
    const lockedBlinded: HubRun = {
      ...viability,
      studyState: 'LOCKED',
      blinded: true,
      privacyTier: 'open_local_default',
    };
    const lockedJson = buildContactSheetAuditJson(lockedBlinded);
    expect(lockedJson).not.toMatch(/count_\d+\.tif|Raw\/viability|Vehicle|Drug 1/i);

    // 4. Unblinded non-clinical open_local_default run — exposes sanitized fileName and path
    const openUnblinded: HubRun = {
      ...viability,
      privacyTier: 'open_local_default',
      clinicalStrictOffline: false,
    };
    const openAudit = buildContactSheetAudit(openUnblinded);
    expect(openAudit.redactedFilePaths).toBe(false);
    expect(openAudit.samples.every((s) => typeof s.fileName === 'string' && s.fileName.endsWith('.tif'))).toBe(true);
    expect(verifyContactSheetAudit(openAudit)).toBe(true);
  });

  it('neutralizes spreadsheet formula injection, strips control/BiDi spoofing chars, and rejects invisible exclusion reasons', async () => {
    const { state, onRecordReview } = setup(flow);
    await step(3);
    await press(card(flow, 'S06'), 'x');

    // Invisible control + zero-width + BiDi override string must keep Exclude disabled
    fireEvent.change(screen.getByTestId('reason-input'), {
      target: { value: '  \u0000\u200B\u202E\u2066\uFEFF\t\r\n  ' },
    });
    expect(disabled('reason-submit')).toBe(true);
    fireEvent.submit(screen.getByTestId('reason-input').closest('form')!);
    expect(onRecordReview).not.toHaveBeenCalled();

    // Formula injection with leading zero-width/BiDi/control bytes and newline breakout attempt
    fireEvent.change(screen.getByTestId('reason-input'), {
      target: { value: '\u0000\u202E  \t=CMD|\' /C calc\'!A0\r\n+SUM(A1:A2)' },
    });
    expect(disabled('reason-submit')).toBe(false);
    await click(screen.getByTestId('reason-submit'));

    const savedReason = findItem(state.run, 'S06').decisionReason!;
    expect(savedReason).toBe("'=CMD|' /C calc'!A0 +SUM(A1:A2)");
    expect(savedReason).not.toMatch(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\r\n\t]/);

    // Adversarial unblinded open_local_default run with formula & BiDi payloads across title, condition, fileName, path
    const adversarialRun: HubRun = {
      ...viability,
      privacyTier: 'open_local_default',
      title: '\u202E@SUM(1,2)\u0000EvilStudy',
      design: {
        ...viability.design!,
        samples: viability.design!.samples.map((s) => ({
          ...s,
          condition: '  -2+3+IMPORTXML("http://evil.invalid")',
          unitId: 'culture1',
        })),
      },
      items: viability.items.map((it, idx) => ({
        ...it,
        fileName: `\t+cmd_${idx}\u202Egpj.tif`,
        path: `|shell/count_${idx}.tif`,
        decisionReason: idx === 0 ? '  =HYPERLINK("http://evil.invalid")' : null,
      })),
    };
    const audit = buildContactSheetAudit(adversarialRun);
    const json = buildContactSheetAuditJson(adversarialRun);
    expect(verifyContactSheetAudit(json)).toBe(true);
    expect(audit.title).toBe("'@SUM(1,2)EvilStudy");
    for (const s of audit.samples) {
      expect(s.condition?.startsWith("'-2+3")).toBe(true);
      expect(s.fileName?.startsWith("'+cmd_")).toBe(true);
      expect(s.path?.startsWith("'|shell/")).toBe(true);
      expect(s.fileName).not.toMatch(/\u202E|\t/);
      if (s.decisionReason) {
        expect(s.decisionReason.startsWith("'=HYPERLINK")).toBe(true);
      }
    }
  });
});
