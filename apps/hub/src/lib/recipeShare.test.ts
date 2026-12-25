import { describe, expect, it } from 'vitest';
import {
  buildChatSummary,
  buildSharePackage,
  generateCliCommand,
  generateMethodsParagraph,
  generateOsiYaml,
  parseAiSuggestion,
  parseOsiPullManifest,
  recipeWarnings,
  zipTextFiles,
} from './recipeShare';
import {
  SAMPLE_RECENT_RUNS,
  acceptBlocker,
  applyReview,
  buildReviewRecordV1,
  canonicalJson,
  chainLedgerEvents,
  confirmDesign,
  createRunFromDrop,
  inspectDroppedFiles,
  isBlinded,
  metricText,
  needsScale,
  sampleLabel,
  sha256Hex,
  verifyLedgerChain,
  type HubRun,
  type LedgerEvent,
} from './runs';

const flow = SAMPLE_RECENT_RUNS[0]!;
const histology = SAMPLE_RECENT_RUNS[1]!;
const viability = SAMPLE_RECENT_RUNS[2]!;
const empty = createRunFromDrop(inspectDroppedFiles([{ name: 'a.fcs' }]));

const withEvents = (run: HubRun, edit: (events: LedgerEvent[]) => LedgerEvent[]): HubRun => ({
  ...run,
  ledgerEvents: chainLedgerEvents(edit(run.ledgerEvents)),
});

describe('generateMethodsParagraph', () => {
  it('uses executed events only', () => {
    const text = generateMethodsParagraph(flow);
    expect(text).toContain('FlowCyto 0.1.13');
    expect(text).toContain('templateId = tcell-cd69');
    expect(text).not.toMatch(/t-test|paired/i);
    // The failed summary step in the histology run is left out too.
    expect(generateMethodsParagraph(histology)).not.toMatch(/SigCurve|summarised/);
  });

  it('states n only from a confirmed design, and names conditions only after unblinding', () => {
    expect(generateMethodsParagraph(flow)).toContain('has not been confirmed, so n is not stated');
    const blinded = generateMethodsParagraph(confirmDesign(flow));
    expect(blinded).toContain('The experimental unit was the donor (n = 6), crossed with condition.');
    expect(blinded).not.toMatch(/Unstimulated|Anti-CD3/);
    expect(generateMethodsParagraph(viability)).toContain('(n = 6; Vehicle: n = 3, Drug 1 µM: n = 3), nested within condition');
  });

  it('reports the scale, and says so when there is none', () => {
    const text = generateMethodsParagraph(histology);
    expect(text).toContain('0.5022 µm/px (um_per_px, measured, 4 images) and 0.5 µm/px (um_per_px, bound, 1 image)');
    expect(text).toContain('1 image had no usable scale (calibration refused)');
    expect(text).not.toMatch(/\b1(\.0)? µm\/px/);
    expect(generateMethodsParagraph(flow)).not.toContain('µm/px');
    expect(text).toContain('okabe-ito');
  });

  it('discloses repeated runs, hand edits and exclusions', () => {
    const rerun = withEvents(flow, (e) => [...e, { ...e[1]!, params: { templateId: 'second-try' } }]);
    const text = generateMethodsParagraph(rerun);
    expect(text).toContain('templateId = second-try');
    expect(text).not.toContain('tcell-cd69');
    expect(text).toContain('run 2 times');
    expect(text).toContain('adjusted by hand for 1 of 12 samples');
    const excluded: HubRun = {
      ...viability,
      items: viability.items.map((i, n) => (n === 0 ? { ...i, decision: 'rejected', decisionReason: 'Air bubble' } : i)),
    };
    expect(generateMethodsParagraph(excluded)).toContain('1 sample was excluded (Air bubble)');
    expect(generateMethodsParagraph(excluded)).toContain('(n = 5; Vehicle: n = 2, Drug 1 µM: n = 3)');
  });

  it('says so when nothing ran', () => {
    expect(generateMethodsParagraph(empty)).toBe('No analysis has run yet, so there is nothing to report.');
    const refusedOnly = withEvents(flow, (e) => e.filter((x) => x.status === 'refused'));
    expect(generateMethodsParagraph(refusedOnly)).toMatch(/nothing to report/);
  });
});

