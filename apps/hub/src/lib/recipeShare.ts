import {
  CLINICAL_EXTENSIONS,
  blindedSamples,
  countUnits,
  findItem,
  inspectDroppedFiles,
  isBlinded,
  isDesignConfirmed,
  isValidId,
  makeFlag,
  metricText,
  needsScale,
  previewTemplateReapply,
  qcCodeLabel,
  qcProgress,
  resolveCalibration,
  seedFrom,
  seededShuffle,
  sha256Hex,
  studioName,
  visibleCondition,
  type DesignSchemaV1,
  type DropKind,
  type HubRun,
  type LedgerEvent,
  type ParamValue,
  type ReapplyScope,
  type RunSampleItem,
  type SampleMetric,
} from './runs';
import { extensionCandidates } from './routing';

/** Methods text, `osi.yaml`, share packages, pulled cluster outputs, and the chat round trip. */

// ---- Executed steps ---------------------------------------------------------------------------------

const executedEvents = (run: HubRun): LedgerEvent[] => run.ledgerEvents.filter((e) => e.status === 'executed');

interface RecipeStep {
  event: LedgerEvent;
  /** How many times this step ran. The recipe keeps the last one. */
  runs: number;
  /** Earlier steps whose output this one reads. */
  after: string[];
}

const STEP_ID = /^[A-Za-z0-9_-]{1,64}$/;
const OP = /^[a-z0-9-]+\.[a-z0-9_.-]+\/[0-9]+$/;
const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.+-]+)?$/;
const PORT = /^[A-Za-z0-9_-]+$/;

/** Steps that really ran, dependencies first. Throws when they cannot form a valid recipe. */
function recipeSteps(run: HubRun): RecipeStep[] {
  const byId = new Map<string, RecipeStep>();
  for (const event of executedEvents(run)) {
    byId.set(event.stepId, { event, runs: (byId.get(event.stepId)?.runs ?? 0) + 1, after: [] });
  }
  if (byId.size === 0) throw new Error('No analysis has run yet, so there is no recipe.');
  const engineVersions = new Map<string, string>();
  for (const [id, step] of byId) {
    const { event } = step;
    const ports = [...Object.keys(event.inputs), ...Object.keys(event.outputs)];
    if (
      !STEP_ID.test(id) ||
      id === 'inputs' ||
      id === 'samples' ||
      !STEP_ID.test(event.engine) ||
      !OP.test(event.op) ||
      !ports.every((p) => PORT.test(p))
    ) {
      throw new Error(`Step ${JSON.stringify(id)} cannot be written to a recipe.`);
    }
    if (!SEMVER.test(event.engineVersion)) throw new Error(`Step ${id} has no usable engine version.`);
    const existingVersion = engineVersions.get(event.engine);
    if (existingVersion !== undefined && existingVersion !== event.engineVersion) {
      throw new Error(`Engine ${event.engine} has conflicting versions (${existingVersion} vs ${event.engineVersion}).`);
    }
    engineVersions.set(event.engine, event.engineVersion);
    for (const ref of Object.values(event.inputs)) {
      const refParts = ref.split('.');
      if (refParts.length !== 2) {
        throw new Error(`Step ${id} uses invalid input reference ${ref}.`);
      }
      const [source = '', port = ''] = refParts;
      if (source === 'inputs' && PORT.test(port)) continue;
      if (!byId.has(source) || !Object.hasOwn(byId.get(source)!.event.outputs, port)) {
        throw new Error(`Step ${id} uses ${ref}, which never ran.`);
      }
      step.after.push(source);
    }
  }
  const ordered: RecipeStep[] = [];
  const visit = (id: string, trail: readonly string[]) => {
    const step = byId.get(id)!;
    if (trail.includes(id)) throw new Error(`Step ${id} depends on itself.`);
    if (ordered.includes(step)) return;
    step.after.forEach((parent) => visit(parent, [...trail, id]));
    ordered.push(step);
  };
  for (const id of byId.keys()) visit(id, []);
  return ordered;
}

// ---- Methods ----------------------------------------------------------------------------------------

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function calibrationSentences(items: readonly RunSampleItem[]): string[] {
  const images = items.filter((i) => i.calibration !== null);
  if (images.length === 0) return [];
  const scales = new Map<string, number>();
  let refused = 0;
  for (const { calibration } of images) {
    const { status, umPerPx } = resolveCalibration(calibration?.status, calibration?.umPerPx);
    if (umPerPx === null) refused += 1;
    else {
      const scale = `${umPerPx} µm/px (um_per_px, ${status}`;
      scales.set(scale, (scales.get(scale) ?? 0) + 1);
    }
  }
  const sentences: string[] = [];
  if (scales.size > 0) {
    sentences.push(`Spatial calibration was ${[...scales].map(([k, n]) => `${k}, ${plural(n, 'image')})`).join(' and ')}.`);
  }
  if (refused > 0) {
    sentences.push(
      `${plural(refused, 'image')} had no usable scale (calibration refused), so no lengths or areas in physical units are reported for ${refused === 1 ? 'it' : 'them'}.`,
    );
  }
  return sentences;
}

