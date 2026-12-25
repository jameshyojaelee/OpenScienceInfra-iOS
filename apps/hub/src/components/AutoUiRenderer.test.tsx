import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  AUTO_UI_PACKS,
  AUTO_UI_PREVIEW_BANNER,
  AutoUiRenderer,
  analyzeSequence,
  buildAutoUiArgs,
  buildAutoUiCliCommand,
  stripFastaHeaders,
  validateAutoUiPayload,
  type AutoUiRunResult,
  type ImageRoiLanesValue,
} from './AutoUiRenderer';

afterEach(() => vi.unstubAllGlobals());

/** Numbers the removed simulator used to print. None may appear without a real run. */
const FABRICATED = /0\.9984|98\.2|R²|half-life \(min\)|predicted t½|QC pass|82\.4/i;

const change = (testId: string, value: string) =>
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
const submit = () => fireEvent.click(screen.getByTestId('auto-ui-submit'));
const shownArgs = () => JSON.parse(screen.getByTestId('autoui-validated-args').textContent!) as Record<string, unknown>;

/** Nothing that looks like a result, and no way to send one to QC. */
function expectNoResults() {
  expect(screen.queryByTestId('auto-ui-results')).toBeNull();
  expect(screen.queryByTestId('result-tab-contact-sheet')).toBeNull();
  expect(screen.queryByTestId('open-in-contact-sheet-btn')).toBeNull();
}

/** What a runtime would send back. The values are arbitrary, so finding them on the page proves they came from here. */
const realResult: AutoUiRunResult = {
  packId: 'lab-skills',
  capabilityId: 'qpcr-quant',
  status: 'ok',
  privacyMode: 'summary_only',
  summary: 'Standard curve R² = 0.9731 from 5 points.',
  table: { columns: ['Group', 'Mean Cq'], rows: [{ Group: 'Sample', 'Mean Cq': 23.17 }] },
  figure: {
    title: 'Mean Cq by group',
    palette: 'okabe-ito',
    series: [{ label: 'Sample', value: 23.17, color: '#0072B2', unit: 'Cq' }],
  },
  contactSheetItems: [
    { id: 'std', label: 'Standard curve', metric: 'R²', numericValue: 0.9731, status: 'pass', color: '#E69F00' },
    { id: 'ntc', label: 'NTC wells', metric: 'no amplification seen', status: 'pass', color: '#56B4E9' },
  ],
};

