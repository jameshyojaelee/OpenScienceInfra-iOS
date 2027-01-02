import { describe, expect, it } from 'vitest';
import {
  CONTROL_GRAY,
  FOLDER_PREF_PREFIX,
  OKABE_ITO,
  SAMPLE_RECENT_RUNS,
  acceptBlocker,
  answerPictureQuestion,
  applyReview,
  applyTemplateReapply,
  blindedSamples,
  buildContactSheetAudit,
  buildContactSheetAuditFileName,
  buildContactSheetAuditJson,
  buildReviewRecordV1,
  canonicalJson,
  chainLedgerEvents,
  completeQc,
  confirmDesign,
  confirmSpotCheck,
  countUnits,
  createRunFromDrop,
  createRunsFromDrop,
  drawSpotChecks,
  findItem,
  folderKeyOf,
  inspectDroppedFiles,
  isBlinded,
  loadFolderPrefs,
  makeFlag,
  markRecomputed,
  metricText,
  previewTemplateReapply,
  qcBlockers,
  qcProgress,
  resolveCalibration,
  sanitizeAuditText,
  saveFolderPref,
  selectSpotCheckSamples,
  sha256Hex,
  unblindBlockers,
  unblindRun,
  uuidV7,
  verifyContactSheetAudit,
  verifyLedgerChain,
  visibleCondition,
  type HubRun,
} from './runs';

const flow = SAMPLE_RECENT_RUNS[0]!;
const histology = SAMPLE_RECENT_RUNS[1]!;
const viability = SAMPLE_RECENT_RUNS[2]!;

const ascii = (text: string) => new TextEncoder().encode(text);

function memoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    store,
  };
}

function review(run: HubRun, sampleId: string, decision: 'approved' | 'rejected' | 'needs_revision', reason = '') {
  const { record } = buildReviewRecordV1({ artifactId: findItem(run, sampleId).artifactId, decision, reason, blindedAtReview: true });
  return applyReview(run, sampleId, record);
}

/** Everything done except closing QC. */
function readyToClose(run: HubRun): HubRun {
  let next: HubRun = { ...run, referenceChecked: true };
  for (const item of run.items.filter((i) => i.flags.length > 0)) next = review(next, item.sampleId, 'approved');
  next = drawSpotChecks(next);
  return next.spotCheckIds!.reduce(confirmSpotCheck, next);
}

describe('helpers', () => {
  it('sha256Hex matches Web Crypto across block boundaries', async () => {
    for (const n of [0, 1, 3, 55, 56, 63, 64, 65, 119, 120, 1000, 100_003]) {
      const text = 'aµ'.repeat(n).slice(0, n);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      expect(sha256Hex(text)).toBe(Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join(''));
    }
  });

  it('canonicalJson sorts keys at every level and drops undefined', () => {
    expect(canonicalJson({ b: [{ d: 1, c: undefined, a: 'x' }], a: null })).toBe('{"a":null,"b":[{"a":"x","d":1}]}');
  });

  it('uuidV7 carries the timestamp, version and variant', () => {
    const now = Date.UTC(2026, 11, 23, 10);
    const id = uuidV7(now);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(Number.parseInt(id.replace(/-/g, '').slice(0, 12), 16)).toBe(now);
    expect(uuidV7(now)).not.toBe(id);
  });

  it('exposes the okabe-ito palette and control gray', () => {
    expect(OKABE_ITO).toEqual(['#E69F00', '#56B4E9', '#009E73', '#F0E442', '#0072B2', '#D55E00', '#CC79A7', '#000000']);
    expect(CONTROL_GRAY).toBe('#9E9E9E');
  });
});