describe('generateOsiYaml', () => {
  it('writes executed steps with quoted IDs and pinned engines', () => {
    expect(generateOsiYaml(flow)).toBe(
      [
        'osi: 1',
        'project: { "id": "run_example_tcell", "title": "T-cell activation, CD69" }',
        'engines: { "flowcyto": "0.1.13", "sigcurve": "0.3.2" }',
        'inputs:',
        '  "files": { "type": "osi.file/1", "refs": "Raw/run_example_tcell/osi-refs.json" }',
        'steps:',
        '  - id: "event_qc"',
        '    op: "flowcyto.qc/1"',
        '    foreach: "files"',
        '    in: { "filePath": "inputs.files" }',
        '    with: { "minGoodFraction": 0.8, "checkMargins": true }',
        '    out: { "table": "osi.table/1" }',
        '  - id: "apply_gates"',
        '    op: "flowcyto.apply_template/1"',
        '    foreach: "files"',
        '    in: { "filePath": "inputs.files" }',
        '    with: { "templateId": "tcell-cd69" }',
        '    out: { "table": "osi.table/1" }',
        '  - id: "summarise"',
        '    op: "sigcurve.run_descriptive/1"',
        '    in: { "sourceId": "apply_gates.table" }',
        '    with: { "ciLevel": 0.95 }',
        '    out: { "table": "osi.table/1" }',
        'outputs: ["event_qc.table", "summarise.table"]',
        '',
      ].join('\n'),
    );
  });

  it('quotes text that YAML would misread and writes safe exponents', () => {
    const run = withEvents({ ...flow, title: 'NO: "quoted"\n- x' }, (e) => [{ ...e[0]!, params: { a: 'NO', b: 1e-7, c: 1.5e-9, d: 1e21, e: '007' } }]);
    const yaml = generateOsiYaml(run);
    expect(yaml).toContain('"title": "NO: \\"quoted\\"\\n- x"');
    expect(yaml).toContain('"a": "NO", "b": 1.0e-7, "c": 1.5e-9, "d": 1.0e+21, "e": "007"');
  });

  it('refuses recipes that could not run', () => {
    expect(() => generateOsiYaml(empty)).toThrow(/No analysis has run/);
    expect(() => generateCliCommand(empty)).toThrow(/No analysis has run/);
    const orphan = withEvents(flow, (e) => e.map((x) => (x.stepId === 'apply_gates' ? { ...x, status: 'failed' as const } : x)));
    expect(() => generateOsiYaml(orphan)).toThrow(/apply_gates.table, which never ran/);
    expect(() => generateOsiYaml(withEvents(flow, (e) => [{ ...e[0]!, engineVersion: 'latest' }]))).toThrow(/engine version/);
    expect(() => generateOsiYaml(withEvents(flow, (e) => [{ ...e[0]!, stepId: 'x; rm -rf ~' }]))).toThrow(/cannot be written/);
  });

  it('gives the locked offline command', () => {
    expect(generateCliCommand(flow)).toBe('openscienceinfra recipe run osi.yaml --offline --locked');
  });
});