describe('AutoUiRenderer (Lane 3 Schema-Driven Auto-UI)', () => {
  it('enforces closed-schema validation (additionalProperties: false & required fields)', () => {
    const qpcrCap = AUTO_UI_PACKS[0].capabilities.find((c) => c.id === 'qpcr-quant')!;
    const errs = validateAutoUiPayload(qpcrCap.inputSchema, {
      config: '',
      plate_map: {},
      injectedExtraField: 'evil',
    });
    expect(errs.some((e) => e.field === 'injectedExtraField')).toBe(true);
    expect(errs.some((e) => e.field === 'config')).toBe(true);
    expect(errs.some((e) => e.field === 'plate_map')).toBe(true);
  });

  it('without onExecute, validates and shows the CLI command, and fabricates no result', () => {
    const onOpenInContactSheet = vi.fn();
    const { container } = render(
      <AutoUiRenderer
        packId="lab-skills"
        initialCapabilityId="qpcr-quant"
        onOpenInContactSheet={onOpenInContactSheet}
      />,
    );
    expect(screen.getByTestId('autoui-preview-banner').textContent).toBe(AUTO_UI_PREVIEW_BANNER);
    expect(AUTO_UI_PREVIEW_BANNER).toContain('without fabricating outputs');
    expect(screen.getByTestId('widget-plate-map')).toBeTruthy();

    // Select Standard brush (#E69F00) and paint well D4
    fireEvent.click(screen.getByTestId('plate-brush-standard'));
    const wellD4 = screen.getByTestId('plate-well-D4');
    expect(wellD4.getAttribute('data-role')).toBe('unassigned');
    fireEvent.click(wellD4);
    expect(wellD4.getAttribute('data-role')).toBe('Standard');

    submit();
    expect(shownArgs()).toMatchObject({ config: 'Stats/qpcr_config.yaml', plate_map: { D4: 'Standard' } });
    const command = screen.getByTestId('autoui-cli-command').textContent!;
    expect(command.startsWith("openscienceinfra run lab-skills qpcr_quant --args '{")).toBe(true);
    expect(JSON.parse(command.slice(command.indexOf("'") + 1, -1))).toEqual(shownArgs());
    expectNoResults();
    expect(container.textContent).not.toMatch(FABRICATED);
    expect(onOpenInContactSheet).not.toHaveBeenCalled();

    // The panel describes the submitted inputs, so it goes away when they change.
    fireEvent.click(wellD4);
    expect(screen.queryByTestId('autoui-validated-cli')).toBeNull();
  });

  it('never invents a result for any built-in tool', () => {
    for (const pack of AUTO_UI_PACKS) {
      for (const capability of pack.capabilities) {
        const view = render(
          <AutoUiRenderer packId={pack.id} initialCapabilityId={capability.id} onOpenInContactSheet={vi.fn()} />,
        );
        if (capability.id === 'gel-quant') {
          change('calibration-status-select', 'measured');
          change('calibration-um-per-px', '12.5');
        }
        submit();
        expect(screen.getByTestId('autoui-validated-cli').textContent, capability.id).toContain(capability.tool);
        expectNoResults();
        expect(view.container.textContent, capability.id).not.toMatch(FABRICATED);
        view.unmount();
      }
    }
  });

  it('copies the command, and says so when the browser refuses', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    render(<AutoUiRenderer packId="lab-skills" initialCapabilityId="cell-count" />);
    submit();
    const button = screen.getByTestId('autoui-copy-cli');
    fireEvent.click(button);
    await waitFor(() => expect(button.textContent).toBe('Copied'));
    expect(writeText).toHaveBeenCalledWith(screen.getByTestId('autoui-cli-command').textContent);

    writeText.mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(button);
    await waitFor(() => expect(button.textContent).toContain('Copy failed'));
  });

  it('builds clean arguments and a command that survives quotes in names', () => {
    const schema = AUTO_UI_PACKS[0].capabilities.find((c) => c.id === 'cell-count')!.inputSchema;
    const args = buildAutoUiArgs(schema, { paths: [" Raw/5' UTR.csv ", ''], group_regex: '  ', seed_cells: '500', no_plots: false });
    expect(args).toEqual({ paths: ["Raw/5' UTR.csv"], seed_cells: 500, no_plots: false });
    expect(buildAutoUiCliCommand('lab-skills', { tool: 'cell_count', effect: 'compute' }, args)).toBe(
      `openscienceinfra run lab-skills cell_count --args '{"paths":["Raw/5'\\'' UTR.csv"],"seed_cells":500,"no_plots":false}'`,
    );
    // Writing tools use the CLI's two-step command.
    expect(buildAutoUiCliCommand('p', { tool: 't', effect: 'write' }, {})).toBe("openscienceinfra act p t --args '{}'");
  });

  it('with a real onExecute, renders exactly what it returned and enables Open in Contact Sheet', async () => {
    const onExecute = vi.fn(async (..._args: unknown[]) => realResult);
    const onOpenInContactSheet = vi.fn();
    render(
      <AutoUiRenderer
        packId="lab-skills"
        initialCapabilityId="qpcr-quant"
        onExecute={onExecute}
        onOpenInContactSheet={onOpenInContactSheet}
      />,
    );
    expect(screen.queryByTestId('autoui-preview-banner')).toBeNull();
    submit();
    expect((await screen.findByTestId('result-view-table')).textContent).toContain('23.17');
    expect(screen.getByTestId('auto-ui-results').textContent).toContain('R² = 0.9731');
    expect(screen.queryByTestId('autoui-validated-cli')).toBeNull();
    expect(onExecute.mock.calls[0]![2]).toMatchObject({ config: 'Stats/qpcr_config.yaml', dilution_factor: 10 });

    fireEvent.click(screen.getByTestId('result-tab-figure'));
    expect(screen.getByTestId('result-view-figure').textContent).toContain('okabe-ito');
    fireEvent.click(screen.getByTestId('result-tab-contact-sheet'));
    fireEvent.click(screen.getByTestId('open-in-contact-sheet-btn'));
    expect(onOpenInContactSheet).toHaveBeenCalledExactlyOnceWith(realResult);

    // Old results do not stay next to new inputs.
    fireEvent.click(screen.getByTestId('plate-well-D4'));
    expectNoResults();
  });

  it('shows no result when the run fails or the form changed while it ran', async () => {
    let finish: (result: AutoUiRunResult) => void = () => {};
    const onExecute = vi
      .fn<() => Promise<AutoUiRunResult>>()
      .mockRejectedValueOnce(new Error('uv exited with status 2'))
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    render(<AutoUiRenderer packId="lab-skills" initialCapabilityId="qpcr-quant" onExecute={onExecute} />);
    submit();
    expect((await screen.findByTestId('auto-ui-run-error')).textContent).toContain('uv exited with status 2');
    expectNoResults();

    submit();
    fireEvent.click(screen.getByTestId('plate-well-D4'));
    await act(async () => finish(realResult));
    expectNoResults();
  });

  it('renders image-roi-lanes widget for gel-quant with refused scale by default and NEVER defaults missing um_per_px to 1.0', () => {
    render(<AutoUiRenderer packId="lab-skills" initialCapabilityId="gel-quant" />);

    expect(screen.getByTestId('widget-image-roi-lanes')).toBeTruthy();
    expect(screen.getByTestId('calibration-refused-notice')).toBeTruthy();

    // A refused scale cannot be submitted.
    submit();
    expect(screen.getByTestId('auto-ui-validation-errors').textContent).toContain('Spatial calibration is refused');
    expect(screen.queryByTestId('autoui-validated-cli')).toBeNull();

    // Switching to measured without entering um_per_px must fail validation rather than defaulting to 1.0
    change('calibration-status-select', 'measured');
    submit();
    expect(screen.getByTestId('auto-ui-validation-errors').textContent).toContain('never defaulted to 1.0');

    change('calibration-um-per-px', '12.5');
    submit();
    expect(screen.queryByTestId('auto-ui-validation-errors')).toBeNull();
    expect((shownArgs().roi_lanes as ImageRoiLanesValue).calibration).toMatchObject({ status: 'measured', um_per_px: 12.5 });
  });

  it('leaves bounds empty when switching to bound, and requires 0 < min < max', () => {
    render(<AutoUiRenderer packId="lab-skills" initialCapabilityId="gel-quant" />);
    const bound = (which: 'min' | 'max') => (screen.getByTestId(`calibration-bound-${which}`) as HTMLInputElement).value;
    const refused = () => {
      submit();
      expect(screen.getByTestId('auto-ui-validation-errors').textContent).toContain('min < max');
      expect(screen.queryByTestId('autoui-validated-cli')).toBeNull();
    };

    change('calibration-status-select', 'bound');
    expect([bound('min'), bound('max')]).toEqual(['', '']);
    refused();
    change('calibration-bound-min', '30');
    refused();
    for (const max of ['30', '20', '-5']) {
      change('calibration-bound-max', max);
      refused();
    }
    change('calibration-bound-min', '0');
    change('calibration-bound-max', '60');
    refused();

    change('calibration-bound-min', '30');
    submit();
    expect((shownArgs().roi_lanes as ImageRoiLanesValue).calibration).toMatchObject({
      status: 'bound',
      um_per_px: null,
      boundMinUmPerPx: 30,
      boundMaxUmPerPx: 60,
    });

    // Leaving and coming back does not restore old bounds.
    change('calibration-status-select', 'refused');
    change('calibration-status-select', 'bound');
    expect([bound('min'), bound('max')]).toEqual(['', '']);
  });

  it('renders sequence-editor widget for custom sequence pack with GC%, invalid-char warning, and FASTA stripping', () => {
    expect(stripFastaHeaders('>seq1\naugc\nGCUU')).toBe('AUGCGCUU');
    expect(analyzeSequence('AUGCZZ', 'rna').invalidChars).toEqual(['Z']);

    render(
      <AutoUiRenderer
        packs={[
          {
            schemaVersion: 'osi-app.v2',
            id: 'seq-demo',
            name: 'Sequence Demo',
            version: '0.1.0',
            discipline: 'biology',
            runtime: 'uv-python',
            privacyFloor: 'summary_only',
            accentHex: '#0072B2',
            capabilities: [
              {
                id: 'seq.check',
                tool: 'seq_check',
                title: 'Sequence Check',
                description: 'Inspect an RNA sequence.',
                effect: 'compute',
                batchMode: 'single',
                inputSchema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['sequence'],
                  properties: {
                    sequence: {
                      type: 'string',
                      title: 'Sequence (RNA / FASTA)',
                      minLength: 10,
                      'x-osi-widget': 'sequence-editor',
                      'x-osi-alphabet': 'rna',
                      default: 'AUGGCUAGCUUGACCGUAAUGCGGCUAA',
                    },
                  },
                },
              },
            ],
          },
        ]}
        packId="seq-demo"
        initialCapabilityId="seq.check"
      />,
    );
    expect(screen.getByTestId('widget-sequence-editor')).toBeTruthy();

    const textarea = screen.getByTestId('sequence-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '>MY_GENE\nAUGCGCUUXZ\nGCGC' } });
    expect(screen.getByTestId('sequence-warning').textContent).toContain('X, Z');

    // Strip FASTA header button removes `>MY_GENE`
    fireEvent.click(screen.getByTestId('strip-fasta-btn'));
    expect(textarea.value).toBe('AUGCGCUUXZGCGC');

    // Fix invalid chars and submit (11 G/C out of 20 nt = 55%)
    fireEvent.change(textarea, { target: { value: 'AUGCGCUUGCGCAUGGCUAA' } });
    expect(screen.queryByTestId('sequence-warning')).toBeNull();
    expect(screen.getByTestId('sequence-stats').textContent).toContain('20 nt');
    expect(screen.getByTestId('sequence-stats').textContent).toContain('GC 55%');

    submit();
    expect(shownArgs()).toMatchObject({ sequence: 'AUGCGCUUGCGCAUGGCUAA' });
    expectNoResults();
  });

  it('rejects shell/option injection in buildAutoUiCliCommand and enforces strict schema types', () => {
    for (const badPack of ['lab-skills; rm -rf /', '-evil', 'pack$(id)', 'pack name', '']) {
      expect(() => buildAutoUiCliCommand(badPack, { tool: 'cell_count', effect: 'compute' }, {})).toThrow(/Unsafe packId/);
    }
    for (const badTool of ['cell_count && whoami', '--help', 'tool`id`', 'tool\nid', '']) {
      expect(() => buildAutoUiCliCommand('lab-skills', { tool: badTool, effect: 'compute' }, {})).toThrow(/Unsafe tool/);
    }

    const schema = {
      type: 'object' as const,
      additionalProperties: false as const,
      required: ['count', 'plate_map', 'roi_lanes', 'bins'],
      properties: {
        count: { type: 'integer' as const, minimum: 1 },
        flag: { type: 'boolean' as const },
        plate_map: { type: 'object' as const, 'x-osi-widget': 'plate-map' as const },
        roi_lanes: { type: 'object' as const, 'x-osi-widget': 'image-roi-lanes' as const },
        bins: { type: 'array' as const, items: { type: 'integer' as const } },
      },
    };

    // Boolean coerced to number, invalid well Z99, inverted lane xEndPx <= xStartPx, and non-integer array item MUST all fail
    const errs = validateAutoUiPayload(schema, {
      count: true,
      flag: 'yes',
      plate_map: { Z99: 'Sample' },
      roi_lanes: {
        calibration: { status: 'measured', um_per_px: 0.5 },
        lanes: [{ id: 'L1', label: 'Lane 1', xStartPx: 80, xEndPx: 20, yStartPx: 0, yEndPx: 100 }],
      },
      bins: [1, 2.5],
    });
    expect(errs.map((e) => e.field)).toEqual(
      expect.arrayContaining(['count', 'flag', 'plate_map', 'roi_lanes', 'bins']),
    );
  });

  it('synchronizes active capability when initialCapabilityId prop changes dynamically', () => {
    const { rerender } = render(<AutoUiRenderer packId="lab-skills" initialCapabilityId="qpcr-quant" />);
    expect(screen.getByTestId('auto-ui-capability-qpcr-quant').getAttribute('aria-selected')).toBe('true');
    rerender(<AutoUiRenderer packId="lab-skills" initialCapabilityId="cell-count" />);
    expect(screen.getByTestId('auto-ui-capability-cell-count').getAttribute('aria-selected')).toBe('true');
  });
});