describe('inspectDroppedFiles', () => {
  it.each(['blank 1.svs', 'blank #1.svs', 'blank ?1.svs'])('recognizes the slide suffix in %s', (name) => {
    const result = inspectDroppedFiles([{ name }]);
    expect(result.files[0]?.kind).toBe('clinical_slide');
    expect(result.clinicalStrictOffline).toBe(true);
    expect(result.privacyTier).toBe('strict_offline');
  });

  it('sorts a mixed drop by type and studio', () => {
    const names = ['a.fcs', 'b.gb', 'c.dna', 'd.csv', 'e.pzfx', 'f.mol', 'g.sdf', 'h.jdx', 'i.czi', 'j.OME.TIF', 'k.xyz'];
    const result = inspectDroppedFiles(names.map((name) => ({ name })));
    expect(result.files.map((f) => f.studioSlug)).toEqual([
      'flowcyto', 'pstash', 'pstash', 'sigcurve', 'sigcurve', 'bondsmith', 'bondsmith', 'bondsmith', 'pixelogy', 'pixelogy', null,
    ]);
    expect(result.question).toBeNull();
    expect(result.privacyTier).toBe('summary_only');
    expect(result.groups.find((g) => g.kind === 'unknown')?.count).toBe(1);
  });

  it.each(['svs', 'scn', 'ndpi', 'mrxs', 'dcm', 'qptiff'])('.%s forces strict offline', (ext) => {
    const result = inspectDroppedFiles([{ name: 'ok.fcs' }, { name: `Case1.${ext.toUpperCase()}` }]);
    expect(result.clinicalStrictOffline).toBe(true);
    expect(result.privacyTier).toBe('strict_offline');
    expect(result.files.map((f) => f.clinicalStrictOffline)).toEqual([false, true]);
  });

  it('reads the bytes, not only the name', () => {
    const dicom = new Uint8Array(132);
    dicom.set(ascii('DICM'), 128);
    const [renamedDicom, renamedFcs, slide, dng] = inspectDroppedFiles([
      { name: 'scan.tif', header: dicom },
      { name: 'export.dat', header: ascii('FCS3.1    ') },
      { name: 'slide.svs', header: new Uint8Array([0x49, 0x49, 42, 0]) },
      { name: 'noext', header: new Uint8Array([0x4d, 0x4d, 0, 42]) },
    ]).files;
    expect(renamedDicom).toMatchObject({ kind: 'clinical_slide', clinicalStrictOffline: true, needsPictureChoice: false });
    expect(renamedFcs).toMatchObject({ kind: 'cytometry', studioSlug: 'flowcyto' });
    expect(slide).toMatchObject({ kind: 'clinical_slide', clinicalStrictOffline: true });
    expect(dng).toMatchObject({ kind: 'image', needsPictureChoice: true });
  });

  it('asks one question per folder, then routes by the answer', () => {
    const first = inspectDroppedFiles([
      { name: '1.tif', path: '/data/gels/1.tif' },
      { name: '2.heic', path: '/data/gels/2.heic' },
      { name: '3.png', path: '/data/counts/3.png' },
    ]);
    expect(first.question).toMatchObject({ folderKey: '/data/gels', prompt: 'What kind of images are in gels?', fileCount: 2 });
    const second = answerPictureQuestion(first, 'pixelogy');
    expect(second.question?.folderKey).toBe('/data/counts');
    const done = answerPictureQuestion(second, 'cytocount');
    expect(done.question).toBeNull();
    expect(done.files.map((f) => f.studioSlug)).toEqual(['pixelogy', 'pixelogy', 'cytocount']);
  });

  it('remembers the answer for the same folder only', () => {
    const storage = memoryStorage();
    saveFolderPref('/data/counts', 'cytocount', storage);
    expect(storage.store.get(`${FOLDER_PREF_PREFIX}/data/counts`)).toBe('cytocount');
    const files = [
      { name: 'new.tif', path: 'C:\\x\\..\\new.tif' },
      { name: 'a.tif', path: '/data/counts/a.tif' },
      { name: 'b.tif', path: '/data/counts/sub/b.tif' },
    ];
    const result = inspectDroppedFiles(files, loadFolderPrefs(files, storage));
    expect(result.files.map((f) => f.needsPictureChoice)).toEqual([true, false, true]);
    expect(result.files[1]!.studioSlug).toBe('cytocount');
  });

  it('survives blocked storage, a junk saved value, and prototype keys', () => {
    const broken = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); },
    };
    const files = [{ name: 'a.tif', path: 'constructor/a.tif' }];
    expect(loadFolderPrefs(files, broken)).toEqual({});
    expect(() => saveFolderPref('x', 'pixelogy', broken)).not.toThrow();
    expect(loadFolderPrefs(files, { getItem: () => 'junk', setItem: () => {} })).toEqual({});
    expect(inspectDroppedFiles(files).question).not.toBeNull();
    expect(folderKeyOf('a.tif')).toBeNull();
  });
});