describe('buildSharePackage', () => {
  it('leaves raw data out unless asked', () => {
    const pkg = buildSharePackage(flow, 'colleague_hub');
    expect(pkg.includesRawData).toBe(false);
    expect(pkg.rawFiles).toEqual([]);
    const refs = JSON.parse(pkg.files['Raw/run_example_tcell/osi-refs.json']!);
    expect(refs.schema).toBe('osi.refs/1');
    expect(refs.refs).toHaveLength(12);
    expect(refs.refs.every((r: { localCopy: unknown }) => r.localCopy === null)).toBe(true);
    const full = buildSharePackage(flow, 'colleague_hub', { includeRawData: true });
    expect(full.rawFiles).toHaveLength(12);
    expect(full.rawFiles[0]).toMatchObject({ sourcePath: flow.items[0]!.path, packagePath: 'Raw/run_example_tcell/S01.fcs' });
  });

  it('does not give the groups away while blinded', () => {
    const all = Object.values(buildSharePackage(flow, 'cluster_slurm').files).join('\n');
    expect(all).not.toMatch(/unstimulated|anti-?cd3|control_baseline/i);
    expect(JSON.parse(buildSharePackage(flow, 'colleague_hub').files['design.json']!).samples[0].condition).toMatch(/^Group [12]$/);
    expect(buildSharePackage(viability, 'colleague_hub').files['design.json']).toContain('Vehicle');
  });

  it('hides clinical names and warns, more strongly when raw files go along', () => {
    const plain = buildSharePackage(histology, 'compbio_collaborator');
    expect(Object.values(plain.files).join('\n')).not.toContain('slide_mouse');
    expect(plain.warnings.join(' ')).toContain('uses clinical files');
    const raw = buildSharePackage(histology, 'compbio_collaborator', { includeRawData: true });
    expect(raw.warnings.join(' ')).toContain('can identify a patient');
    expect(raw.rawFiles.every((f) => f.clinical)).toBe(true);
    expect(buildSharePackage(flow, 'colleague_hub', { includeRawData: true }).warnings.join(' ')).not.toContain('clinical');
  });

  it('writes SLURM scripts with dependencies and no arrays', () => {
    const { files } = buildSharePackage(flow, 'cluster_slurm');
    expect(Object.keys(files).filter((f) => f.startsWith('compiled/')).sort()).toEqual([
      'compiled/01-event_qc.sbatch',
      'compiled/02-apply_gates.sbatch',
      'compiled/03-summarise.sbatch',
      'compiled/submit.sh',
    ]);
    const job = files['compiled/02-apply_gates.sbatch']!;
    for (const line of ['#SBATCH --prefer=v6', '#SBATCH --time=90:00:00', '#SBATCH --mem=32G']) expect(job.split('\n')).toContain(line);
    expect(job).toContain('exec "$OSI" recipe run osi.yaml --offline --locked --step=apply_gates --shard=0/1');
    expect(files['compiled/03-summarise.sbatch']).toMatch(/--step=summarise\n$/);
    const submit = files['compiled/submit.sh']!;
    expect(submit).toContain('"$OSI" recipe check osi.yaml --locked');
    expect(submit).toContain('job_3=$(sbatch --parsable --dependency="afterok:${job_2%%;*}" --kill-on-invalid-dep=yes compiled/03-summarise.sbatch)');
    expect(submit).toContain(sha256Hex(files['osi.yaml']!));
    expect(Object.values(files).join('')).not.toContain('--array');
    // #SBATCH lines after the first command are ignored by sbatch.
    expect(job.lastIndexOf('#SBATCH')).toBeLessThan(job.indexOf('set -euo'));
  });

  it('takes SLURM settings, and refuses ones that would inject lines', () => {
    const job = buildSharePackage(flow, 'cluster_slurm', { slurm: { time: '1-00:00:00', mem: '64G', cpus: 8, prefer: null, partition: 'cpu' } }).files['compiled/01-event_qc.sbatch']!;
    expect(job).toContain('#SBATCH --partition=cpu\n#SBATCH --time=1-00:00:00\n#SBATCH --mem=64G\n#SBATCH --cpus-per-task=8');
    expect(job).not.toContain('--prefer');
    for (const slurm of [{ time: '1h' }, { mem: '32G\nrm -rf ~' }, { cpus: 0 }, { prefer: 'v6;x' }, { partition: 'a b' }]) {
      expect(() => buildSharePackage(flow, 'cluster_slurm', { slurm })).toThrow();
    }
  });

  it('orders jobs by dependency even when a parent step was run again last', () => {
    const rerun = withEvents(flow, (e) => [e[3]!, e[1]!]);
    expect(Object.keys(buildSharePackage(rerun, 'cluster_slurm').files)).toContain('compiled/01-apply_gates.sbatch');
  });

  it('carries the draft warnings', () => {
    expect(recipeWarnings(flow)).toHaveLength(3);
    expect(recipeWarnings(viability)).toEqual([]);
    expect(buildSharePackage(flow, 'colleague_hub').files['README.md']).toContain('hand-edited settings');
  });

  it('zips text files with a readable directory', () => {
    const zip = zipTextFiles({ 'a/µ.txt': 'hello', 'run.sh': '#!/bin/sh\n' });
    const view = new DataView(zip.buffer);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint32(zip.length - 22, true)).toBe(0x06054b50);
    expect(view.getUint16(zip.length - 12, true)).toBe(2);
    // CRC-32 of "hello".
    expect(view.getUint32(14, true)).toBe(0x3610a686);
  });
});