function designSentence(run: HubRun): string {
  const units = countUnits(run);
  if (!run.design || !units) return 'The study design has not been confirmed, so n is not stated.';
  const { experimentalUnit, unitVsCondition } = run.design;
  const groups = isBlinded(run) ? '' : `; ${units.byCondition.map((c) => `${c.condition}: n = ${c.n}`).join(', ')}`;
  return `The experimental unit was the ${experimentalUnit} (n = ${units.total}${groups}), ${unitVsCondition} ${
    unitVsCondition === 'nested' ? 'within' : 'with'
  } condition. Repeated measurements of one ${experimentalUnit} do not add to n.`;
}

/** Built only from ledger events with status `executed`. Refused and failed attempts never appear. */
export function generateMethodsParagraph(run: HubRun): string {
  if (executedEvents(run).length === 0) return 'No analysis has run yet, so there is nothing to report.';
  const sentences = recipeSteps(run).map(({ event, runs }) => {
    const params = Object.entries(event.params).map(([k, v]) => `${k} = ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    const detail = [`${studioName(event.engine)} ${event.engineVersion}`, ...params].join('; ');
    const repeat = runs > 1 ? ` This step was run ${runs} times; the settings of the last run are given.` : '';
    return `${event.description.replace(/\.\s*$/, '')} (${detail}).${repeat}`;
  });
  sentences.push(...calibrationSentences(run.items));

  if (run.qcComplete) {
    sentences.push('Quality control was completed with condition labels hidden.');
    const excluded = run.items.filter((i) => i.decision === 'rejected');
    if (excluded.length > 0) {
      sentences.push(
        `${plural(excluded.length, 'sample')} ${excluded.length === 1 ? 'was' : 'were'} excluded (${excluded
          .map((i) => i.decisionReason ?? 'no reason recorded')
          .join('; ')}).`,
      );
    }
  }
  const edited = run.items.filter((i) => i.manualOverride).length;
  if (edited > 0) sentences.push(`Settings were adjusted by hand for ${edited} of ${run.items.length} samples.`);
  const late = new Set(executedEvents(run).filter((e) => e.studyState === 'UNBLINDED').map((e) => e.stepId)).size;
  if (late > 0) sentences.push(`${plural(late, 'step')} ran after unblinding.`);
  sentences.push(designSentence(run));
  sentences.push('Categorical colours follow the Okabe-Ito palette (okabe-ito).');
  return sentences.join(' ');
}

/** Things the reader must know before using the Methods text or the recipe. */
export function recipeWarnings(run: HubRun): string[] {
  const warnings: string[] = [];
  if (!run.qcComplete) warnings.push('QC is not finished. This is a draft.');
  if (!isDesignConfirmed(run)) warnings.push('The study design is not confirmed, so n is left out.');
  const edited = run.items.filter((i) => i.manualOverride).length;
  if (edited > 0) warnings.push(`${plural(edited, 'sample')} with hand-edited settings. The recipe does not carry those edits.`);
  const pending = run.items.filter((i) => i.recomputePending).length;
  if (pending > 0) warnings.push(`${plural(pending, 'sample')} still waiting for new results.`);
  return warnings;
}

// ---- osi.yaml ---------------------------------------------------------------------------------------

/** Quoted strings and unambiguous numbers: the `osi.yaml` parser refuses `1e-7` and bare `NO`. */
function yamlValue(value: unknown): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('A setting is not a finite number.');
    const [mantissa = '', exponent] = String(value).split('e');
    if (exponent === undefined) return mantissa;
    return `${mantissa.includes('.') ? mantissa : `${mantissa}.0`}e${/^[+-]/.test(exponent) ? exponent : `+${exponent}`}`;
  }
  if (Array.isArray(value)) return `[${value.map(yamlValue).join(', ')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    return entries.length === 0 ? '{}' : `{ ${entries.map(([k, v]) => `${JSON.stringify(k)}: ${yamlValue(v)}`).join(', ')} }`;
  }
  return JSON.stringify(value ?? null);
}

const refsPath = (run: HubRun) => `Raw/${run.runId}/osi-refs.json`;

export function generateOsiYaml(run: HubRun): string {
  if (!STEP_ID.test(run.runId)) throw new Error('This run ID cannot be used in a recipe.');
  const steps = recipeSteps(run);
  const engines = Object.fromEntries(steps.map(({ event }) => [event.engine, event.engineVersion]));
  const inputNames = new Set<string>();
  const used = new Set<string>();
  for (const { event } of steps) {
    for (const ref of Object.values(event.inputs)) {
      if (ref.startsWith('inputs.')) inputNames.add(ref.slice('inputs.'.length));
      else used.add(ref);
    }
  }
  const type = run.items.some((i) => i.calibration !== null) ? 'osi.image/1' : 'osi.file/1';
  const lines = ['osi: 1', `project: ${yamlValue({ id: run.runId, title: run.title || run.runId })}`, `engines: ${yamlValue(engines)}`];
  lines.push(inputNames.size > 0 ? 'inputs:' : 'inputs: {}');
  for (const name of inputNames) lines.push(`  ${yamlValue(name)}: ${yamlValue({ type, refs: refsPath(run) })}`);
  lines.push('steps:');
  for (const { event } of steps) {
    // The parser refuses a name that is both a bound input and a fixed setting.
    const fixed = Object.fromEntries(Object.entries(event.params).filter(([k]) => !Object.hasOwn(event.inputs, k)));
    lines.push(`  - id: ${yamlValue(event.stepId)}`, `    op: ${yamlValue(event.op)}`);
    if (event.foreach) lines.push(`    foreach: ${yamlValue(event.foreach)}`);
    lines.push(`    in: ${yamlValue(event.inputs)}`);
    if (Object.keys(fixed).length > 0) lines.push(`    with: ${yamlValue(fixed)}`);
    lines.push(`    out: ${yamlValue(event.outputs)}`);
  }
  const outputs = steps
    .flatMap(({ event }) => Object.keys(event.outputs).map((port) => `${event.stepId}.${port}`))
    .filter((ref) => !used.has(ref));
  lines.push(`outputs: ${yamlValue(outputs)}`);
  return `${lines.join('\n')}\n`;
}

/** Throws when the run has no recipe, so a command is never shown for a file that cannot exist. */
export function generateCliCommand(run: HubRun): string {
  recipeSteps(run);
  return 'openscienceinfra recipe run osi.yaml --offline --locked';
}

// ---- Share packages ---------------------------------------------------------------------------------

export type ShareAudience = 'colleague_hub' | 'compbio_collaborator' | 'cluster_slurm';

export interface ShareOptions {
  /** Off by default. Raw files leave this computer only when the user turns this on. */
  includeRawData?: boolean;
  slurm?: {
    /** `HH:MM:SS` or `D-HH:MM:SS`. */
    time?: string;
    /** For example `32G`. */
    mem?: string;
    cpus?: number;
    /** Soft node preference. `null` leaves it out, for clusters without that feature. */
    prefer?: string | null;
    partition?: string;
  };
}

export interface SharePackage {
  audience: ShareAudience;
  fileName: string;
  /** Package path to text contents. */
  files: Record<string, string>;
  /** Raw files the host must copy in. Empty unless raw data was requested. */
  rawFiles: Array<{ sourcePath: string; packagePath: string; sizeBytes: number; clinical: boolean }>;
  includesRawData: boolean;
  warnings: string[];
}

const SAFE_PACKAGE_EXT_RE = /^[a-z0-9]{1,16}(?:\.[a-z0-9]{1,16})?$/i;

/** Strict Vault-relative path check: blocks `/abs`, `C:\`, `..`, `\`, URI schemes, control chars, and hidden `.` segments. */
export function isSafeVaultRelativePath(candidate: string): boolean {
  if (!candidate || candidate.length > 1024) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\\]/.test(candidate)) {
    return false;
  }
  if (candidate.startsWith('/') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(candidate)) {
    return false;
  }
  const parts = candidate.split('/');
  if (parts.length === 0) return false;
  return parts.every(
    (seg) =>
      seg.length > 0 &&
      seg.length <= 255 &&
      seg !== '.' &&
      seg !== '..' &&
      !seg.startsWith('.') &&
      seg.trim() === seg,
  );
}

/** Opaque name: a file name can hold a patient ID or give away the condition. */
function packagePath(run: HubRun, item: RunSampleItem): string {
  if (!isValidId(item.sampleId)) throw new Error('Sample ID is not safe for package export.');
  const candidates = extensionCandidates(item.fileName);
  const rawExt = candidates[candidates.length - 1];
  const extension = rawExt && SAFE_PACKAGE_EXT_RE.test(rawExt) ? rawExt.toLowerCase() : undefined;
  return `Raw/${run.runId}/${item.sampleId}${extension ? `.${extension}` : ''}`;
}

/** While blinded, conditions leave as `Group 1`, `Group 2`, in an order that carries no meaning. */
function shareableDesign(run: HubRun, design: DesignSchemaV1): DesignSchemaV1 {
  if (!isBlinded(run)) return design;
  const names = seededShuffle([...new Set(design.samples.map((s) => s.condition))].sort(), run.blindSeed);
  return {
    ...design,
    // Roles such as control_baseline would give the groups away.
    samples: design.samples.map((s) => ({
      ...s,
      condition: `Group ${names.indexOf(s.condition) + 1}`,
      role: s.role.startsWith('control_') ? 'test' : s.role,
    })),
  };
}

const bashHeader = (run: HubRun) => `# Written by OpenScienceInfra Hub. Project: ${run.runId}\nset -euo pipefail\n`;

/** Stops when `osi.yaml` was edited after export, because the scripts only name steps. */
const bashGuard = (yaml: string) => `OSI="\${OSI_BIN:-openscienceinfra}"
export OSI_VAULT_ROOT="$PWD"
if command -v sha256sum >/dev/null; then sum=$(sha256sum osi.yaml); else sum=$(shasum -a 256 osi.yaml); fi
if [ "\${sum%% *}" != "${sha256Hex(yaml)}" ]; then
  echo "osi.yaml changed after this script was exported. Export it again." >&2
  exit 1
fi
`;

function slurmFiles(run: HubRun, yaml: string, options: ShareOptions['slurm'] = {}): Record<string, string> {
  const { time = '90:00:00', mem = '32G', cpus = 4, prefer = 'v6', partition } = options;
  if (!/^(\d+-)?\d{1,3}:[0-5]\d:[0-5]\d$/.test(time)) throw new Error('Write the time limit as HH:MM:SS or D-HH:MM:SS.');
  if (!/^[1-9]\d*[MGT]$/.test(mem)) throw new Error('Write the memory as a number with M, G or T, for example 32G.');
  if (!Number.isInteger(cpus) || cpus < 1) throw new Error('CPUs must be a whole number.');
  for (const name of [prefer, partition]) {
    if (name && !/^[A-Za-z0-9_-]+$/.test(name)) throw new Error('Node feature and partition names use letters and numbers only.');
  }
  const files: Record<string, string> = {};
  const jobs = new Map<string, number>();
  let submit = `#!/usr/bin/env bash\n${bashHeader(run)}cd -P "$(dirname "$0")/.."\n${bashGuard(yaml)}"$OSI" recipe check osi.yaml --locked\nmkdir -p .osi/logs\n`;
  for (const { event, after } of recipeSteps(run)) {
    const job = jobs.size + 1;
    const file = `compiled/${String(job).padStart(2, '0')}-${event.stepId}.sbatch`;
    const parents = [...new Set(after)].map((id) => `:\${job_${jobs.get(id)}%%;*}`).join('');
    submit += `job_${job}=$(sbatch --parsable${parents ? ` --dependency="afterok${parents}" --kill-on-invalid-dep=yes` : ''} ${file})\n`;
    submit += `echo "${event.stepId}: job \${job_${job}%%;*}"\n`;
    files[file] = [
      '#!/usr/bin/env bash',
      `#SBATCH --job-name=osi-${event.stepId}`,
      ...(partition ? [`#SBATCH --partition=${partition}`] : []),
      ...(prefer ? [`#SBATCH --prefer=${prefer}`] : []),
      `#SBATCH --time=${time}`,
      `#SBATCH --mem=${mem}`,
      `#SBATCH --cpus-per-task=${cpus}`,
      '#SBATCH --output=.osi/logs/%x-%j.log',
      // sbatch runs a copy of this file, so $0 does not point at the project.
      `${bashHeader(run)}cd -P "\${SLURM_SUBMIT_DIR:?Submit with compiled/submit.sh}"`,
      `${bashGuard(yaml)}exec "$OSI" recipe run osi.yaml --offline --locked --step=${event.stepId}${event.foreach ? ' --shard=0/1' : ''}`,
      '',
    ].join('\n');
    jobs.set(event.stepId, job);
  }
  files['compiled/submit.sh'] = submit;
  return files;
}

const AUDIENCE_STEPS: Record<ShareAudience, readonly string[]> = {
  colleague_hub: [
    'Unzip this into a project folder in your OSI Vault (~/OSI-Vault/<project>/).',
    'Put the raw files at the paths below, if they are not included.',
    'Run: openscienceinfra recipe run osi.yaml --offline --locked',
  ],
  compbio_collaborator: [
    'Install the openscienceinfra CLI and the engine versions pinned in osi.yaml.',
    'Put the raw files at the paths below, if they are not included.',
    'Run: bash compiled/run.sh',
  ],
  cluster_slurm: [
    'Copy this folder to the cluster and put the raw files at the paths below.',
    'Check the #SBATCH lines in compiled/*.sbatch, then run: bash compiled/submit.sh',
    'When the jobs finish, copy the output folder back and run: openscienceinfra recipe pull <folder>',
    'Open the pulled contact-sheet.json in the Hub under "Pull cluster outputs".',
  ],
};

export function buildSharePackage(run: HubRun, audience: ShareAudience, options: ShareOptions = {}): SharePackage {
  const includesRawData = options.includeRawData === true;
  const yaml = generateOsiYaml(run);
  const blinded = isBlinded(run);
  const clinical = run.clinicalStrictOffline || run.items.some((i) => i.clinical);
  const warnings = recipeWarnings(run);
  if (blinded && run.design) warnings.push('The run is still blinded. Conditions are written as Group 1, Group 2.');
  if (clinical) {
    warnings.push(
      includesRawData
        ? 'This package includes clinical files. They can identify a patient. Check that you may share them.'
        : 'This run uses clinical files. They are not in the package, and their names are replaced.',
    );
  }

  const files: Record<string, string> = {
    'osi.yaml': yaml,
    'METHODS.md': `# Methods (draft)\n\n${generateMethodsParagraph(run)}\n`,
    [refsPath(run)]: `${JSON.stringify(
      {
        schema: 'osi.refs/1',
        refs: run.items.map((item) => ({
          source: { root: 'project', path: packagePath(run, item) },
          sizeBytes: item.sizeBytes,
          localCopy: includesRawData ? packagePath(run, item) : null,
          sha256: item.sha256,
          state: 'pending',
        })),
      },
      null,
      2,
    )}\n`,
  };
  if (run.design) files['design.json'] = `${JSON.stringify(shareableDesign(run, run.design), null, 2)}\n`;
  if (audience === 'cluster_slurm') Object.assign(files, slurmFiles(run, yaml, options.slurm));
  if (audience === 'compbio_collaborator') {
    const steps = recipeSteps(run).map(
      ({ event }) =>
        `"$OSI" recipe run osi.yaml --offline --locked --step=${event.stepId}${event.foreach ? ' --shard=0/1' : ''}\n`,
    );
    files['compiled/run.sh'] =
      `#!/usr/bin/env bash\n${bashHeader(run)}cd -P "$(dirname "$0")/.."\n${bashGuard(yaml)}${steps.join('')}`;
  }
  const showNames = !blinded && !clinical && run.privacyTier !== 'strict_offline';
  // eslint-disable-next-line no-control-regex
  const safeReadmeTitle = (run.title || run.runId).replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim() || run.runId;
  if (includesRawData) {
    for (const item of run.items) {
      if (!isSafeVaultRelativePath(item.path)) {
        throw new Error(`Raw file path for ${item.sampleId} is outside the Vault and cannot be packaged.`);
      }
    }
  }
  files['README.md'] = [
    `# ${safeReadmeTitle}`,
    '',
    ...AUDIENCE_STEPS[audience].map((step, i) => `${i + 1}. ${step}`),
    '',
    `Raw data included: ${includesRawData ? 'yes' : 'no'}.`,
    ...warnings.map((w) => `- ${w}`),
    ...(showNames ? [] : ['- Original file names are hidden. Match raw files by SHA-256, or ask the sender.']),
    '',
    '| Path | Original name | SHA-256 |',
    '|---|---|---|',
    ...run.items.map(
      (i) => `| ${packagePath(run, i)} | ${showNames ? i.fileName.replace(/[|\r\n]/g, ' ') : 'hidden'} | ${i.sha256 ?? 'not computed'} |`,
    ),
    '',
  ].join('\n');

  return {
    audience,
    fileName: `${run.runId}-${audience.replace(/_/g, '-')}.zip`,
    files,
    rawFiles: includesRawData
      ? run.items.map((i) => ({ sourcePath: i.path, packagePath: packagePath(run, i), sizeBytes: i.sizeBytes, clinical: i.clinical }))
      : [],
    includesRawData,
    warnings,
  };
}

/** Uncompressed ZIP of the package's text files. `.sh` files are marked executable. */
export function zipTextFiles(files: Readonly<Record<string, string>>): Uint8Array<ArrayBuffer> {
  const entries = Object.entries(files);
  if (entries.length > 0xffff) {
    throw new Error('Too many files for standard ZIP archive (65535 max).');
  }
  const encoder = new TextEncoder();
  const u16 = (n: number) => [n & 255, (n >>> 8) & 255];
  const u32 = (n: number) => [...u16(n & 0xffff), ...u16(n >>> 16)];
  const crc32 = (data: Uint8Array) => {
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let k = 0; k < 8; k += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunks: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const [path, text] of entries) {
    const name = encoder.encode(path);
    if (name.length > 0xffff) {
      throw new Error(`ZIP entry path is too long: ${path}`);
    }
    const data = encoder.encode(text);
    // UTF-8 names, stored, fixed date 2026-01-01.
    const common = [...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x5c21), ...u32(crc32(data)), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0)];
    const mode = (path.endsWith('.sh') ? 0o100755 : 0o100644) * 65536;
    chunks.push(Uint8Array.from([...u32(0x04034b50), ...common]), name, data);
    directory.push(Uint8Array.from([...u32(0x02014b50), ...u16((3 << 8) | 20), ...common, ...u16(0), ...u16(0), ...u16(0), ...u32(mode), ...u32(offset)]), name);
    offset += 30 + name.length + data.length;
  }
  const directorySize = directory.reduce((n, c) => n + c.length, 0);
  const end = Uint8Array.from([...u32(0x06054b50), ...u32(0), ...u16(entries.length), ...u16(entries.length), ...u32(directorySize), ...u32(offset), ...u16(0)]);
  const out = new Uint8Array(offset + directorySize + end.length);
  let at = 0;
  for (const chunk of [...chunks, ...directory, end]) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

// ---- Pulled cluster outputs -------------------------------------------------------------------------

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const rows = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : []);