describe('createRunFromDrop', () => {
  it('starts blinded, exploratory, undecided, and without a made-up scale', () => {
    const run = createRunFromDrop(answerPictureQuestion(inspectDroppedFiles([{ name: 'a.tif' }]), 'pixelogy'));
    expect(run).toMatchObject({ blinded: true, studyState: 'EXPLORATORY', privacyTier: 'summary_only', source: 'drop', palette: 'okabe-ito' });
    expect(run.items[0]!.calibration).toEqual({ status: 'refused', umPerPx: null });
    expect(run.items[0]!.decision).toBe('pending');
    expect(run.ledgerEvents).toEqual([]);
    expect(run.design?.source).toBe('inferred_from_filename');
  });

  it('makes one run per studio, and only clinical ones go strict offline', () => {
    const drop = inspectDroppedFiles([{ name: 'a.fcs' }, { name: 'b.fcs' }, { name: 'c.svs' }, { name: 'd.xyz' }]);
    const runs = createRunsFromDrop(drop);
    expect(runs.map((r) => [r.studioSlug, r.items.length, r.privacyTier])).toEqual([
      ['flowcyto', 2, 'summary_only'],
      ['pixelogy', 1, 'strict_offline'],
    ]);
    expect(new Set(runs.map((r) => r.runId)).size).toBe(2);
  });

  it('refuses an open question or a drop with nothing usable', () => {
    expect(() => createRunFromDrop(inspectDroppedFiles([{ name: 'a.png' }]))).toThrow(/picture question/);
    expect(() => createRunFromDrop(inspectDroppedFiles([{ name: 'a.xyz' }]))).toThrow(/None of these files/);
  });

  it('guesses units only from explicit names and never guesses conditions', () => {
    const run = createRunFromDrop(inspectDroppedFiles([{ name: 'Donor_03_stim.fcs' }, { name: 'plate2.fcs' }]));
    expect(run.design!.samples.map((s) => [s.unitId, s.condition])).toEqual([['donor3', ''], ['', '']]);
    expect(() => confirmDesign(run)).toThrow(/unit ID/);
  });
});

describe('calibration', () => {
  it.each([[undefined], [null], [0], [-1], [Number.NaN], [Number.POSITIVE_INFINITY], ['0.5']])('refuses %s', (value) => {
    expect(resolveCalibration('measured', value)).toEqual({ status: 'refused', umPerPx: null });
  });

  it('keeps a real scale, and refuses a scale of unknown origin', () => {
    expect(resolveCalibration('bound', 0.5)).toEqual({ status: 'bound', umPerPx: 0.5 });
    expect(resolveCalibration('guessed', 0.5)).toEqual({ status: 'refused', umPerPx: null });
  });

  it('withholds physical numbers when the scale is refused', () => {
    const area = { key: 'a', label: 'Area', value: 12, unit: 'µm²', requiresCalibration: true };
    expect(metricText({ calibration: { status: 'refused', umPerPx: null } }, area)).toBe('Withheld (no scale)');
    expect(metricText({ calibration: { status: 'measured', umPerPx: 0.5 } }, area)).toBe('12 µm²');
  });
});

describe('example runs', () => {
  it('cover the flags, override and calibration cases', () => {
    const codes = flow.items.flatMap((i) => i.flags);
    expect(flow.items).toHaveLength(12);
    expect(codes.filter((f) => f.category === 'technical')).toHaveLength(2);
    expect(codes.filter((f) => f.category === 'biological_outlier')).toHaveLength(1);
    expect(flow.items.filter((i) => i.manualOverride)).toHaveLength(1);
    expect(histology.items.map((i) => i.calibration!.status)).toContain('refused');
    expect(histology.items.every((i) => (i.calibration!.status === 'refused') === (i.calibration!.umPerPx === null))).toBe(true);
    expect(histology.privacyTier).toBe('strict_offline');
    expect(SAMPLE_RECENT_RUNS.map((r) => r.studyState)).toEqual(['EXPLORATORY', 'EXPLORATORY', 'UNBLINDED']);
    expect(SAMPLE_RECENT_RUNS.every((r) => r.source === 'sample')).toBe(true);
  });
});