/**
 * What `openscienceinfra recipe pull` wrote for five files, byte for byte in content
 * (`crates/osi-cli/src/contact_sheet.rs`). Items are ordered by hash, and here the `.csv` comes first.
 */
const PULLED_SHEET = {
  schema: 'osi.contact-sheet/1',
  schemaVersion: 'osi.contact-sheet/1',
  runId: 'run_pull_01a2a49e142b750c9758a50ad494c96d',
  createdAtIso: '2026-12-23T20:35:53.003199617Z',
  blinded: true,
  items: [
    {
      id: 'pull_03f03c410d4a_a50ad494c96d_001',
      artifactId: 'pull_03f03c410d4a_a50ad494c96d_001',
      sampleId: 'S01',
      label: 'Item 1',
      fileName: 'counts.csv',
      blinded: true,
      path: 'Raw/pull1/counts.csv',
      sha256: '03f03c410d4a872566b81568f78072a67e95907fadfd4611c7fb924d1cb46d91',
      sizeBytes: 18,
      viewer: 'table',
      metrics: [{ key: 'size_bytes', label: 'File size', unit: 'B', value: 18 }],
    },
    {
      id: 'pull_26af449d4c77_a50ad494c96d_002',
      artifactId: 'pull_26af449d4c77_a50ad494c96d_002',
      sampleId: 'S02',
      label: 'Item 2',
      fileName: 'field_01.tif',
      blinded: true,
      path: 'Raw/pull1/field_01.tif',
      sha256: '26af449d4c77ee3dfa165b53051e885397d318fa64bd2275577b84e9a2055962',
      sizeBytes: 14,
      viewer: 'figure',
      metrics: [{ key: 'size_bytes', label: 'File size', unit: 'B', value: 14 }],
      calibration: { status: 'refused', umPerPx: null },
    },
    {
      id: 'pull_48e53380aac9_a50ad494c96d_003',
      artifactId: 'pull_48e53380aac9_a50ad494c96d_003',
      sampleId: 'S03',
      label: 'Item 3',
      fileName: 'tube_01.fcs',
      blinded: true,
      path: 'Raw/pull1/tube_01.fcs',
      sha256: '48e53380aac9326ae5ee315dcca04836fb8db66a3adc6b9f862bfc9b284e7a34',
      sizeBytes: 12,
      viewer: 'file',
      metrics: [{ key: 'size_bytes', label: 'File size', unit: 'B', value: 12 }],
    },
    {
      id: 'pull_7c5ee53a6e64_a50ad494c96d_004',
      artifactId: 'pull_7c5ee53a6e64_a50ad494c96d_004',
      sampleId: 'S04',
      label: 'Item 4',
      fileName: 'overlay_01.png',
      blinded: true,
      path: 'Raw/pull1/overlay_01.png',
      sha256: '7c5ee53a6e64484323669b54acb74e5008e1c94fbe4e8457b253d426c995c6d9',
      sizeBytes: 10,
      viewer: 'figure',
      metrics: [{ key: 'size_bytes', label: 'File size', unit: 'B', value: 10 }],
      calibration: { status: 'refused', umPerPx: null },
    },
    {
      id: 'pull_b84ca75da47b_a50ad494c96d_005',
      artifactId: 'pull_b84ca75da47b_a50ad494c96d_005',
      sampleId: 'S05',
      label: 'Item 5',
      fileName: 'slide_01.svs',
      blinded: true,
      path: 'Raw/pull1/slide_01.svs',
      sha256: 'b84ca75da47b3a4694b320943399874aad6582114f2285d17ab36d726da46282',
      sizeBytes: 13,
      viewer: 'file',
      metrics: [{ key: 'size_bytes', label: 'File size', unit: 'B', value: 13 }],
      calibration: { status: 'refused', umPerPx: null },
    },
  ],
};