const MAX_PULL_CHARS = 10 * 1024 * 1024;
const MAX_PULL_ITEMS = 10_000;
const MAX_PULL_METRICS_PER_ITEM = 256;
const MAX_PULL_FLAGS_PER_ITEM = 128;
const MAX_PULL_LEDGER_EVENTS = 10_000;
/** Raster data only. A remote URL would tell its server that the run was opened. */
const SAFE_THUMBNAIL = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

function pulledParams(value: unknown): Record<string, ParamValue> {
  const out: Record<string, ParamValue> = {};
  if (!isObject(value)) return out;
  for (const [key, v] of Object.entries(value)) {
    if (
      PORT.test(key) &&
      key !== '__proto__' &&
      key !== 'constructor' &&
      key !== 'prototype' &&
      ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'string')
    ) {
      out[key] = v;
    }
  }
  return out;
}

/** Files whose lengths and areas mean nothing without a scale. The CLI has the same list for its own sheets. */
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'tif', 'tiff', 'png', 'jpg', 'jpeg', 'svs', 'scn', 'ndpi', 'mrxs', 'qptiff', 'dcm', 'heic', 'heif', 'dng', 'ome', 'czi', 'nd2', 'lif',
  // Also opened by Pixelogy.
  'btf', 'gel', 'gif', 'lsm', 'oib', 'oir', 'vsi', 'webp', 'zarr',
]);
const NOT_AN_IMAGE: readonly DropKind[] = ['cytometry', 'plasmid', 'table', 'chemistry'];