describe('blinding', () => {
  it('labels samples in a fixed shuffled order', () => {
    const labels = blindedSamples(flow);
    expect(labels[0]!.label).toBe('Sample #01');
    expect(labels.map((s) => s.item.sampleId)).not.toEqual(flow.items.map((i) => i.sampleId));
    expect(new Set(labels.map((s) => s.item.sampleId)).size).toBe(12);
    expect(blindedSamples(flow)).toEqual(labels);
  });

  it('needs both finished QC and a confirmed design', () => {
    expect(unblindBlockers(flow)).toHaveLength(2);
    expect(() => unblindRun(flow)).toThrow();

    const closedOnly = completeQc(readyToClose(flow));
    expect(closedOnly.studyState).toBe('EXPLORATORY');
    expect(() => unblindRun(closedOnly)).toThrow(/design/);

    const confirmedOnly = confirmDesign(flow);
    expect(() => unblindRun(confirmedOnly)).toThrow(/QC/);

    const both = confirmDesign(closedOnly);
    expect(both.studyState).toBe('LOCKED');
    expect(visibleCondition(both, 'S01')).toBeNull();
    const open = unblindRun(both);
    expect(open.studyState).toBe('UNBLINDED');
    expect(visibleCondition(open, 'S01')).toBe('Unstimulated');
  });

  it('stays blinded when only the flag was flipped', () => {
    expect(isBlinded({ ...flow, blinded: false })).toBe(true);
    expect(visibleCondition({ ...flow, blinded: false }, 'S01')).toBeNull();
  });
});

describe('design', () => {
  it('rejects a nested or crossed claim that the table contradicts', () => {
    expect(() => confirmDesign(flow, { unitVsCondition: 'nested' })).toThrow(/more than one condition/);
    expect(() => confirmDesign(histology, { unitVsCondition: 'crossed' })).toThrow(/No unit appears/);
  });

  it('counts biological units, not files, and drops excluded samples', () => {
    expect(countUnits(flow)).toBeNull();
    const confirmed = confirmDesign(flow);
    expect(countUnits(confirmed)).toEqual({
      total: 6,
      byCondition: [{ condition: 'Unstimulated', n: 6 }, { condition: 'Anti-CD3/CD28', n: 6 }],
    });
    const excluded = review(confirmed, 'S04', 'rejected', 'Clogged line');
    expect(countUnits(excluded)!.byCondition[1]!.n).toBe(5);
    expect(countUnits(excluded)!.total).toBe(6);
    // A group that lost every sample is reported as zero, not dropped.
    const vehicleGone: HubRun = { ...viability, items: viability.items.map((i, n) => (n % 2 === 0 ? { ...i, decision: 'rejected' } : i)) };
    expect(countUnits(vehicleGone)!.byCondition).toEqual([{ condition: 'Vehicle', n: 0 }, { condition: 'Drug 1 µM', n: 3 }]);
  });

  it('cannot change once the run is locked', () => {
    expect(() => confirmDesign(viability)).toThrow(/locked/);
  });
});

describe('reviews', () => {
  it('builds review.v1 at Reviews/<artifact_id>/<uuidv7>.json', () => {
    const now = new Date('2026-12-23T10:00:00.000Z');
    const { path, record } = buildReviewRecordV1({ artifactId: 'art_1', decision: 'rejected', reason: '  Air bubble ', blindedAtReview: true, now });
    expect(path).toBe(`Reviews/art_1/${record.reviewId}.json`);
    expect(record).toEqual({
      schemaVersion: 'review.v1',
      reviewId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7/),
      artifactId: 'art_1',
      decision: 'rejected',
      reason: 'Air bubble',
      reviewerApp: 'osi-hub',
      recordedAtIso: '2026-12-23T10:00:00.000Z',
      blindedAtReview: true,
    });
  });

  it('needs a reason to exclude and a safe artifact ID', () => {
    expect(() => buildReviewRecordV1({ artifactId: 'a', decision: 'rejected', reason: ' \n', blindedAtReview: true })).toThrow(/reason/);
    expect(() => buildReviewRecordV1({ artifactId: 'a', decision: 'approved', blindedAtReview: true })).not.toThrow();
    for (const artifactId of ['../x', 'a/b', '', '.hidden']) {
      expect(() => buildReviewRecordV1({ artifactId, decision: 'approved', blindedAtReview: true })).toThrow(/artifact/);
    }
  });

  it('will not accept a sample without current results', () => {
    const dropped = createRunFromDrop(inspectDroppedFiles([{ name: 'a.fcs' }]));
    expect(acceptBlocker(dropped, dropped.items[0]!)).toMatch(/no results/);
    expect(() => review(dropped, 'S01', 'approved')).toThrow(/no results/);
    expect(review(dropped, 'S01', 'rejected', 'Wrong file').items[0]!.decision).toBe('rejected');
  });

  it('accepts a pulled file that arrived whole, but not an image without a scale or a file of unknown content', () => {
    const size = { key: 'size_bytes', label: 'File size', value: 9, unit: 'B' };
    const item = { ...flow.items[0]!, flags: [], thumbnailDataUrl: null, metrics: [size], sizeBytes: 9, sha256: 'a'.repeat(64), calibration: null };
    const blocker = (over: object, source: HubRun['source'] = 'pulled') => acceptBlocker({ ...flow, source }, { ...item, ...over });
    const refused = { status: 'refused' as const, umPerPx: null };
    const area = { key: 'cell_count', label: 'cell count', value: 120, unit: 'cells' };

    expect(blocker({})).toBeNull();
    expect(blocker({ metrics: [] })).toBeNull();
    expect(blocker({ calibration: { status: 'measured', umPerPx: 0.5 } })).toBeNull();
    // A file size is not a result, so it cannot stand in for one.
    expect(blocker({ calibration: refused })).toMatch(/no results/);
    expect(blocker({ calibration: refused, metrics: [size, area] })).toBeNull();
    expect(blocker({ sha256: null })).toMatch(/no results/);
    expect(blocker({ sizeBytes: 0 })).toMatch(/no results/);
    expect(blocker({}, 'drop')).toMatch(/no results/);
  });

  it('refuses a review meant for another sample', () => {
    const { record } = buildReviewRecordV1({ artifactId: flow.items[1]!.artifactId, decision: 'approved', blindedAtReview: true });
    expect(() => applyReview(flow, 'S01', record)).toThrow(/another sample/);
  });
});