describe('contract with `openscienceinfra recipe pull`', () => {
  const parse = (sheet: object = PULLED_SHEET) => parseOsiPullManifest(JSON.stringify(sheet));
  const byName = (run: HubRun, fileName: string) => run.items.find((i) => i.fileName === fileName)!;
  const refused = { status: 'refused', umPerPx: null };

  it('reads every field of the real sheet', () => {
    const run = parse();
    expect(run).toMatchObject({ runId: PULLED_SHEET.runId, createdAtIso: PULLED_SHEET.createdAtIso, source: 'pulled', blinded: true });
    // A whole-slide image is clinical, which makes the run strictly offline.
    expect(run.privacyTier).toBe('strict_offline');
    expect(run.items.map((i) => i.fileName)).toEqual(['counts.csv', 'field_01.tif', 'tube_01.fcs', 'overlay_01.png', 'slide_01.svs']);
    run.items.forEach((item, i) => {
      const { artifactId, sampleId, path, sha256, sizeBytes, metrics } = PULLED_SHEET.items[i]!;
      expect(item).toMatchObject({ artifactId, sampleId, path, sha256, sizeBytes });
      expect(item.metrics).toEqual([{ ...metrics[0]!, requiresCalibration: false }]);
    });
  });

  it('refuses the scale of every image, also when a table sorts first or the sheet says nothing about scale', () => {
    const silent = { ...PULLED_SHEET, items: PULLED_SHEET.items.map((i) => ({ ...i, calibration: undefined })) };
    for (const run of [parse(), parse(silent)]) {
      for (const name of ['field_01.tif', 'overlay_01.png', 'slide_01.svs']) expect(byName(run, name).calibration, name).toEqual(refused);
      for (const name of ['counts.csv', 'tube_01.fcs']) expect(byName(run, name).calibration, name).toBeNull();
    }
  });

  it('decides image or not from each name, whatever its case or compound extension', () => {
    const names = ['a.TIFF', 'b.Jpeg', 'c.scn', 'd.ndpi', 'e.mrxs', 'f.qptiff', 'g.dcm', 'h.HEIC', 'i.heif', 'j.dng', 'k.ome.tif', 'l.czi', 'm.nd2', 'n.lif', 'o.jpg'];
    const run = parse({
      ...PULLED_SHEET,
      items: ['first.csv', ...names, 'last.xlsx'].map((fileName, i) => ({ sampleId: `S${i}`, fileName, path: `Raw/p/${fileName}` })),
    });
    for (const name of names) expect(byName(run, name).calibration, name).toEqual(refused);
    for (const name of ['first.csv', 'last.xlsx']) expect(byName(run, name).calibration, name).toBeNull();
  });

  it('lets a table or cytometry file be accepted, but not an image without scale or results', () => {
    const run = parse();
    for (const name of ['counts.csv', 'tube_01.fcs']) expect(acceptBlocker(run, byName(run, name)), name).toBeNull();
    for (const name of ['field_01.tif', 'overlay_01.png', 'slide_01.svs']) expect(acceptBlocker(run, byName(run, name)), name).toMatch(/no results/);

    const [csv, tif, ...rest] = PULLED_SHEET.items;
    const scaled = parse({ ...PULLED_SHEET, items: [csv, { ...tif, calibration: { status: 'measured', umPerPx: 0.5 } }, ...rest] });
    expect(acceptBlocker(scaled, byName(scaled, 'field_01.tif'))).toBeNull();

    const item = byName(run, 'counts.csv');
    const { record } = buildReviewRecordV1({ artifactId: item.artifactId, decision: 'approved', blindedAtReview: true });
    expect(byName(applyReview(run, item.sampleId, record), 'counts.csv').decision).toBe('approved');
  });

  it('keeps artifact IDs distinct between pulls, also for sheets with positional or missing IDs', () => {
    // The second real pull of the same five files.
    const second = JSON.parse(JSON.stringify(PULLED_SHEET).replaceAll('run_pull_01a2a49e142b750c9758a50ad494c96d', 'run_pull_01a2a49e150271528b931f47e4465810').replaceAll('a50ad494c96d', '1f47e4465810'));
    const strip = (sheet: typeof PULLED_SHEET, artifactId: (i: number) => string | undefined) => ({
      ...sheet,
      runId: undefined,
      items: sheet.items.map((item, i) => ({ ...item, id: undefined, artifactId: artifactId(i) })),
    });
    const pairs = [
      [PULLED_SHEET, second],
      [strip(PULLED_SHEET, (i) => `item-00${i + 1}`), { ...strip(second, (i) => `item-00${i + 1}`), createdAtIso: '2026-12-23T20:35:53.2Z' }],
      [strip(PULLED_SHEET, () => undefined), { ...strip(second, () => undefined), createdAtIso: '2026-12-23T20:35:53.2Z' }],
    ];
    for (const [a, b] of pairs) {
      const ids = [...parse(a).items, ...parse(b).items].map((i) => i.artifactId);
      expect(new Set(ids).size).toBe(10);
    }
  });

  it('shows metrics that the cluster measured', () => {
    const [csv, tif, ...rest] = PULLED_SHEET.items;
    const metrics = [...tif!.metrics, { key: 'cell_count', label: 'cell count', value: 120, unit: 'cells' }, { key: 'area', label: 'area', value: 2.5, unit: 'µm²' }];
    const run = parse({ ...PULLED_SHEET, items: [csv, { ...tif, metrics }, ...rest] });
    const item = byName(run, 'field_01.tif');
    expect(acceptBlocker(run, item)).toBeNull();
    expect(item.metrics.slice(1).map((m) => metricText(item, m))).toEqual(['120 cells', 'Withheld (no scale)']);
  });
});