/** Decided for each file by its own name. In a run from an imaging studio, an unknown type counts as an image. */
function isPulledImage(names: readonly string[], fromImagingStudio: boolean): boolean {
  if (names.some((name) => extensionCandidates(name).some((e) => IMAGE_EXTENSIONS.has(e)))) return true;
  return fromImagingStudio && !inspectDroppedFiles(names.map((name) => ({ name }))).files.some((f) => NOT_AN_IMAGE.includes(f.kind));
}

function sanitizePulledFileName(raw: string, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\\/]+/g, '_')
    .trim()
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned || /^[._]+$/.test(cleaned)) return fallback;
  return cleaned.slice(0, 180);
}

function pathContainsHiddenOrTraversalSegment(rawPath: string): boolean {
  return rawPath
    .replace(/\\/g, '/')
    .split('/')
    .some((seg) => seg === '..' || (seg.length > 1 && seg.startsWith('.')));
}

function pulledItem(raw: Json, index: number, runId: string, fromImagingStudio: boolean): RunSampleItem {
  const fallbackId = `S${String(index + 1).padStart(2, '0')}`;
  const sampleId = raw.sampleId === undefined ? fallbackId : raw.sampleId;
  if (!isValidId(sampleId)) throw new Error(`Item ${index + 1} has an invalid sampleId.`);
  // `item-001` is a position, not an ID: every pull would file its reviews in the same folder.
  const positional = typeof raw.artifactId === 'string' && /^item-\d+$/.test(raw.artifactId);
  const artifactId = raw.artifactId === undefined || positional ? `${runId}_${sampleId}` : raw.artifactId;
  // This becomes a folder name under Reviews/.
  if (typeof artifactId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(artifactId)) {
    throw new Error(`Item ${index + 1} has an invalid artifactId.`);
  }
  const source = isObject(raw.source) ? raw.source : {};
  const rawCandidatePath = text(raw.path) || text(raw.localCopy) || text(source.path);
  const explicitName = text(raw.fileName) || text(raw.name);
  const derivedBase =
    !explicitName && rawCandidatePath && !pathContainsHiddenOrTraversalSegment(rawCandidatePath)
      ? (rawCandidatePath.replace(/\\/g, '/').split('/').pop() ?? '')
      : '';
  const fileName = sanitizePulledFileName(explicitName || derivedBase, sampleId);
  // Strictly confine `item.path` inside Vault-relative paths (rejecting `/etc/passwd`, `~/.ssh/id_rsa`, `../`, `C:\`).
  const path =
    rawCandidatePath && isSafeVaultRelativePath(rawCandidatePath)
      ? rawCandidatePath
      : `Raw/${runId}/${fileName}`;
  const scale = isObject(raw.calibration) ? raw.calibration : null;
  const calibration =
    scale || isPulledImage([fileName, path], fromImagingStudio) ? resolveCalibration(scale?.status, scale?.umPerPx) : null;
  const rawMetrics = rows(raw.metrics);
  if (rawMetrics.length > MAX_PULL_METRICS_PER_ITEM) {
    throw new Error(`Item ${index + 1} exceeds the maximum metric count (${MAX_PULL_METRICS_PER_ITEM}).`);
  }
  const rawFlags = rows(raw.flags);
  if (rawFlags.length > MAX_PULL_FLAGS_PER_ITEM) {
    throw new Error(`Item ${index + 1} exceeds the maximum QC flag count (${MAX_PULL_FLAGS_PER_ITEM}).`);
  }
  const metrics = rawMetrics.map((m): SampleMetric => ({
    key: text(m.key, 'value'),
    label: text(m.label) || text(m.key, 'Value'),
    value: typeof m.value === 'number' && Number.isFinite(m.value) ? m.value : null,
    unit: text(m.unit),
    // On an image, a length or area unit needs a scale even when the file does not say so.
    requiresCalibration: m.requiresCalibration === true || ((calibration !== null || fromImagingStudio) && needsScale(text(m.unit))),
  }));
  const thumbnail = text(raw.thumbnailDataUrl);
  const clinical = [fileName, path].some((name) => extensionCandidates(name).some((e) => CLINICAL_EXTENSIONS.includes(e)));
  const normSha = text(raw.sha256).trim().toLowerCase();
  return {
    sampleId,
    artifactId,
    fileName,
    path,
    sizeBytes: typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes) && raw.sizeBytes >= 0 ? raw.sizeBytes : 0,
    sha256: /^[0-9a-f]{64}$/.test(normSha) ? normSha : null,
    clinical,
    calibration,
    metrics,
    flags: rawFlags.map((f) => makeFlag(text(f.code, 'unknown_flag'), text(f.message), f.category)),
    params: pulledParams(raw.params),
    manualOverride: raw.manualOverride === true,
    // Decisions are made here, by a person. A file cannot accept or exclude a sample.
    decision: 'pending',
    decisionReason: null,
    recomputePending: false,
    thumbnailDataUrl: SAFE_THUMBNAIL.test(thumbnail) ? thumbnail : null,
  };
}