describe('QC flags', () => {
  it('keeps technical faults and unusual biology apart, whatever the file says', () => {
    expect(makeFlag('extreme_mfi_shift', '', 'technical').category).toBe('biological_outlier');
    expect(makeFlag('focus_blur', '', 'biological_outlier').category).toBe('technical');
    expect(makeFlag('something_new', '').category).toBe('biological_outlier');
  });

  it('never excludes a biological outlier on its own', () => {
    const outlier = flow.items.find((i) => i.flags.some((f) => f.category === 'biological_outlier'))!;
    // Nobody decided on it: QC cannot close, and it is not a spot check.
    let run: HubRun = { ...flow, referenceChecked: true };
    for (const item of flow.items.filter((i) => i.flags.some((f) => f.category === 'technical'))) run = review(run, item.sampleId, 'approved');
    expect(drawSpotChecks(run).spotCheckIds).toBeNull();
    expect(qcBlockers(run).join(' ')).toMatch(/1 flagged sample/);
    expect(() => completeQc(run)).toThrow();
    expect(findItem(run, outlier.sampleId).decision).toBe('pending');
    // Accepted by a person: it is kept.
    expect(findItem(completeQc(readyToClose(flow)), outlier.sampleId).decision).toBe('approved');
  });
});

describe('spot checks', () => {
  it('are deterministic for a seed, independent of item order, and at most five', () => {
    const picks = selectSpotCheckSamples(flow.items, 5, 42).map((i) => i.sampleId);
    expect(picks).toHaveLength(5);
    expect(selectSpotCheckSamples([...flow.items].reverse(), 5, 42).map((i) => i.sampleId)).toEqual(picks);
    const others = [1, 2, 3, 4].map((seed) => selectSpotCheckSamples(flow.items, 5, seed).map((i) => i.sampleId).join());
    expect(new Set([picks.join(), ...others]).size).toBeGreaterThan(1);
    expect(selectSpotCheckSamples(flow.items.slice(0, 2), 5, 1)).toHaveLength(2);
    expect(selectSpotCheckSamples([], 5, 1)).toEqual([]);
  });

  it('skip flagged, excluded, sent-back and stale samples, and include accepted ones', () => {
    const [a, b, c, d, e] = flow.items;
    const flag = [makeFlag('focus_blur', '')];
    const items = [
      { ...a!, flags: flag, decision: 'pending' as const },
      { ...b!, flags: flag, decision: 'approved' as const },
      { ...c!, flags: [], decision: 'rejected' as const },
      { ...d!, flags: [], decision: 'needs_revision' as const },
      { ...e!, flags: [], decision: 'approved' as const, recomputePending: true },
    ];
    expect(selectSpotCheckSamples(items, 5, 7).map((i) => i.sampleId)).toEqual([b!.sampleId]);
  });

  it('are drawn again after one fails', () => {
    const ready = readyToClose(flow);
    const failed = review(ready, ready.spotCheckIds![0]!, 'needs_revision', 'Gate is off');
    expect(failed.spotCheckIds).toBeNull();
    expect(qcBlockers(failed).join(' ')).toMatch(/1 flagged sample.*spot checks/);
    const other = ready.items.find((i) => !ready.spotCheckIds!.includes(i.sampleId))!;
    expect(review(ready, other.sampleId, 'approved').spotCheckIds).toEqual(ready.spotCheckIds);
  });

  it('gate closing QC', () => {
    let triaged: HubRun = { ...flow, referenceChecked: true };
    for (const item of flow.items.filter((i) => i.flags.length > 0)) triaged = review(triaged, item.sampleId, 'approved');
    const drawn = drawSpotChecks(triaged);
    expect(qcBlockers(drawn)).toEqual(['Confirm 5 more spot checks.']);
    const done = completeQc(drawn.spotCheckIds!.reduce(confirmSpotCheck, drawn));
    expect(qcProgress(done).percent).toBe(100);
    expect(() => completeQc(done)).toThrow(/closed/);
    expect(() => review(done, 'S01', 'rejected', 'late')).toThrow(/closed/);
  });
});