describe('parseOsiPullManifest', () => {
  const sheet = (over: object = {}) =>
    JSON.stringify({
      schema: 'osi.contact-sheet/1',
      runId: 'run_cluster_1',
      title: 'Cluster run',
      studioSlug: 'pixelogy',
      blinded: false,
      studyState: 'UNBLINDED',
      design: { ...histology.design, source: 'user_confirmed' },
      items: [
        {
          sampleId: 'S01',
          artifactId: 'art_1',
          fileName: 'a.tif',
          decision: 'rejected',
          calibration: { status: 'measured', umPerPx: 0.25 },
          metrics: [{ key: 'area', label: 'Area', value: 10, unit: 'µm²' }],
          flags: [{ code: 'extreme_mfi_shift', category: 'technical', message: 'x' }],
          params: { threshold: 0.4, bad: { nested: true } },
          thumbnailDataUrl: 'data:image/png;base64,AAAA',
        },
        { sampleId: 'S02', fileName: 'b.tif', metrics: [{ key: 'area', value: 9, unit: 'µm²' }], thumbnailDataUrl: 'https://example.org/x.png' },
      ],
      ...over,
    });

  it('opens blinded and undecided, whatever the file claims', () => {
    const run = parseOsiPullManifest(sheet());
    expect(run).toMatchObject({ runId: 'run_cluster_1', source: 'pulled', blinded: true, studyState: 'EXPLORATORY', qcComplete: false });
    expect(isBlinded(run)).toBe(true);
    expect(run.design?.source).toBe('inferred_from_filename');
    expect(run.items.every((i) => i.decision === 'pending')).toBe(true);
    expect(run.items[0]!.flags[0]!.category).toBe('biological_outlier');
    expect(run.items[0]!.params).toEqual({ threshold: 0.4 });
  });

  it('refuses a missing scale and drops remote thumbnails', () => {
    const [first, second] = parseOsiPullManifest(sheet()).items;
    expect(first!.calibration).toEqual({ status: 'measured', umPerPx: 0.25 });
    expect(first!.thumbnailDataUrl).toBe('data:image/png;base64,AAAA');
    expect(second!.calibration).toEqual({ status: 'refused', umPerPx: null });
    expect(second!.metrics[0]!.requiresCalibration).toBe(true);
    expect(second!.thumbnailDataUrl).toBeNull();
  });

  it('reads osi-refs.json from the CLI and from the Hub', () => {
    const cli = parseOsiPullManifest(
      JSON.stringify({ schema: 'osi.refs/1', refs: [{ source: { root: 'raw', path: 'Raw/b/x.svs' }, sizeBytes: 5, localCopy: null, sha256: null, state: 'pending' }] }),
    );
    expect(cli.items[0]).toMatchObject({ fileName: 'x.svs', clinical: true, sizeBytes: 5 });
    expect(cli.privacyTier).toBe('strict_offline');
    const hub = parseOsiPullManifest(JSON.stringify({ schema: 'osi.refs/1', runId: 'r1', files: [{ path: '/d/a.fcs', name: 'a.fcs', sizeBytes: 1 }] }));
    expect(hub).toMatchObject({ runId: 'r1', studioSlug: 'flowcyto' });
    expect(hub.items[0]!.calibration).toBeNull();
  });

  it('treats an unknown file type as an image when the sheet names an imaging studio', () => {
    const items = [
      { sampleId: 'S01', fileName: 'a.rawstack', metrics: [{ key: 'w', value: 3, unit: 'µm' }] },
      { sampleId: 'S02', fileName: 'b.csv', metrics: [{ key: 'w', value: 3, unit: 'µm' }] },
    ];
    const [stack, table] = parseOsiPullManifest(sheet({ items })).items;
    expect(stack!.calibration).toEqual({ status: 'refused', umPerPx: null });
    expect(table!.calibration).toBeNull();
    // No scale is known for either, so neither length is shown.
    for (const item of [stack!, table!]) expect(metricText(item, item.metrics[0]!)).toBe('Withheld (no scale)');
  });

  it('keeps ledger statuses honest', () => {
    const run = parseOsiPullManifest(sheet({ ledgerEvents: [{ status: 'ok' }, { status: 'refused' }, { status: 'error' }, { status: 'huh' }] }));
    expect(run.ledgerEvents.map((e) => e.status)).toEqual(['executed', 'refused', 'failed', 'failed']);
    expect(verifyLedgerChain(run.ledgerEvents).status).toBe('unchecked');
    const passed = parseOsiPullManifest(sheet({ ledgerEvents: flow.ledgerEvents }));
    expect(verifyLedgerChain(passed.ledgerEvents).status).toBe('verified');
    expect(generateOsiYaml({ ...passed, runId: flow.runId, title: flow.title, items: flow.items })).toBe(generateOsiYaml(flow));
  });

  it.each([
    ['not json', /valid JSON/],
    ['[]', /not a contact-sheet/],
    ['{"schema":"other"}', /not a contact-sheet/],
    [sheet({ items: [] }), /no samples/],
    [sheet({ items: [{ sampleId: '../x' }] }), /invalid sampleId/],
    [sheet({ items: [{ sampleId: 'S1', artifactId: '../../etc' }] }), /invalid artifactId/],
    [sheet({ items: [{ sampleId: 'S1' }, { sampleId: 'S1' }] }), /share an ID/],
  ])('rejects bad input %#', (text, message) => {
    expect(() => parseOsiPullManifest(text)).toThrow(message);
  });
});