function pulledDesign(value: unknown): DesignSchemaV1 | null {
  if (!isObject(value) || value.schemaVersion !== 'design.v1') return null;
  const roles = ['test', 'control_baseline', 'control_treatment', 'fmo', 'unstained', 'qc_anchor', 'excluded'] as const;
  return {
    schemaVersion: 'design.v1',
    experimentalUnit: text(value.experimentalUnit, 'sample'),
    unitVsCondition: value.unitVsCondition === 'crossed' ? 'crossed' : 'nested',
    // Only a person using this Hub can confirm a design, so a pulled one must be confirmed again.
    source: 'inferred_from_filename',
    samples: rows(value.samples).map((s) => ({
      sampleId: text(s.sampleId),
      unitId: text(s.unitId),
      condition: text(s.condition),
      role: roles.find((r) => r === s.role) ?? 'test',
    })),
  };
}

function pulledEvents(value: unknown): LedgerEvent[] {
  const states = ['EXPLORATORY', 'LOCKED', 'UNBLINDED'] as const;
  const strings = (v: unknown) =>
    Object.fromEntries(
      Object.entries(isObject(v) ? v : {}).filter(
        (e): e is [string, string] =>
          e[0] !== '__proto__' && e[0] !== 'constructor' && e[0] !== 'prototype' && typeof e[1] === 'string',
      ),
    );
  const eventRows = rows(value);
  if (eventRows.length > MAX_PULL_LEDGER_EVENTS) {
    throw new Error(`Manifest exceeds maximum ledger event count (${MAX_PULL_LEDGER_EVENTS}).`);
  }
  return eventRows.map((e, i) => {
    const rawStatusStr = typeof e.status === 'string' ? e.status : undefined;
    // The CLI ledger says ok / flagged / refused / error. Anything unclear did not run.
    const normalizedStatus: LedgerEvent['status'] =
      rawStatusStr === 'executed' || rawStatusStr === 'ok' || rawStatusStr === 'flagged'
        ? 'executed'
        : rawStatusStr === 'refused'
          ? 'refused'
          : 'failed';
    return {
      seq: typeof e.seq === 'number' ? e.seq : i + 1,
      timestampIso: text(e.timestampIso),
      stepId: text(e.stepId),
      op: text(e.op),
      engine: text(e.engine),
      engineVersion: text(e.engineVersion),
      status: normalizedStatus,
      ...(rawStatusStr !== undefined && rawStatusStr !== normalizedStatus ? { rawStatus: rawStatusStr } : {}),
      studyState: states.find((s) => s === e.studyState) ?? 'EXPLORATORY',
      description: text(e.description) || `${text(e.op, 'A step')} was run`,
      params: isObject(e.params) ? e.params : {},
      inputs: strings(e.inputs),
      outputs: strings(e.outputs),
      ...(typeof e.foreach === 'string' ? { foreach: e.foreach } : {}),
      ...(typeof e.prevHash === 'string' ? { prevHash: e.prevHash } : {}),
      ...(typeof e.entryHash === 'string' ? { entryHash: e.entryHash } : {}),
    };
  });
}