describe('template re-apply', () => {
  const edit = { sampleId: 'S04', params: { cd69PositiveThreshold: 1300 } };

  it('previews each scope', () => {
    expect(previewTemplateReapply(flow, edit, 'only_this')).toMatchObject({ affectedIds: ['S04'], skippedManualOverrideIds: [] });
    expect(previewTemplateReapply(flow, edit, 'flagged_same_reason')).toMatchObject({ affectedIds: ['S04', 'S09'], skippedManualOverrideIds: [] });
    const all = previewTemplateReapply(flow, edit, 'all_unedited');
    expect(all.affectedIds).toHaveLength(11);
    expect(all.skippedManualOverrideIds).toEqual(['S08']);
    expect(all.changes).toEqual([{ key: 'cd69PositiveThreshold', from: 1200, to: 1300 }]);
    expect(all.summary).toBe('11 samples will change. 1 hand-edited sample will be kept as is.');
  });

  it('never overwrites a hand-edited sample, in any scope', () => {
    const run: HubRun = {
      ...flow,
      items: flow.items.map((i) => (i.sampleId === 'S09' ? { ...i, manualOverride: true, params: { ...i.params, cd69PositiveThreshold: 999 } } : i)),
    };
    for (const scope of ['only_this', 'flagged_same_reason', 'all_unedited'] as const) {
      const next = applyTemplateReapply(run, edit, scope);
      for (const id of ['S08', 'S09']) expect(findItem(next, id)).toBe(findItem(run, id));
      expect(findItem(next, 'S04').params.cd69PositiveThreshold).toBe(1300);
    }
    expect(previewTemplateReapply(run, edit, 'flagged_same_reason').skippedManualOverrideIds).toEqual(['S09']);
    expect(previewTemplateReapply(run, edit, 'all_unedited').skippedManualOverrideIds).toEqual(['S08', 'S09']);
  });

  it('lets a hand-edited sample be edited again', () => {
    const next = applyTemplateReapply(flow, { sampleId: 'S08', params: { cd69PositiveThreshold: 1600 } }, 'only_this');
    expect(findItem(next, 'S08')).toMatchObject({ manualOverride: true, params: { cd69PositiveThreshold: 1600 } });
  });

  it('copies only the changed keys and marks only the edited sample as hand-edited', () => {
    const run: HubRun = { ...flow, items: flow.items.map((i) => (i.sampleId === 'S01' ? { ...i, params: { ...i.params, lymphocyteGateFscMin: 30000 } } : i)) };
    const next = applyTemplateReapply(run, edit, 'all_unedited');
    expect(findItem(next, 'S01').params).toEqual({ cd69PositiveThreshold: 1300, lymphocyteGateFscMin: 30000 });
    expect(next.items.filter((i) => i.manualOverride).map((i) => i.sampleId)).toEqual(['S04', 'S08']);
  });

  it('reopens old decisions until new results arrive, but keeps exclusions', () => {
    let run = review(flow, 'S01', 'approved');
    run = review(run, 'S02', 'rejected', 'Air bubble');
    const next = applyTemplateReapply({ ...run, spotCheckIds: ['S01'], confirmedSpotCheckIds: ['S01'] }, edit, 'all_unedited');
    expect(findItem(next, 'S01')).toMatchObject({ decision: 'pending', recomputePending: true });
    expect(findItem(next, 'S02')).toMatchObject({ decision: 'rejected', recomputePending: false });
    expect(next.spotCheckIds).toBeNull();
    expect(() => review(next, 'S01', 'approved')).toThrow(/new results/);
    const fresh = markRecomputed(next, ['S01'], { S01: { flags: [] } });
    expect(review(fresh, 'S01', 'approved').items[0]!.decision).toBe('approved');
  });

  it('refuses a no-op and a closed run', () => {
    expect(() => applyTemplateReapply(flow, { sampleId: 'S04', params: { cd69PositiveThreshold: 1200 } }, 'only_this')).toThrow(/Change a setting/);
    expect(() => applyTemplateReapply(viability, { sampleId: 'S01', params: { minDiameterUm: 9 } }, 'only_this')).toThrow(/closed/);
  });
});