describe('chat round trip', () => {
  it('copies numbers only', () => {
    const text = buildChatSummary(flow);
    expect(text).toContain('| Sample #01 |');
    expect(text).toContain('Low event count (technical)');
    expect(text).not.toMatch(/donor|\.fcs|unstimulated|anti-?cd3|Raw\/|data:image|T-cell/i);
    expect(buildChatSummary(viability)).toContain('Vehicle');

    // A tool's own words may name a condition, so they stay out as well.
    const wordy = { ...flow, items: flow.items.map((i) => ({ ...i, metrics: [{ key: 'note', label: 'Note', value: null, unit: '', text: 'treated donor 3' }] })) };
    expect(buildChatSummary(wordy)).toContain('Not measured');
    expect(buildChatSummary(wordy)).not.toContain('treated');
  });

  it('refuses strict-offline runs', () => {
    expect(() => buildChatSummary(histology)).toThrow(/strictly offline/);
    expect(() => buildChatSummary({ ...flow, privacyTier: 'strict_offline' })).toThrow(/strictly offline/);
  });

  const reply = (body: object) => `Sure.\n\`\`\`json\n${JSON.stringify({ osi_suggestion: 1, ...body })}\n\`\`\`\nHope this helps {x}.`;
  const label = sampleLabel(flow, 'S04');

  it('turns a setting change into a preview with its impact', () => {
    expect(parseAiSuggestion(reply({ action: 'change_settings', sample: label, params: { cd69PositiveThreshold: 1300 }, scope: 'all_unedited', reason: 'Gate is low' }), flow)).toEqual({
      kind: 'change_settings',
      sampleId: 'S04',
      sampleLabel: label,
      params: { cd69PositiveThreshold: 1300 },
      scope: 'all_unedited',
      reason: 'Gate is low',
      impact: '11 samples will change. 1 hand-edited sample will be kept as is.',
    });
  });

  it('cannot exclude, invent settings or touch other samples', () => {
    expect(() => parseAiSuggestion(reply({ action: 'exclude', sample: label }), flow)).toThrow(/does not allow/);
    expect(() => parseAiSuggestion(reply({ action: 'review_sample', sample: 'Sample #99' }), flow)).toThrow(/not in this run/);
    expect(() => parseAiSuggestion(reply({ action: 'change_settings', sample: label, params: { nope: 1 } }), flow)).toThrow(/not a setting/);
    expect(() => parseAiSuggestion(reply({ action: 'change_settings', sample: label, params: { cd69PositiveThreshold: '1300' } }), flow)).toThrow(/wrong type/);
    expect(() => parseAiSuggestion(reply({ action: 'change_settings', sample: label, params: {} }), flow)).toThrow(/no settings/);
  });

  it('keeps free text as a note, and reads its own example', () => {
    expect(parseAiSuggestion('Looks fine to me', flow)).toEqual({ kind: 'note', reason: 'Looks fine to me' });
    expect(parseAiSuggestion(buildChatSummary(flow), flow).kind).toBe('change_settings');
    expect(() => parseAiSuggestion('  ', flow)).toThrow(/Paste/);
  });
});