/**
 * Reads `contact-sheet.json` (`osi.contact-sheet/1`) or `osi-refs.json` (`osi.refs/1`) from
 * `openscienceinfra recipe pull`. The run always opens blinded with every sample undecided.
 */
export function parseOsiPullManifest(jsonText: string): HubRun {
  if (jsonText.length > MAX_PULL_CHARS) throw new Error('This file is too large to be a contact sheet.');
  let doc: unknown;
  try {
    doc = JSON.parse(jsonText);
  } catch {
    throw new Error('This is not valid JSON. Use contact-sheet.json or osi-refs.json.');
  }
  const schemaId = isObject(doc) ? (doc.schema ?? doc.schemaVersion) : null;
  if (!isObject(doc) || (schemaId !== 'osi.contact-sheet/1' && schemaId !== 'osi.refs/1')) {
    throw new Error('This is not a contact-sheet.json or osi-refs.json file.');
  }
  // The CLI writes `refs`; the Hub's batch import writes `files`.
  const list = rows(schemaId === 'osi.contact-sheet/1' ? doc.items : (doc.refs ?? doc.files));
  if (list.length === 0) throw new Error('This file lists no samples.');
  if (list.length > MAX_PULL_ITEMS) {
    throw new Error(`This manifest lists too many samples (${MAX_PULL_ITEMS} max).`);
  }

  const runId = STEP_ID.test(text(doc.runId)) ? text(doc.runId) : `run_pulled_${sha256Hex(jsonText).slice(0, 12)}`;
  const firstName = text(list[0]!.fileName) || text(list[0]!.name) || text(list[0]!.path);
  const statedSlug = /^[a-z0-9-]{1,64}$/.test(text(doc.studioSlug)) ? text(doc.studioSlug) : null;
  const slug = statedSlug ?? inspectDroppedFiles([{ name: firstName }]).files[0]?.studioSlug ?? 'pixelogy';
  // A guess from the first file says nothing about the others, so only a stated studio counts.
  const fromImagingStudio = statedSlug === 'pixelogy' || statedSlug === 'cytocount';
  const items = list.map((raw, i) => pulledItem(raw, i, runId, fromImagingStudio));
  if (new Set(items.map((i) => i.sampleId)).size < items.length || new Set(items.map((i) => i.artifactId)).size < items.length) {
    throw new Error('Two samples share an ID.');
  }
  const clinical = items.some((i) => i.clinical);
  return {
    runId,
    title: text(doc.title) || `Pulled outputs, ${plural(items.length, 'sample')}`,
    studioSlug: slug,
    source: 'pulled',
    createdAtIso: Number.isNaN(Date.parse(text(doc.createdAtIso))) ? new Date().toISOString() : text(doc.createdAtIso),
    studyState: 'EXPLORATORY',
    privacyTier: clinical || doc.privacyTier === 'strict_offline' ? 'strict_offline' : 'summary_only',
    clinicalStrictOffline: clinical,
    blinded: true,
    blindSeed: seedFrom(runId),
    referenceChecked: false,
    spotCheckIds: null,
    confirmedSpotCheckIds: [],
    qcComplete: false,
    items,
    design: pulledDesign(doc.design),
    ledgerEvents: pulledEvents(doc.ledgerEvents),
    reviews: [],
    palette: 'okabe-ito',
  };
}