describe('ledger chain', () => {
  it('verifies, and finds an edited, dropped or reordered event', () => {
    const events = flow.ledgerEvents;
    expect(verifyLedgerChain(events)).toEqual({ status: 'verified', headHash: events[3]!.entryHash });
    expect(verifyLedgerChain(events.map((e) => (e.seq === 2 ? { ...e, params: {} } : e)))).toEqual({ status: 'broken', atSeq: 2 });
    expect(verifyLedgerChain(events.slice(1))).toEqual({ status: 'broken', atSeq: 1 });
    expect(verifyLedgerChain([events[1]!, events[0]!])).toEqual({ status: 'broken', atSeq: 1 });
  });

  it('does not claim to have checked events without hashes', () => {
    expect(verifyLedgerChain([])).toEqual({ status: 'empty' });
    const [{ prevHash: _p, entryHash: _e, ...bare }] = chainLedgerEvents([flow.ledgerEvents[0]!]) as [HubRun['ledgerEvents'][number]];
    expect(verifyLedgerChain([bare])).toEqual({ status: 'unchecked' });
  });
});

describe('sanitizeAuditText and buildContactSheetAudit', () => {
  it.each([
    ['=1+1', "'=1+1"],
    ['  +SUM(A1:A5) ', "'+SUM(A1:A5)"],
    ['\t\r\n-3+4', "'-3+4"],
    ['\u0000\u200B\u202E@IMPORTDATA("http://x")', "'@IMPORTDATA(\"http://x\")"],
    ['|calc.exe', "'|calc.exe"],
    ['Clean reason\r\n=second line', 'Clean reason =second line'],
    ['Lone\ud800surrogate\udfffok', 'Lonesurrogateok'],
    ['\u0000\u200B\u202E   ', ''],
  ])('sanitizes %j -> %j and is idempotent', (raw, expected) => {
    const once = sanitizeAuditText(raw);
    expect(once).toBe(expected);
    expect(sanitizeAuditText(once)).toBe(expected);
  });

  it('scrubs leaked filenames from title or decisionReason while blinded or summary_only', () => {
    const leaky: HubRun = {
      ...flow,
      title: `QC of ${flow.items[0]!.fileName} at ${flow.items[0]!.path}`,
      items: flow.items.map((it, idx) =>
        idx === 0 ? { ...it, decision: 'rejected', decisionReason: `Corrupt header in ${it.fileName}` } : it,
      ),
    };
    const audit = buildContactSheetAudit(leaky);
    const json = buildContactSheetAuditJson(leaky);
    expect(audit.studyState).toBe('EXPLORATORY');
    expect(audit.lastRecordedAtIso).toBe('2026-12-22T09:17:05.000Z');
    expect(verifyContactSheetAudit(json)).toBe(true);
    expect(json).not.toContain(flow.items[0]!.fileName);
    expect(json).not.toContain(flow.items[0]!.path);
  });

  it('produces safe flat filenames without leaking sample names and rejects malformed or prototype-polluted audit JSON', () => {
    expect(buildContactSheetAuditFileName({ ...flow, runId: '../../donor1_unstimulated.fcs' })).toBe(
      'contact-sheet.qc-audit.json',
    );
    expect(buildContactSheetAuditFileName({ ...flow, runId: '../../batch_42' })).toBe('batch_42.qc-audit.json');
    expect(buildContactSheetAuditFileName({ ...flow, runId: '   ' })).toBe('contact-sheet.qc-audit.json');
    expect(verifyContactSheetAudit('not json')).toBe(false);
    expect(verifyContactSheetAudit('{"schema":"wrong/1"}')).toBe(false);
    const valid = buildContactSheetAuditJson(flow);
    const polluted = `{"__proto__":{"polluted":true},${valid.slice(1)}`;
    const nestedPolluted = valid.replace('"summary":{', '"summary":{"__proto__":{"polluted":true},');
    expect(verifyContactSheetAudit(polluted)).toBe(false);
    expect(verifyContactSheetAudit(nestedPolluted)).toBe(false);
  });

  it('redacts clinical PHI folder segments, short stems, and blinded conditions, hashes clinical filenames, rejects forged/contradictory audits, and never fabricates blindedAtReview', () => {
    const clinicalLeaky: HubRun = {
      ...flow,
      runId: 'run_JaneDoe_MRN8821',
      title: 'JaneDoe_MRN8821 histology Treated_HighDose',
      privacyTier: 'strict_offline',
      clinicalStrictOffline: true,
      blinded: true,
      items: [
        {
          ...flow.items[0]!,
          sampleId: 'S01',
          artifactId: 'art_phi_01',
          fileName: 'P42.svs',
          path: '/Users/dr_smith/JaneDoe_MRN8821/P42.svs',
          clinical: true,
          decision: 'rejected',
          decisionReason: 'JaneDoe_MRN8821 blurry on P42; arm Treated_HighDose',
        },
      ],
      design: {
        schemaVersion: 'design.v1',
        experimentalUnit: 'patient',
        unitVsCondition: 'nested',
        source: 'user_confirmed',
        samples: [{ sampleId: 'S01', unitId: 'JaneDoe_MRN8821', condition: 'Treated_HighDose', role: 'test' }],
      },
      reviews: [],
    };

    const audit = buildContactSheetAudit(clinicalLeaky);
    const json = buildContactSheetAuditJson(clinicalLeaky);
    const fileName = buildContactSheetAuditFileName(clinicalLeaky);

    expect(audit.blinded).toBe(true);
    expect(audit.clinicalStrictOffline).toBe(true);
    expect(audit.redactedFilePaths).toBe(true);
    expect(verifyContactSheetAudit(json)).toBe(true);
    expect(json).not.toMatch(/JaneDoe_MRN8821|dr_smith|\bP42\b|Treated_HighDose/i);
    expect(fileName).toMatch(/^audit-[0-9a-f]{12}\.qc-audit\.json$/);
    expect(fileName).not.toContain('JaneDoe');

    // Forged minimal payload with recomputed SHA-256 MUST be rejected
    const minimalUnsigned = {
      schema: 'osi.contact-sheet-audit/1',
      studyState: 'EXPLORATORY',
      samples: [],
      summary: {},
    };
    const forgedMinimal = {
      ...minimalUnsigned,
      integritySha256: sha256Hex(canonicalJson(minimalUnsigned)),
    };
    expect(verifyContactSheetAudit(JSON.stringify(forgedMinimal))).toBe(false);

    // Contradictory payload (blinded: true with leaked fileName OR wrong summary counts) with recomputed SHA-256 MUST be rejected
    const { integritySha256: _origSig, ...baseUnsigned } = audit;
    const leakedBlinded = {
      ...baseUnsigned,
      samples: [{ ...audit.samples[0]!, fileName: 'P42.svs' }],
    };
    expect(
      verifyContactSheetAudit(
        JSON.stringify({ ...leakedBlinded, integritySha256: sha256Hex(canonicalJson(leakedBlinded)) }),
      ),
    ).toBe(false);

    const wrongSummary = {
      ...baseUnsigned,
      summary: { ...audit.summary, excludedCount: 0, approvedCount: 1 },
    };
    expect(
      verifyContactSheetAudit(
        JSON.stringify({ ...wrongSummary, integritySha256: sha256Hex(canonicalJson(wrongSummary)) }),
      ),
    ).toBe(false);

    // Unblinded qcComplete run with no review record must NOT fabricate blindedAtReview: true
    const unblindedNoReview: HubRun = {
      ...viability,
      blinded: false,
      qcComplete: true,
      qcCompletedWhileBlinded: undefined,
      reviews: [],
    };
    const unblindedAudit = buildContactSheetAudit(unblindedNoReview);
    expect(unblindedAudit.samples.every((s) => s.blindedAtReview === null)).toBe(true);
  });
});