describe('Loop 10 security & provenance hardening in recipeShare / runs', () => {
  it('confines hostile host paths in parseOsiPullManifest and blocks host-escaped rawFiles in buildSharePackage', () => {
    const pulled = parseOsiPullManifest(
      JSON.stringify({
        schema: 'osi.contact-sheet/1',
        runId: 'run_confine_1',
        studioSlug: 'flowcyto',
        items: [
          { sampleId: 'S01', path: '/Users/alice/.ssh/id_rsa' },
          { sampleId: 'S02', path: '../../../etc/passwd', fileName: '.hidden_secret' },
          { sampleId: 'S03', path: 'Cytometry/tube_03.fcs', fileName: 'tube_03.fcs' },
        ],
      }),
    );
    expect(pulled.items[0]!.path).toBe('Raw/run_confine_1/S01');
    expect(pulled.items[0]!.fileName).toBe('S01');
    expect(pulled.items[1]!.path).toBe('Raw/run_confine_1/hidden_secret');
    expect(pulled.items[2]!.path).toBe('Cytometry/tube_03.fcs');

    const escapedRun = {
      ...flow,
      items: flow.items.map((it, idx) => (idx === 0 ? { ...it, path: '/etc/passwd' } : it)),
    };
    expect(() => buildSharePackage(escapedRun, 'colleague_hub', { includeRawData: true })).toThrow(/outside the Vault/);

    // Unblinded strict_offline run still hides original filenames in README.md
    const strictUnblinded = { ...viability, privacyTier: 'strict_offline' as const };
    const pkg = buildSharePackage(strictUnblinded, 'colleague_hub');
    expect(pkg.files['README.md']).toContain('Original file names are hidden');
    expect(pkg.files['README.md']).not.toContain(strictUnblinded.items[0]!.fileName);
  });

  it('verifies CLI ledger hash chains that signed status="ok" and detects scale units accurately', () => {
    const baseEvent = {
      seq: 1,
      timestampIso: '2026-12-25T00:00:00.000Z',
      stepId: 'qc_step',
      op: 'flowcyto.qc/1',
      engine: 'flowcyto',
      engineVersion: '0.1.13',
      status: 'ok',
      studyState: 'EXPLORATORY',
      description: 'CLI QC ran',
      params: {},
      inputs: { filePath: 'inputs.files' },
      outputs: { table: 'osi.table/1' },
      prevHash: '0'.repeat(64),
    };
    const cliEntryHash = sha256Hex(canonicalJson(baseEvent));
    const cliPulled = parseOsiPullManifest(
      JSON.stringify({
        schema: 'osi.contact-sheet/1',
        runId: 'run_cli_chain',
        studioSlug: 'flowcyto',
        items: [{ sampleId: 'S01', fileName: 'a.fcs' }],
        ledgerEvents: [{ ...baseEvent, entryHash: cliEntryHash }],
      }),
    );
    expect(cliPulled.ledgerEvents[0]!.status).toBe('executed');
    expect(verifyLedgerChain(cliPulled.ledgerEvents)).toEqual({
      status: 'verified',
      headHash: cliEntryHash,
    });

    expect(needsScale(' µm ')).toBe(true);
    expect(needsScale('µm/s')).toBe(true);
    expect(needsScale('UM²')).toBe(true);
    expect(needsScale('cm')).toBe(true);
    expect(needsScale('spectrum')).toBe(false);
    expect(needsScale('events')).toBe(false);
  });
});