// ---- Chat round trip --------------------------------------------------------------------------------

const cell = (value: string) => value.replace(/[|\r\n]+/g, ' ').trim();

/**
 * Numbers for a browser chat. Built from an allowlist: no pixels, file names, paths, run title or free text,
 * and no conditions while blinded. Throws for strict-offline runs, where nothing may leave.
 */
export function buildChatSummary(run: HubRun): string {
  if (run.privacyTier === 'strict_offline' || run.clinicalStrictOffline) {
    throw new Error('This run is strictly offline. Nothing from it can be copied to a chat.');
  }
  const samples = blindedSamples(run);
  const blinded = isBlinded(run);
  const metrics = new Map<string, SampleMetric>();
  for (const { item } of samples) for (const m of item.metrics) metrics.set(m.key, m);
  const params = [...new Set(samples.flatMap(({ item }) => Object.keys(item.params).filter((k) => typeof item.params[k] === 'number')))];
  const header = [
    'Sample',
    ...(blinded ? [] : ['Condition']),
    ...[...metrics.values()].map((m) => m.label),
    ...params.map((p) => `Setting: ${p}`),
    'QC flags',
  ];
  const body = samples.map(({ item, label }) => [
    label,
    ...(blinded ? [] : [visibleCondition(run, item.sampleId) ?? '']),
    ...[...metrics.keys()].map((key) => {
      const metric = item.metrics.find((m) => m.key === key);
      // `text` is free text from a tool, so it stays here.
      return metric ? metricText(item, { ...metric, text: undefined }) : 'Not measured';
    }),
    ...params.map((p) => String(item.params[p] ?? '')),
    item.flags.map((f) => `${qcCodeLabel(f.code)} (${f.category === 'technical' ? 'technical' : 'biological'})`).join(', ') || 'none',
  ]);
  const { decided, total } = qcProgress(run);
  const table = [header, header.map(() => '---'), ...body].map((r) => `| ${r.map(cell).join(' | ')} |`);
  return [
    `Run summary from ${studioName(run.studioSlug)}. Numbers only: no images, file names or raw data.`,
    `QC: ${decided} of ${total} samples decided. Condition labels: ${blinded ? 'hidden' : 'shown'}.`,
    '',
    ...table,
    '',
    'Suggest one next step. Unusual biology is not a reason to exclude a sample.',
    'End your answer with one JSON block in this form:',
    '```json',
    JSON.stringify({
      osi_suggestion: 1,
      action: 'change_settings',
      sample: samples[0]?.label ?? 'Sample #01',
      params: params.length > 0 ? { [params[0]!]: samples[0]?.item.params[params[0]!] ?? 0 } : {},
      scope: 'only_this',
      reason: 'Why this helps',
    }),
    '```',
    'action is change_settings, review_sample or note. scope is only_this, flagged_same_reason or all_unedited.',
  ].join('\n');
}

export type AiSuggestion =
  | {
      kind: 'change_settings';
      sampleId: string;
      sampleLabel: string;
      params: Record<string, ParamValue>;
      scope: ReapplyScope;
      reason: string;
      /** What would change, from the same preview the contact sheet uses. */
      impact: string;
    }
  | { kind: 'review_sample'; sampleId: string; sampleLabel: string; reason: string }
  | { kind: 'note'; reason: string };

/** Turns pasted text into a card for a person to act on. It never changes the run, and cannot exclude a sample. */
export function parseAiSuggestion(pasted: string, run: HubRun): AiSuggestion {
  const trimmed = pasted.trim();
  if (!trimmed) throw new Error('Paste the AI answer first.');
  const blocks = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1] ?? '');
  const start = trimmed.indexOf('{');
  if (start >= 0) blocks.push(trimmed.slice(start, trimmed.lastIndexOf('}') + 1));
  let doc: Json | null = null;
  for (const block of blocks) {
    try {
      const parsed: unknown = JSON.parse(block);
      if (isObject(parsed) && parsed.osi_suggestion === 1) doc = parsed;
    } catch {
      // Not the suggestion block.
    }
    if (doc) break;
  }
  if (!doc) return { kind: 'note', reason: trimmed.slice(0, 2000) };

  const reason = text(doc.reason).slice(0, 2000) || 'No reason given.';
  if (doc.action === 'note') return { kind: 'note', reason };
  if (doc.action !== 'change_settings' && doc.action !== 'review_sample') {
    throw new Error('The suggestion asks for something the Hub does not allow from a chat.');
  }
  const wanted = text(doc.sample).trim().toLowerCase();
  const match = blindedSamples(run).find((s) => s.label.toLowerCase() === wanted);
  if (!match) throw new Error('The suggestion names a sample that is not in this run.');
  const target = { sampleId: match.item.sampleId, sampleLabel: match.label };
  if (doc.action === 'review_sample') return { kind: 'review_sample', ...target, reason };

  const current = findItem(run, target.sampleId).params;
  const params = pulledParams(doc.params);
  const names = Object.keys(params);
  if (names.length === 0) throw new Error('The suggestion has no settings to change.');
  for (const name of names) {
    if (!Object.hasOwn(current, name) || typeof current[name] !== typeof params[name]) {
      throw new Error(`"${name}" is not a setting of ${target.sampleLabel}, or its value has the wrong type.`);
    }
  }
  const scopes: readonly ReapplyScope[] = ['only_this', 'flagged_same_reason', 'all_unedited'];
  const scope = scopes.find((s) => s === doc.scope) ?? 'only_this';
  const preview = previewTemplateReapply(run, { sampleId: target.sampleId, params }, scope);
  return { kind: 'change_settings', ...target, params, scope, reason, impact: preview.summary };
}
