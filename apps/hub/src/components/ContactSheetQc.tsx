import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, Check, Copy, Dna, Download, Eye, EyeOff, Lock, RefreshCw, Ruler, ScrollText, TriangleAlert, Undo2, Wrench, X } from 'lucide-react';
import {
  OKABE_ITO,
  REAPPLY_SCOPES,
  acceptBlocker,
  hasMeasurements,
  applyReview,
  applyTemplateReapply,
  blindedSamples,
  buildContactSheetAudit,
  buildContactSheetAuditFileName,
  buildContactSheetAuditJson,
  buildReviewRecordV1,
  completeQc,
  confirmDesign,
  confirmSpotCheck,
  countUnits,
  drawSpotChecks,
  findItem,
  isBlinded,
  isDecided,
  isDesignConfirmed,
  markRecomputed,
  metricText,
  needsTriage,
  previewTemplateReapply,
  qcBlockers,
  qcCodeLabel,
  qcProgress,
  sampleLabel,
  sanitizeAuditText,
  seedFrom,
  seededRandom,
  studioName,
  unblindBlockers,
  unblindRun,
  visibleCondition,
  type BlindedSample,
  type CalibrationInfo,
  type ContactSheetAuditV1,
  type DesignSampleV1,
  type HubRun,
  type ParamValue,
  type QcFlag,
  type ReapplyScope,
  type ReviewDecision,
  type ReviewWrite,
  type RunSampleItem,
  type SampleOverride,
} from '../lib/runs';
import { isEditableTarget } from './CommandPalette';
import { StudyStateBadge } from './DropZoneHome';
import { useDialog } from './RecipeShareDrawer';

/** New results per sample, as returned by the engine after settings changed. */
export type RecomputeUpdates = NonNullable<Parameters<typeof markRecomputed>[2]>;

export interface ContactSheetQcProps {
  run: HubRun;
  onRunChange: (run: HubRun) => void;
  /** Must save `review.record` at `review.path` in the Vault. If it rejects, the decision is not applied. */
  onRecordReview: (review: ReviewWrite) => void | Promise<void>;
  /** Runs the engine again for these samples with the settings in `run`. */
  onRecompute?: (run: HubRun, sampleIds: string[]) => Promise<RecomputeUpdates>;
  /** Optional host hook for downloading/persisting `osi.contact-sheet-audit/1` canonical JSON. */
  onExportAudit?: (json: string, audit: ContactSheetAuditV1, fileName: string) => void | Promise<void>;
  onOpenRecipe?: (run: HubRun) => void;
  onClose?: () => void;
  /** Opens the fix dialog with these settings filled in, for example from an AI suggestion. A person still applies them. */
  initialFix?: SampleOverride | null;
}

type Step = 1 | 2 | 3 | 4;
const STEPS: ReadonlyArray<{ step: Step; label: string }> = [
  { step: 1, label: 'Reference Check' },
  { step: 2, label: 'Blinded Contact Sheet' },
  { step: 3, label: 'Flagged Triage' },
  { step: 4, label: '5 Spot Checks' },
];

const [ORANGE, SKY, GREEN, , , VERMILION, PURPLE] = OKABE_ITO;
const messageOf = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong.');
const settingName = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();
/** `Sample #07` to `07`. The file-order sample ID never reaches the page, because it can follow the groups. */
const cardNumber = (label: string) => label.replace(/\D/g, '');

const PRIMARY = 'press-scale inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-white px-4 text-[13.5px] font-semibold text-obsidian disabled:opacity-45';
const SECONDARY = 'press-scale inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-white/[0.14] bg-white/[0.04] px-3.5 text-[13px] font-semibold text-ink hover:border-white/30 disabled:opacity-45';

// ---- Sample drawing ---------------------------------------------------------------------------------

/** Example-data drawing: events with the CD69 gate, or cells with outlines. Never used for real samples. */
function ExampleDrawing({ item, large }: { item: RunSampleItem; large: boolean }) {
  const random = seededRandom(seedFrom(item.artifactId));
  const spread = () => (random() + random() + random() - 1.5) / 1.5;
  const positive = (item.metrics.find((m) => m.unit === '%')?.value ?? 0) / 100;
  const width = 400;
  const height = 260;

  if (item.calibration === null) {
    const x = (value: number) => ((Math.log10(Math.max(value, 10)) - 1) / 4) * width;
    const mfi = item.metrics.find((m) => m.key === 'cd69_mfi')?.value ?? 1000;
    const threshold = item.params.cd69PositiveThreshold;
    const gate = x(typeof threshold === 'number' ? threshold : 1000);
    const count = Math.min(large ? 900 : 260, Math.round((item.metrics.find((m) => m.key === 'events')?.value ?? 0) / (large ? 55 : 190)));
    const dots = Array.from({ length: count }, () => {
      const cx = x(random() < positive ? Math.max(mfi, 3000) : 300) + spread() * 62;
      return `M${Math.min(width - 4, Math.max(4, cx)).toFixed(1)} ${(height / 2 + spread() * 95).toFixed(1)}h0`;
    }).join('');
    return (
      <>
        <path d={dots} stroke={SKY} strokeWidth={large ? 2.6 : 4} strokeLinecap="round" opacity={0.65} />
        <rect x={gate} y={14} width={width - gate - 8} height={height - 28} fill={ORANGE} fillOpacity={0.09} stroke={ORANGE} strokeWidth={2.5} />
        {large && (
          <g fill="#b2bccf" fontSize={12}>
            <text x={gate + 6} y={30} fill={ORANGE}>CD69+ gate</text>
            <text x={width / 2} y={height - 3} textAnchor="middle">CD69 (log scale)</text>
          </g>
        )}
      </>
    );
  }

  const scale = item.calibration.umPerPx;
  // The drawing stands for a field 1000 px wide.
  const bar = scale === null ? null : (100 / scale) * (width / 1000);
  return (
    <>
      {Array.from({ length: large ? 48 : 24 }, (_, i) => {
        const isPositive = random() < positive;
        return (
          <ellipse
            key={i}
            cx={16 + random() * (width - 32)}
            cy={16 + random() * (height - 48)}
            rx={9 + random() * 6}
            ry={8 + random() * 5}
            fill={isPositive ? VERMILION : SKY}
            fillOpacity={0.35}
            stroke={isPositive ? VERMILION : GREEN}
            strokeWidth={2}
          />
        );
      })}
      {bar !== null && large && (
        <g data-testid="scale-bar">
          <rect x={14} y={height - 16} width={bar} height={4} fill="#eef1f6" />
          <text x={14} y={height - 21} fontSize={12} fill="#eef1f6">100 µm</text>
        </g>
      )}
    </>
  );
}

function SamplePreview({ run, item, label, large = false }: { run: HubRun; item: RunSampleItem; label: string; large?: boolean }) {
  if (item.thumbnailDataUrl) {
    return <img src={item.thumbnailDataUrl} alt={`Preview of ${label}`} className="aspect-[20/13] w-full rounded-xl bg-black/50 object-contain" />;
  }
  if (run.source !== 'sample') {
    return (
      <div className="flex aspect-[20/13] w-full items-center justify-center rounded-xl border border-dashed border-white/[0.12] bg-black/30 p-3 text-center text-[12.5px] text-muted">
        {hasMeasurements(item)
          ? 'No preview. Numbers only.'
          : run.source === 'pulled'
            ? 'Pulled file, no preview. Its contents are not shown here.'
            : 'No results yet. Run the analysis first.'}
      </div>
    );
  }
  return (
    <svg viewBox="0 0 400 260" role="img" aria-label={`Example drawing of ${label} with its overlay`} className="w-full rounded-xl bg-black/50">
      <ExampleDrawing item={item} large={large} />
    </svg>
  );
}

// ---- Badges -----------------------------------------------------------------------------------------

export function CalibrationBadge({ calibration }: { calibration: CalibrationInfo | null }) {
  const status = calibration?.status ?? 'not_needed';
  const text =
    calibration === null
      ? 'No scale needed (not an image)'
      : calibration.umPerPx === null
        ? 'um_per_px refused: no scale'
        : `${calibration.umPerPx} µm/px (${calibration.status})`;
  return (
    <span
      data-testid="calibration-badge"
      data-status={status}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-medium ${status === 'refused' ? 'border-rose-400/45 bg-rose-400/10 text-rose-200' : status === 'not_needed' ? 'border-white/[0.12] text-muted' : 'border-emerald-300/40 bg-emerald-300/10 text-emerald-200'}`}
    >
      <Ruler className="h-3.5 w-3.5" aria-hidden="true" />
      {text}
    </span>
  );
}

function FlagBadge({ flag }: { flag: QcFlag }) {
  const technical = flag.category === 'technical';
  const Icon = technical ? Wrench : Dna;
  return (
    <li
      data-testid={technical ? 'flag-technical' : 'flag-biological'}
      className="flex items-start gap-1.5 rounded-lg border px-2 py-1 text-[12px]"
      style={{ borderColor: technical ? ORANGE : PURPLE, color: technical ? ORANGE : PURPLE }}
    >
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>
        <span className="font-semibold">{technical ? 'Technical QC Flag' : 'Biological Outlier'}</span>: {qcCodeLabel(flag.code)}.{' '}
        <span className="text-subtle">
          {flag.message}
          {!technical && ' Keep it unless you find a technical cause.'}
        </span>
      </span>
    </li>
  );
}

function Metrics({ item }: { item: RunSampleItem }) {
  if (item.metrics.length === 0) return null;
  return (
    <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-[12.5px]">
      {item.metrics.map((m) => (
        <div key={m.key} className="contents">
          <dt className="text-muted">{m.label}</dt>
          <dd className="text-right text-ink tabular-nums">{metricText(item, m)}</dd>
        </div>
      ))}
    </dl>
  );
}

const DECISION_TEXT: Record<RunSampleItem['decision'], string> = {
  pending: 'Not decided',
  approved: 'Accepted',
  needs_revision: 'Needs fixing',
  rejected: 'Excluded',
};

// ---- Dialogs ----------------------------------------------------------------------------------------

function Modal({ title, testId, onClose, children }: { title: string; testId: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialog(ref, onClose);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center" role="presentation">
      <button type="button" aria-label="Close dialog" tabIndex={-1} onClick={onClose} className="absolute inset-0 bg-black/60 backdrop-blur-sm" />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={testId}
        className="glass animate-rise hub-safe-bottom relative max-h-[88dvh] w-full overflow-y-auto rounded-t-[26px] bg-[#0b0d12]/95 px-5 pt-4 sm:mx-6 sm:max-w-xl sm:rounded-[26px] sm:pb-5"
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id={titleId} className="text-[16px] font-semibold text-white">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="press-scale inline-flex h-11 w-11 items-center justify-center rounded-full text-muted hover:bg-white/[0.06] hover:text-white">
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function ReasonDialog({
  title,
  item,
  action,
  onSubmit,
  onClose,
}: {
  title: string;
  item: RunSampleItem;
  action: string;
  onSubmit: (reason: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const cleanReason = sanitizeAuditText(reason, 1000);
  const biologyOnly = item.flags.length > 0 && item.flags.every((f) => f.category === 'biological_outlier');
  return (
    <Modal title={title} testId="reason-dialog" onClose={onClose}>
      <form
        className="mt-2 flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (cleanReason !== '') onSubmit(reason);
        }}
      >
        {biologyOnly && action === 'Exclude' && (
          <p data-testid="biology-warning" className="rounded-xl border p-3 text-[13px] text-ink" style={{ borderColor: PURPLE }}>
            This sample is only flagged as a biological outlier. An unusual result is not a reason to exclude it. Name the technical cause.
          </p>
        )}
        <label className="flex flex-col gap-1.5 text-[13px] text-subtle">
          Reason (required, saved with the review)
          <textarea autoFocus required rows={3} data-testid="reason-input" value={reason} onChange={(e) => setReason(e.target.value)} className="rounded-xl border border-white/[0.14] bg-black/40 p-3 text-[14px] text-ink" />
        </label>
        <button type="submit" data-testid="reason-submit" disabled={cleanReason === ''} className={PRIMARY}>{action}</button>
      </form>
    </Modal>
  );
}

function FixDialog({
  run,
  sample,
  suggested,
  onApply,
  onSendBack,
  onClose,
}: {
  run: HubRun;
  sample: BlindedSample;
  suggested: Record<string, ParamValue>;
  onApply: (params: Record<string, ParamValue>, scope: ReapplyScope) => void;
  onSendBack: () => void;
  onClose: () => void;
}) {
  const { item, label } = sample;
  const [draft, setDraft] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries(item.params).map(([k, v]) => [k, String(suggested[k] ?? v)])));
  const params: Record<string, ParamValue> = {};
  const invalid: string[] = [];
  for (const [key, before] of Object.entries(item.params)) {
    const value = (draft[key] ?? '').trim();
    if (typeof before === 'number') {
      if (value === '' || !Number.isFinite(Number(value))) invalid.push(key);
      else params[key] = Number(value);
    } else if (value === '') invalid.push(key);
    else params[key] = value;
  }
  const previews = REAPPLY_SCOPES.map((s) => ({ ...s, preview: previewTemplateReapply(run, { sampleId: item.sampleId, params }, s.scope) }));
  const changes = previews[0]!.preview.changes;
  const ready = invalid.length === 0 && changes.length > 0;

  if (Object.keys(item.params).length === 0) {
    return (
      <Modal title={`Fix ${label}`} testId="reapply-dialog" onClose={onClose}>
        <p className="mt-2 text-[13.5px] text-subtle">This sample has no settings to change here. Mark it, then fix it in {studioName(run.studioSlug)}.</p>
        <button type="button" data-testid="send-back" onClick={onSendBack} className={`${PRIMARY} mt-3 w-full`}>Mark as needs fixing</button>
      </Modal>
    );
  }
  return (
    <Modal title={`Fix ${label}`} testId="reapply-dialog" onClose={onClose}>
      <p className="mt-1 text-[13px] text-muted">Change the settings, then choose which samples get the same change.</p>
      <div className="mt-3 flex flex-col gap-2.5">
        {Object.entries(item.params).map(([key, before]) => (
          <label key={key} className="flex items-center justify-between gap-3 text-[13.5px] text-ink">
            <span className="first-letter:uppercase">{settingName(key)}</span>
            <input
              data-testid={`param-${key}`}
              type={typeof before === 'number' ? 'number' : 'text'}
              step="any"
              value={draft[key] ?? ''}
              aria-invalid={invalid.includes(key)}
              onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
              className="h-11 w-40 rounded-xl border border-white/[0.14] bg-black/40 px-3 text-right text-[14px] text-ink tabular-nums aria-invalid:border-rose-400"
            />
          </label>
        ))}
      </div>
      <p data-testid="reapply-changes" aria-live="polite" className="mt-3 text-[13px] text-subtle">
        {invalid.length > 0
          ? 'Fill in every setting with a valid value.'
          : changes.length === 0
            ? 'Change a setting to continue.'
            : changes.map((c) => `${settingName(c.key)}: ${c.from} to ${c.to}`).join('; ')}
      </p>
      <div className="mt-3 flex flex-col gap-2">
        {previews.map(({ scope, label: scopeLabel, preview }) => (
          <button
            key={scope}
            type="button"
            data-testid={`reapply-${scope.replace(/_/g, '-')}`}
            disabled={!ready}
            onClick={() => onApply(params, scope)}
            className="press-scale flex min-h-11 flex-col items-start rounded-xl border border-white/[0.14] bg-white/[0.04] px-4 py-2.5 text-left hover:border-sky-300/60 disabled:opacity-55"
          >
            <span className="text-[14px] font-semibold text-white">{scopeLabel}</span>
            <span data-testid="reapply-impact" className="text-[12.5px] text-subtle">{preview.summary}</span>
          </button>
        ))}
      </div>
    </Modal>
  );
}

// ---- Design and unblinding --------------------------------------------------------------------------

type DesignEdits = Parameters<typeof confirmDesign>[1];

/** `onConfirm` throws when the design has a problem. */
function DesignPanel({ run, onConfirm, onUnblind }: { run: HubRun; onConfirm: (edits: DesignEdits) => void; onUnblind: () => void }) {
  const confirmed = isDesignConfirmed(run);
  const buildDraftSamples = (target: HubRun): DesignSampleV1[] =>
    target.items.map(
      (i) =>
        target.design?.samples.find((s) => s.sampleId === i.sampleId) ?? {
          sampleId: i.sampleId,
          unitId: '',
          condition: '',
          role: 'test',
        },
    );
  const [unit, setUnit] = useState(run.design?.experimentalUnit ?? 'sample');
  const [relation, setRelation] = useState(run.design?.unitVsCondition ?? 'nested');
  const [samples, setSamples] = useState<DesignSampleV1[]>(() => buildDraftSamples(run));
  const [tableOpen, setTableOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prevDesignRef = useRef(run.design);
  const prevItemIdsRef = useRef(run.items.map((i) => i.sampleId).join(','));
  useEffect(() => {
    const nextItemIds = run.items.map((i) => i.sampleId).join(',');
    if (prevDesignRef.current !== run.design || prevItemIdsRef.current !== nextItemIds) {
      prevDesignRef.current = run.design;
      prevItemIdsRef.current = nextItemIds;
      setUnit(run.design?.experimentalUnit ?? 'sample');
      setRelation(run.design?.unitVsCondition ?? 'nested');
      setSamples(buildDraftSamples(run));
    }
  }, [run]);
  const blockers = unblindBlockers(run);
  const blinded = isBlinded(run);
  const units = countUnits(run);
  const name = unit.trim() || 'unit';
  const count = (values: string[]) => new Set(values.map((v) => v.trim()).filter(Boolean)).size;
  const missing = samples.filter((s) => !s.unitId.trim() || !s.condition.trim()).length;
  const byFile = [...run.items].sort((a, b) => a.fileName.localeCompare(b.fileName));
  const edit = (sampleId: string, patch: Partial<DesignSampleV1>) => setSamples(samples.map((s) => (s.sampleId === sampleId ? { ...s, ...patch } : s)));

  return (
    <section aria-label="Study design and unblinding" className="glass rounded-2xl p-5">
      <h3 className="text-[15px] font-semibold text-white">Study design</h3>
      {confirmed ? (
        <p data-testid="design-confirmed" className="mt-1 flex items-start gap-2 text-[13.5px] text-emerald-200">
          <Check className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            Confirmed. Experimental unit: {run.design?.experimentalUnit}, {run.design?.unitVsCondition} design, n = {units?.total}.
          </span>
        </p>
      ) : (
        <form
          data-testid="design-form"
          className="mt-2 flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            try {
              onConfirm({ experimentalUnit: unit, unitVsCondition: relation, samples });
              setError(null);
            } catch (problem) {
              setError(messageOf(problem));
              if (missing > 0) setTableOpen(true);
            }
          }}
        >
          <p className="text-[13px] text-muted">
            What counts as one independent replicate? This sets n. Condition names stay hidden until you confirm it and finish QC.
          </p>
          <label className="flex flex-col gap-1.5 text-[13px] text-subtle sm:max-w-xs">
            Experimental unit
            <input data-testid="design-unit" value={unit} onChange={(e) => setUnit(e.target.value)} className="h-11 rounded-xl border border-white/[0.14] bg-black/40 px-3 text-[14px] text-ink" />
          </label>
          <fieldset className="flex flex-col gap-2 text-[13.5px] text-ink">
            <legend className="mb-1.5 text-[13px] text-subtle">Conditions per {name}</legend>
            {(
              [
                ['nested', `Each ${name} has one condition (nested)`],
                ['crossed', `Each ${name} was measured under more than one condition (crossed)`],
              ] as const
            ).map(([value, text]) => (
              <label key={value} className="flex min-h-8 items-center gap-2.5">
                <input type="radio" name="unit-vs-condition" data-testid={`design-${value}`} checked={relation === value} onChange={() => setRelation(value)} />
                {text}
              </label>
            ))}
          </fieldset>
          <p data-testid="design-summary" className="text-[13px] text-subtle">
            {samples.length} samples, {count(samples.map((s) => s.unitId))} units, {count(samples.map((s) => s.condition))} conditions (names hidden).
            {missing > 0 && ` ${missing} sample${missing === 1 ? ' needs' : 's need'} a unit or condition.`}
          </p>
          <button type="button" data-testid="design-table-toggle" aria-expanded={tableOpen} onClick={() => setTableOpen(!tableOpen)} className={`${SECONDARY} w-fit`}>
            {tableOpen ? 'Hide file table' : 'Show file table (shows conditions by file name)'}
          </button>
          {tableOpen && (
            <div className="overflow-x-auto">
              <table data-testid="design-table" className="w-full min-w-[480px] text-left text-[13px]">
                <caption className="pb-2 text-left text-[12.5px] text-muted">Sorted by file name. It does not show sample numbers, so the contact sheet stays blinded.</caption>
                <thead className="text-muted">
                  <tr>
                    <th scope="col" className="pb-1 font-medium">File</th>
                    <th scope="col" className="pb-1 font-medium">Unit ID</th>
                    <th scope="col" className="pb-1 font-medium">Condition</th>
                  </tr>
                </thead>
                <tbody>
                  {byFile.map((item) => {
                    const row = samples.find((s) => s.sampleId === item.sampleId) ?? {
                      sampleId: item.sampleId,
                      unitId: '',
                      condition: '',
                      role: 'test' as const,
                    };
                    return (
                      <tr key={item.artifactId}>
                        <th scope="row" className="max-w-52 truncate pr-3 font-normal text-ink">{item.fileName}</th>
                        {(['unitId', 'condition'] as const).map((field) => (
                          <td key={field} className="py-1 pr-2">
                            <input
                              aria-label={`${field === 'unitId' ? 'Unit ID' : 'Condition'} for ${item.fileName}`}
                              value={row[field]}
                              onChange={(e) => edit(item.sampleId, { [field]: e.target.value })}
                              className="h-10 w-full rounded-lg border border-white/[0.12] bg-black/40 px-2.5 text-ink"
                            />
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {error && <p role="alert" data-testid="design-error" className="text-[13px] text-rose-300">{error}</p>}
          <button type="submit" data-testid="confirm-design" className={`${PRIMARY} w-fit`}>Confirm design</button>
        </form>
      )}

      <div className="mt-4 flex items-center justify-between gap-4 border-t border-white/[0.08] pt-4">
        <div>
          <p id="unblind-label" className="text-[14px] font-semibold text-white">{blinded ? 'Show condition names' : 'Condition names are shown'}</p>
          <p id="unblind-help" data-testid="unblind-help" className="text-[12.5px] text-muted">
            {!blinded ? 'Unblinded in this session. Save or export the run ledger to record it permanently.' : blockers.length > 0 ? blockers.join(' ') : 'This cannot be undone for this run.'}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={!blinded}
          aria-labelledby="unblind-label"
          aria-describedby="unblind-help"
          data-testid="unblind-toggle"
          disabled={blockers.length > 0 || !blinded}
          onClick={onUnblind}
          className={`relative inline-flex h-8 w-14 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50 ${blinded ? 'border-white/[0.16] bg-white/[0.08]' : 'border-emerald-300/50 bg-emerald-400/40'}`}
        >
          <span aria-hidden="true" className={`inline-flex h-6 w-6 items-center justify-center rounded-full bg-white text-obsidian transition-transform ${blinded ? 'translate-x-1' : 'translate-x-7'}`}>
            {blinded ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </span>
        </button>
      </div>
    </section>
  );
}

// ---- Main -------------------------------------------------------------------------------------------

type OpenDialog = { kind: 'fix' | 'exclude' | 'problem'; sampleId: string } | null;

interface ReviewUndoEntry {
  focusSampleId: string;
  reviewId: string;
  previousItems: ReadonlyArray<{ sampleId: string; item: RunSampleItem }>;
  previousSpotCheckIds: string[] | null;
  previousConfirmedSpotCheckIds: string[];
}

const KBD_CHIP =
  'inline-flex min-w-[18px] items-center justify-center rounded border border-white/[0.13] bg-[#050608]/90 px-1.5 py-0.5 font-mono text-[10.5px] leading-none font-medium text-subtle';

/** Four-step QC with condition labels hidden: reference, contact sheet, flagged samples, spot checks. */
export function ContactSheetQc({ run, onRunChange, onRecordReview, onRecompute, onExportAudit, onOpenRecipe, onClose, initialFix = null }: ContactSheetQcProps) {
  const [step, setStep] = useState<Step>(run.qcComplete ? 4 : run.referenceChecked ? 2 : 1);
  const [dialog, setDialog] = useState<OpenDialog>(initialFix && !run.qcComplete ? { kind: 'fix', sampleId: initialFix.sampleId } : null);
  const [error, setError] = useState<string | null>(null);
  const [referenceId, setReferenceId] = useState<string | null>(null);
  const [recomputing, setRecomputing] = useState(false);
  const [activeSampleId, setActiveSampleId] = useState<string | null>(null);
  const [undoStack, setUndoStack] = useState<ReviewUndoEntry[]>([]);
  const [auditCopyState, setAuditCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [auditExportState, setAuditExportState] = useState<'idle' | 'exported'>('idle');
  const latest = useRef(run);
  const prevRunId = useRef(run.runId);
  const undoStackRef = useRef<ReviewUndoEntry[]>([]);
  const saving = useRef(new Set<string>());
  const multiSampleLockRef = useRef(false);
  const grid = useRef<HTMLUListElement>(null);
  useEffect(() => {
    latest.current = run;
    if (prevRunId.current !== run.runId) {
      prevRunId.current = run.runId;
      undoStackRef.current = [];
      setUndoStack([]);
      setActiveSampleId(null);
      setDialog(null);
      setError(null);
      setStep(run.qcComplete ? 4 : run.referenceChecked ? 2 : 1);
    } else if (run.qcComplete || run.studyState !== 'EXPLORATORY') {
      if (undoStackRef.current.length > 0) {
        undoStackRef.current = [];
        setUndoStack([]);
      }
    }
    setAuditCopyState('idle');
    setAuditExportState('idle');
  }, [run]);

  const samples = useMemo(() => blindedSamples(run), [run]);
  const blinded = isBlinded(run);
  const progress = qcProgress(run);
  const blockers = qcBlockers(run);
  const waiting = run.items.filter((i) => i.recomputePending).map((i) => i.sampleId);
  const isQcOpen = !run.qcComplete && run.studyState === 'EXPLORATORY';

  // Reviews are saved asynchronously, so changes always build on the newest run, not the rendered one.
  const update = (change: (current: HubRun) => HubRun) => {
    const next = change(latest.current);
    if (next === latest.current) return;
    latest.current = next;
    onRunChange(next);
  };
  const tryUpdate = (change: (current: HubRun) => HubRun) => {
    try {
      update(change);
      setError(null);
      return true;
    } catch (e) {
      setError(messageOf(e));
      return false;
    }
  };

  useEffect(() => {
    if (step === 4) update(drawSpotChecks);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, run.qcComplete, run.spotCheckIds, run.items, run.reviews.length]);

  /** Saves the review first, and changes the run only when that worked. Locks all affected samples and serializes multi-sample ops. */
  const record = async (
    sampleId: string,
    decision: ReviewDecision,
    reason: string,
    then: (current: HubRun) => HubRun = (r) => r,
    affectedIds: readonly string[] = [sampleId],
    holdRunLock = false,
  ): Promise<boolean> => {
    const lockIds = affectedIds.length > 0 ? affectedIds : [sampleId];
    if (!holdRunLock) {
      if (multiSampleLockRef.current) return false;
      if (lockIds.length > 1 && saving.current.size > 0) return false;
      if (lockIds.some((id) => saving.current.has(id))) return false;
    }
    for (const id of lockIds) saving.current.add(id);
    const acquiredRunLock = !holdRunLock && lockIds.length > 1;
    if (acquiredRunLock) multiSampleLockRef.current = true;
    try {
      const review = buildReviewRecordV1({
        artifactId: findItem(latest.current, sampleId).artifactId,
        decision,
        reason,
        blindedAtReview: isBlinded(latest.current),
      });
      const change = (current: HubRun) => then(applyReview(current, sampleId, review.record));
      change(latest.current); // Fails here, before anything is written.
      try {
        await onRecordReview(review);
      } catch {
        throw new Error(`The review of ${sampleLabel(latest.current, sampleId)} could not be saved, so nothing changed. Try again.`);
      }
      const beforeCommit = latest.current;
      const undoEntry: ReviewUndoEntry = {
        focusSampleId: sampleId,
        reviewId: review.record.reviewId,
        previousItems: lockIds.map((id) => ({ sampleId: id, item: findItem(beforeCommit, id) })),
        previousSpotCheckIds: beforeCommit.spotCheckIds,
        previousConfirmedSpotCheckIds: beforeCommit.confirmedSpotCheckIds,
      };
      update(change);
      const nextStack = [...undoStackRef.current, undoEntry];
      undoStackRef.current = nextStack;
      setUndoStack(nextStack);
      setError(null);
      return true;
    } catch (e) {
      setError(messageOf(e));
      return false;
    } finally {
      for (const id of lockIds) saving.current.delete(id);
      if (acquiredRunLock) multiSampleLockRef.current = false;
    }
  };

  const recompute = async (sampleIds: string[]) => {
    const started = latest.current;
    if (started.source === 'sample' && !onRecompute) {
      // Example data has no engine. The numbers stay as they are, and the page says so.
      update((r) => markRecomputed(r, sampleIds));
      return;
    }
    if (!onRecompute) return;
    setRecomputing(true);
    try {
      const updates = await onRecompute(started, sampleIds);
      const appliedIds = sampleIds.filter((id) => findItem(latest.current, id).params === findItem(started, id).params);
      // Skip samples whose settings changed again while the engine was running.
      update((r) => markRecomputed(r, appliedIds, updates));
      // When engine recompute delivered fresh metrics/flags/thumbnails, invalidate overlapping undo snapshots
      // so stale pre-recompute metrics cannot overwrite newly computed engine results.
      if (updates && Object.keys(updates).length > 0 && appliedIds.length > 0) {
        const appliedSet = new Set(appliedIds);
        const filtered = undoStackRef.current.filter(
          (entry) => !entry.previousItems.some((p) => appliedSet.has(p.sampleId)),
        );
        if (filtered.length !== undoStackRef.current.length) {
          undoStackRef.current = filtered;
          setUndoStack(filtered);
        }
      }
    } catch {
      setError('New results could not be computed. The samples stay open until this works.');
    } finally {
      setRecomputing(false);
    }
  };

  const applyFix = async (sampleId: string, params: Record<string, ParamValue>, scope: ReapplyScope) => {
    if (multiSampleLockRef.current || saving.current.size > 0) return;
    multiSampleLockRef.current = true;
    try {
      const { changes, affectedIds, summary } = previewTemplateReapply(latest.current, { sampleId, params }, scope);
      setDialog(null);
      const reason = `Settings changed: ${changes.map((c) => `${c.key} ${c.from} to ${c.to}`).join(', ')}. ${summary}`;
      if (
        await record(
          sampleId,
          'needs_revision',
          reason,
          (r) => applyTemplateReapply(r, { sampleId, params }, scope),
          affectedIds,
          true,
        )
      ) {
        await recompute(affectedIds);
      }
    } finally {
      multiSampleLockRef.current = false;
    }
  };

  const focusCard = (sampleId: string | undefined) => {
    if (!sampleId) return;
    const label = samples.find((s) => s.item.sampleId === sampleId)?.label;
    if (label) {
      grid.current?.querySelector<HTMLElement>(`[data-testid="contact-card-${cardNumber(label)}"]`)?.focus();
    }
  };

  const visible = useMemo(
    () => (step === 3 ? samples.filter((s) => needsTriage(s.item)) : samples),
    [samples, step],
  );
  const currentActiveSampleId = useMemo(
    () =>
      visible.some((s) => s.item.sampleId === activeSampleId)
        ? activeSampleId
        : (visible[0]?.item.sampleId ?? null),
    [activeSampleId, visible],
  );

  const advanceFrom = (sampleId: string, priorVisible: readonly BlindedSample[]) => {
    const from = priorVisible.findIndex((s) => s.item.sampleId === sampleId);
    const rest = (from >= 0 ? [...priorVisible.slice(from + 1), ...priorVisible.slice(0, from)] : priorVisible).filter(
      (s) => s.item.sampleId !== sampleId,
    );
    const eligible = step === 3 ? rest.filter((s) => needsTriage(findItem(latest.current, s.item.sampleId))) : rest;
    const nextPending = eligible.find((s) => findItem(latest.current, s.item.sampleId).decision === 'pending');
    const nextUndecided = eligible.find((s) => !isDecided(findItem(latest.current, s.item.sampleId)));
    const nextId = (nextPending ?? nextUndecided)?.item.sampleId;
    if (nextId) {
      setActiveSampleId(nextId);
      focusCard(nextId);
    }
  };

  const accept = async (sampleId: string) => {
    const priorVisible = visible;
    if (!(await record(sampleId, 'approved', ''))) return;
    advanceFrom(sampleId, priorVisible);
  };

  const flagSample = async (sampleId: string) => {
    const priorVisible = visible;
    if (!(await record(sampleId, 'needs_revision', 'Flagged for review'))) return;
    advanceFrom(sampleId, priorVisible);
  };

  const undoLastReview = async () => {
    if (latest.current.qcComplete || latest.current.studyState !== 'EXPLORATORY') return;
    if (multiSampleLockRef.current || saving.current.size > 0 || recomputing) return;
    const stack = undoStackRef.current;
    if (stack.length === 0) return;
    multiSampleLockRef.current = true;
    try {
      const entry = stack[stack.length - 1]!;
      const currentSnapshot = latest.current;
      const prevFocusItem = entry.previousItems.find((p) => p.sampleId === entry.focusSampleId)?.item;
      const compensatingDecision: ReviewDecision =
        prevFocusItem && prevFocusItem.decision !== 'pending' ? prevFocusItem.decision : 'needs_revision';
      const compensatingReason =
        prevFocusItem && prevFocusItem.decision !== 'pending'
          ? prevFocusItem.decisionReason || 'Reverted to prior decision during open QC'
          : 'Reverted prior decision during open QC';
      const compensatingReview = buildReviewRecordV1({
        artifactId: findItem(currentSnapshot, entry.focusSampleId).artifactId,
        decision: compensatingDecision,
        reason: compensatingReason,
        blindedAtReview: isBlinded(currentSnapshot),
        supersedesReviewId: entry.reviewId,
      });
      try {
        await onRecordReview(compensatingReview);
      } catch {
        throw new Error(
          `The retraction of ${sampleLabel(currentSnapshot, entry.focusSampleId)} could not be saved, so nothing changed. Try again.`,
        );
      }
      const remaining = stack.slice(0, -1);
      undoStackRef.current = remaining;
      setUndoStack(remaining);
      update((current) => {
        const prevMap = new Map(entry.previousItems.map((p) => [p.sampleId, p.item]));
        const items = current.items.map((it) => prevMap.get(it.sampleId) ?? it);
        // Strictly append-only review trail: never delete an already-persisted Vault reviewId.
        const reviews = [...current.reviews, compensatingReview.record];
        const restoredBase: HubRun = { ...current, items, reviews };
        const hasOpenTriage = qcProgress(restoredBase).openTriage > 0;
        const invalidatesSpotChecks =
          hasOpenTriage ||
          Boolean(
            current.spotCheckIds?.some((id) => {
              if (!prevMap.has(id)) return false;
              const it = items.find((x) => x.sampleId === id);
              return (
                !it ||
                it.recomputePending ||
                !(it.decision === 'approved' || (it.decision === 'pending' && it.flags.length === 0))
              );
            }),
          );
        return {
          ...restoredBase,
          spotCheckIds: invalidatesSpotChecks ? null : (current.spotCheckIds ?? entry.previousSpotCheckIds),
          confirmedSpotCheckIds: invalidatesSpotChecks
            ? []
            : current.confirmedSpotCheckIds.filter(
                (id) => !prevMap.has(id) || entry.previousConfirmedSpotCheckIds.includes(id),
              ),
        };
      });
      setError(null);
      setActiveSampleId(entry.focusSampleId);
      focusCard(entry.focusSampleId);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      multiSampleLockRef.current = false;
    }
  };

  const handleExportAudit = async () => {
    try {
      const current = latest.current;
      const audit = buildContactSheetAudit(current);
      const json = buildContactSheetAuditJson(current);
      const fileName = buildContactSheetAuditFileName(current);
      if (onExportAudit) {
        await onExportAudit(json, audit, fileName);
      } else if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const url = URL.createObjectURL(new Blob([json], { type: 'application/json;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      } else {
        throw new Error('File download is unavailable here. Use Copy Audit JSON instead.');
      }
      setAuditExportState('exported');
      setError(null);
    } catch (e) {
      setError(messageOf(e));
    }
  };

  const isStrictOfflineAudit =
    Boolean(run.clinicalStrictOffline) || run.privacyTier === 'strict_offline';

  const handleCopyAudit = async () => {
    const current = latest.current;
    if (current.clinicalStrictOffline || current.privacyTier === 'strict_offline') {
      setAuditCopyState('failed');
      setError('Clipboard copy is disabled in Strict Offline Mode. Use Export QC Audit JSON to save locally.');
      return;
    }
    try {
      const json = buildContactSheetAuditJson(current);
      await navigator.clipboard.writeText(json);
      setAuditCopyState('copied');
    } catch {
      setAuditCopyState('failed');
    }
  };

  const keyDownHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyDownHandlerRef.current = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || e.repeat) return;
    if (dialog !== null || document.querySelector('[role="dialog"][aria-modal="true"]') !== null) {
      return;
    }
    if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) {
      return;
    }

    const active = document.activeElement;
    const isInteractiveOutsideGrid =
      active instanceof Element &&
      active !== document.body &&
      active !== document.documentElement &&
      active.closest('[data-testid="contact-grid"]') === null &&
      active.closest(
        'button, a, summary, [role="button"], [role="switch"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"]',
      ) !== null;

    const lower = e.key.toLowerCase();
    const isModUndo = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && lower === 'z';
    const isPlainKey = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;

    if (isModUndo || (isPlainKey && lower === 'u')) {
      if (isInteractiveOutsideGrid && !isModUndo) return;
      if (latest.current.qcComplete || latest.current.studyState !== 'EXPLORATORY') return;
      if (undoStackRef.current.length === 0) return;
      e.preventDefault();
      void undoLastReview();
      return;
    }

    if (!isPlainKey) return;
    if (isInteractiveOutsideGrid) return;
    if (step !== 2 && step !== 3) return;
    if (visible.length === 0) return;

    const cardEl = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-card-number]') : null;
    const cardNum = cardEl?.getAttribute('data-card-number') ?? null;
    const fromCard = cardNum ? visible.find((s) => cardNumber(s.label) === cardNum)?.item.sampleId : undefined;
    const targetId = fromCard ?? currentActiveSampleId ?? visible[0]?.item.sampleId;
    if (!targetId) return;

    const isNext = (e.key === 'ArrowRight' && !e.shiftKey) || lower === 'j';
    const isPrev = (e.key === 'ArrowLeft' && !e.shiftKey) || lower === 'k';
    if (isNext || isPrev) {
      e.preventDefault();
      const at = Math.max(0, visible.findIndex((s) => s.item.sampleId === targetId));
      const nextIdx = Math.max(0, Math.min(visible.length - 1, at + (isNext ? 1 : -1)));
      const nextSample = visible[nextIdx];
      if (nextSample) {
        setActiveSampleId(nextSample.item.sampleId);
        focusCard(nextSample.item.sampleId);
      }
      return;
    }

    if (latest.current.qcComplete || latest.current.studyState !== 'EXPLORATORY') return;

    if (lower === 'p' || lower === 'a') {
      e.preventDefault();
      setActiveSampleId(targetId);
      void accept(targetId);
    } else if (lower === 'f') {
      e.preventDefault();
      setActiveSampleId(targetId);
      void flagSample(targetId);
    } else if (lower === 'x') {
      e.preventDefault();
      setActiveSampleId(targetId);
      setDialog({ kind: 'exclude', sampleId: targetId });
    }
  };

  useEffect(() => {
    const listener = (e: KeyboardEvent) => keyDownHandlerRef.current(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  const reference =
    samples.find((s) => s.item.sampleId === referenceId) ??
    samples.find((s) => s.item.flags.length === 0 && s.item.calibration?.status !== 'refused') ??
    samples[0];
  const dialogSample = dialog && samples.find((s) => s.item.sampleId === dialog.sampleId);

  const card = ({ item, label }: BlindedSample) => {
    const blocker = acceptBlocker(run, item);
    const number = cardNumber(label);
    const condition = visibleCondition(run, item.sampleId);
    const isActive = item.sampleId === currentActiveSampleId;
    return (
      <li key={item.artifactId}>
        <article
          role="group"
          tabIndex={0}
          aria-label={`${label}, ${DECISION_TEXT[item.decision]}`}
          aria-keyshortcuts="J K ArrowRight ArrowLeft P A F X U Control+Z Meta+Z"
          data-testid={`contact-card-${number}`}
          data-card-number={number}
          data-active={isActive}
          data-decision={item.decision}
          onFocus={() => setActiveSampleId(item.sampleId)}
          onClick={() => setActiveSampleId(item.sampleId)}
          className={`glass flex h-full flex-col gap-2.5 rounded-2xl p-3.5 transition-colors focus:border-sky-300/70 ${
            isActive ? 'border-sky-300/45 shadow-[inset_0_1px_0_rgba(125,211,252,0.16)]' : ''
          } ${item.decision === 'rejected' ? 'opacity-60' : ''}`}
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-[14px] font-semibold text-white">{label}</h4>
            <span className={`text-[12px] font-medium ${item.decision === 'approved' ? 'text-emerald-300' : item.decision === 'rejected' ? 'text-rose-300' : item.decision === 'needs_revision' ? 'text-amber-200' : 'text-muted'}`}>
              {DECISION_TEXT[item.decision]}
            </span>
          </div>
          <p data-testid="condition-label" className="-mt-2 text-[12px] text-muted">{condition ?? 'Condition hidden'}</p>
          <SamplePreview run={run} item={item} label={label} />
          <Metrics item={item} />
          {item.calibration?.status === 'refused' && <CalibrationBadge calibration={item.calibration} />}
          {item.flags.length > 0 && <ul className="flex flex-col gap-1.5">{item.flags.map((f) => <FlagBadge key={f.code} flag={f} />)}</ul>}
          {item.manualOverride && <p data-testid="hand-edited" className="text-[12px] text-sky-200">Hand-edited. Batch changes skip it.</p>}
          {item.decision === 'rejected' && item.decisionReason && <p className="text-[12.5px] text-subtle">Reason: {item.decisionReason}</p>}
          {!run.qcComplete && (
            <div className="mt-auto flex flex-col gap-1.5 pt-1">
              {blocker && <p className="text-[12px] text-amber-200">{blocker}</p>}
              <div className="grid grid-cols-4 gap-1">
                <button type="button" data-testid={`accept-${number}`} disabled={blocker !== null} onClick={() => void accept(item.sampleId)} className={`${SECONDARY} !px-1 text-[12px]`}>Pass <kbd aria-hidden="true" className="text-[10.5px] text-muted">P</kbd></button>
                <button type="button" data-testid={`flag-${number}`} onClick={() => void flagSample(item.sampleId)} className={`${SECONDARY} !px-1 text-[12px]`}>Flag <kbd aria-hidden="true" className="text-[10.5px] text-muted">F</kbd></button>
                <button type="button" data-testid={`fix-${number}`} onClick={() => setDialog({ kind: 'fix', sampleId: item.sampleId })} className={`${SECONDARY} !px-1 text-[12px]`}>Fix</button>
                <button type="button" data-testid={`exclude-${number}`} onClick={() => setDialog({ kind: 'exclude', sampleId: item.sampleId })} className={`${SECONDARY} !px-1 text-[12px]`}>Exclude <kbd aria-hidden="true" className="text-[10.5px] text-muted">X</kbd></button>
              </div>
            </div>
          )}
        </article>
      </li>
    );
  };

  return (
    <div data-testid="contact-sheet-qc" className="flex flex-col gap-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          {onClose && (
            <button type="button" onClick={onClose} aria-label="Back" className="press-scale inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-muted hover:bg-white/[0.06] hover:text-white">
              <ArrowLeft className="h-5 w-5" aria-hidden="true" />
            </button>
          )}
          <div className="min-w-0">
            <h2 className="truncate text-[20px] font-semibold text-white">{run.title}</h2>
            <p className="text-[13px] text-muted">
              {studioName(run.studioSlug)}. <span data-testid="qc-progress">{progress.decided} of {progress.total} decided</span>
              {run.source === 'sample' && '. Example data: drawings are not real, and numbers do not change when settings do.'}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StudyStateBadge state={run.studyState} />
          <span data-testid="blind-status" className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.14] px-2.5 py-1 text-[12px] text-subtle">
            {blinded ? <EyeOff className="h-3.5 w-3.5" aria-hidden="true" /> : <Eye className="h-3.5 w-3.5" aria-hidden="true" />}
            {blinded ? 'Blinded' : 'Unblinded'}
          </span>
          {run.privacyTier === 'strict_offline' && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-300/40 px-2.5 py-1 text-[12px] text-amber-200">
              <Lock className="h-3.5 w-3.5" aria-hidden="true" />
              strict_offline
            </span>
          )}
          <button
            type="button"
            data-testid="export-qc-audit"
            onClick={() => void handleExportAudit()}
            className={SECONDARY}
          >
            {auditExportState === 'exported' ? (
              <Check className="h-4 w-4 text-emerald-300" aria-hidden="true" />
            ) : (
              <Download className="h-4 w-4" aria-hidden="true" />
            )}
            <span aria-live="polite">
              {auditExportState === 'exported' ? 'Exported QC Audit JSON' : 'Export QC Audit JSON'}
            </span>
          </button>
          <button
            type="button"
            data-testid="copy-qc-audit"
            aria-disabled={isStrictOfflineAudit || undefined}
            title={isStrictOfflineAudit ? 'Clipboard copy is disabled in Strict Offline Mode' : undefined}
            onClick={() => void handleCopyAudit()}
            className={`${SECONDARY}${isStrictOfflineAudit ? ' opacity-60' : ''}`}
          >
            {auditCopyState === 'copied' ? (
              <Check className="h-4 w-4 text-emerald-300" aria-hidden="true" />
            ) : (
              <Copy className="h-4 w-4" aria-hidden="true" />
            )}
            <span aria-live="polite">
              {auditCopyState === 'copied'
                ? 'Copied Audit JSON'
                : auditCopyState === 'failed'
                  ? 'Copy failed'
                  : 'Copy Audit JSON'}
            </span>
          </button>
          {onOpenRecipe && (
            <button type="button" data-testid="open-recipe" onClick={() => onOpenRecipe(run)} className={SECONDARY}>
              <ScrollText className="h-4 w-4" aria-hidden="true" />
              How this was made
            </button>
          )}
        </div>
      </header>

      <nav aria-label="QC steps">
        <ol className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {STEPS.map(({ step: n, label }) => {
            const done = run.qcComplete || (n === 1 ? run.referenceChecked : n === 4 ? false : n === 3 ? progress.openTriage === 0 : progress.decided === progress.total);
            return (
              <li key={n}>
                <button
                  type="button"
                  data-testid={`qc-step-${n}`}
                  aria-current={step === n ? 'step' : undefined}
                  onClick={() => setStep(n)}
                  className={`press-scale flex min-h-11 w-full items-center justify-between gap-2 rounded-xl border px-3 text-left text-[13px] font-medium ${step === n ? 'border-sky-300/60 bg-sky-300/10 text-white' : 'border-white/[0.08] bg-white/[0.025] text-subtle hover:border-white/20'}`}
                >
                  <span>{n}. {label}</span>
                  {done ? <Check className="h-4 w-4 text-emerald-300" aria-label="done" /> : n === 3 && progress.openTriage > 0 && <span className="rounded-full bg-amber-300/20 px-1.5 text-[11.5px] text-amber-200">{progress.openTriage}</span>}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      {error && (
        <p role="alert" data-testid="qc-error" className="flex items-start gap-2 rounded-xl border border-rose-400/40 bg-rose-400/10 p-3 text-[13px] text-rose-200">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}
      {waiting.length > 0 && (
        <div role="status" data-testid="recompute-banner" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300/35 bg-amber-300/10 p-3 text-[13px] text-amber-100">
          <span>
            {waiting.length} sample{waiting.length === 1 ? '' : 's'} with new settings and old numbers.
            {recomputing ? ' Computing new results.' : onRecompute ? '' : ` Run them again in ${studioName(run.studioSlug)}.`}
          </span>
          {onRecompute && !recomputing && (
            <button type="button" data-testid="recompute-retry" onClick={() => void recompute(waiting)} className={SECONDARY}>
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Compute again
            </button>
          )}
        </div>
      )}

      {step === 1 && reference && (
        <section aria-label="Reference Check" className="glass grid gap-5 rounded-2xl p-5 lg:grid-cols-[3fr_2fr]">
          <div data-testid="reference-overlay"><SamplePreview run={run} item={reference.item} label={reference.label} large /></div>
          <div className="flex flex-col gap-3">
            <h3 className="text-[16px] font-semibold text-white">Is the overlay in the right place?</h3>
            <p className="text-[13.5px] text-subtle">Every other sample uses the same settings. If this one is wrong, fix it before you look at the rest.</p>
            <label className="flex flex-col gap-1.5 text-[13px] text-subtle">
              Reference sample
              <select data-testid="reference-select" value={cardNumber(reference.label)} onChange={(e) => setReferenceId(samples.find((s) => cardNumber(s.label) === e.target.value)?.item.sampleId ?? null)} className="h-11 rounded-xl border border-white/[0.14] bg-[#0b0d12] px-3 text-[14px] text-ink">
                {samples.map((s) => <option key={s.label} value={cardNumber(s.label)}>{s.label}</option>)}
              </select>
            </label>
            <div><CalibrationBadge calibration={reference.item.calibration} /></div>
            {reference.item.calibration?.status === 'refused' && (
              <p data-testid="calibration-refused" role="status" className="rounded-xl border border-rose-400/40 bg-rose-400/10 p-3 text-[13px] text-rose-200">
                This image has no known pixel size. Lengths and areas in µm are withheld for it. Set the scale in {studioName(run.studioSlug)}.
              </p>
            )}
            <Metrics item={reference.item} />
            {!run.qcComplete && (
              <div className="mt-auto flex flex-wrap gap-2">
                <button
                  type="button"
                  data-testid="reference-ok"
                  disabled={acceptBlocker(run, reference.item) !== null}
                  onClick={() => {
                    if (tryUpdate((r) => ({ ...r, referenceChecked: true }))) setStep(2);
                  }}
                  className={PRIMARY}
                >
                  Overlay looks right
                </button>
                <button type="button" data-testid="reference-fix" onClick={() => setDialog({ kind: 'fix', sampleId: reference.item.sampleId })} className={SECONDARY}>Fix settings</button>
              </div>
            )}
            {!run.qcComplete && acceptBlocker(run, reference.item) && <p className="text-[12.5px] text-amber-200">{acceptBlocker(run, reference.item)}</p>}
          </div>
        </section>
      )}

      {(step === 2 || step === 3) && (
        <section aria-label={STEPS[step - 1]!.label}>
          <p className="mb-3 text-[13px] text-muted">
            {step === 2
              ? 'Samples are in random order. Pass, flag, fix or exclude any that need it. Unflagged samples you leave alone are covered by the spot checks.'
              : 'Decide on each flagged sample. Technical flags are measurement faults. Biological outliers are real until shown otherwise, and are never excluded for you.'}
            {!run.qcComplete && ' Navigate with J/K and press P, F or X.'}
          </p>
          <div
            data-testid="keyboard-legend"
            aria-label="Keyboard review shortcuts"
            className="mb-3.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-white/[0.08] bg-[#050608]/85 px-3.5 py-2 text-[12px] text-muted shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] backdrop-blur-md"
          >
            <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5">
              <span className="inline-flex items-center gap-1">
                <kbd className={KBD_CHIP}>J</kbd>
                <span aria-hidden="true" className="text-white/30">/</span>
                <kbd className={KBD_CHIP}>→</kbd>
                <span className="ml-0.5 text-subtle">Next</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <kbd className={KBD_CHIP}>K</kbd>
                <span aria-hidden="true" className="text-white/30">/</span>
                <kbd className={KBD_CHIP}>←</kbd>
                <span className="ml-0.5 text-subtle">Prev</span>
              </span>
              {isQcOpen && (
                <>
                  <span aria-hidden="true" className="hidden h-3.5 w-px bg-white/[0.08] sm:inline-block" />
                  <span className="inline-flex items-center gap-1">
                    <kbd className={KBD_CHIP}>P</kbd>
                    <span className="ml-0.5 text-emerald-200/90">Pass</span>
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <kbd className={KBD_CHIP}>F</kbd>
                    <span className="ml-0.5 text-amber-200/90">Flag</span>
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <kbd className={KBD_CHIP}>X</kbd>
                    <span className="ml-0.5 text-rose-200/90">Exclude</span>
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <kbd className={KBD_CHIP}>U</kbd>
                    <span aria-hidden="true" className="text-white/30">/</span>
                    <kbd className={KBD_CHIP}>⌘Z</kbd>
                    <span className="ml-0.5 text-subtle">Undo</span>
                  </span>
                </>
              )}
            </div>
            {isQcOpen && (
              <button
                type="button"
                data-testid="undo-review"
                disabled={undoStack.length === 0 || recomputing}
                onClick={() => void undoLastReview()}
                className="press-scale inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-white/[0.1] bg-white/[0.03] px-2.5 text-[11.5px] font-medium text-ink hover:border-white/[0.22] disabled:opacity-40"
              >
                <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Undo{undoStack.length > 0 ? ` (${undoStack.length})` : ''}</span>
              </button>
            )}
          </div>
          {visible.length === 0 ? (
            <p data-testid="triage-empty" className="glass rounded-2xl p-5 text-[14px] text-subtle">No flagged samples.</p>
          ) : (
            <ul ref={grid} data-testid="contact-grid" className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">{visible.map(card)}</ul>
          )}
          <div className="mt-4 flex justify-end">
            <button type="button" data-testid="next-step" onClick={() => setStep(step === 2 ? 3 : 4)} className={PRIMARY}>
              {step === 2 ? 'Next: Flagged Triage' : 'Next: 5 Spot Checks'}
            </button>
          </div>
        </section>
      )}

      {step === 4 && (
        <section aria-label="5 Spot Checks" className="flex flex-col gap-4">
          {run.qcComplete ? (
            <p data-testid="qc-complete" className="glass flex items-center gap-2 rounded-2xl p-5 text-[14px] text-emerald-200">
              <Check className="h-5 w-5" aria-hidden="true" />
              QC is complete. {run.items.filter((i) => i.decision === 'rejected').length} of {progress.total} samples excluded.
            </p>
          ) : (
            <>
              {run.spotCheckIds ? (
                <>
                  <p className="text-[13px] text-muted">These samples were picked at random from the ones that are unflagged or accepted. Look at each one.</p>
                  <ul data-testid="spot-checks" className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
                    {run.spotCheckIds.map((id) => {
                      const { item, label } = samples.find((s) => s.item.sampleId === id)!;
                      const confirmed = run.confirmedSpotCheckIds.includes(id);
                      const blocker = acceptBlocker(run, item);
                      return (
                        <li key={item.artifactId} data-testid="spot-check-card" data-confirmed={confirmed} className="glass flex flex-col gap-2.5 rounded-2xl p-3.5">
                          <h4 className="text-[14px] font-semibold text-white">{label}</h4>
                          <SamplePreview run={run} item={item} label={label} large />
                          <Metrics item={item} />
                          {blocker && <p className="text-[12px] text-amber-200">{blocker}</p>}
                          {confirmed ? (
                            <p className="flex min-h-11 items-center gap-2 text-[13.5px] text-emerald-300"><Check className="h-4 w-4" aria-hidden="true" />Confirmed</p>
                          ) : (
                            <div className="mt-auto grid grid-cols-2 gap-1.5">
                              <button type="button" data-testid="spot-ok" aria-label={`${label} looks right`} disabled={blocker !== null} onClick={() => tryUpdate((r) => confirmSpotCheck(r, id))} className={SECONDARY}>Looks right</button>
                              <button type="button" data-testid="spot-problem" aria-label={`Found a problem in ${label}`} onClick={() => setDialog({ kind: 'problem', sampleId: id })} className={SECONDARY}>Found a problem</button>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </>
              ) : (
                <p data-testid="spot-waiting" className="glass rounded-2xl p-5 text-[14px] text-subtle">Spot checks are picked once every flagged sample has a decision.</p>
              )}
              <div className="flex flex-wrap items-center gap-3">
                <button type="button" data-testid="complete-qc" disabled={blockers.length > 0} onClick={() => tryUpdate(completeQc)} className={PRIMARY}>Mark QC complete</button>
                {blockers.length > 0 && <p data-testid="qc-blockers" className="text-[13px] text-muted">{blockers.join(' ')}</p>}
              </div>
            </>
          )}
        </section>
      )}

      <DesignPanel key={run.runId} run={run} onConfirm={(edits) => update((r) => confirmDesign(r, edits))} onUnblind={() => tryUpdate(unblindRun)} />

      {dialog && dialogSample && dialog.kind === 'fix' && (
        <FixDialog
          run={run}
          sample={dialogSample}
          suggested={initialFix?.sampleId === dialog.sampleId ? initialFix.params : {}}
          onClose={() => setDialog(null)}
          onApply={(params, scope) => void applyFix(dialog.sampleId, params, scope)}
          onSendBack={() => {
            setDialog(null);
            void record(dialog.sampleId, 'needs_revision', '');
          }}
        />
      )}
      {dialog && dialogSample && dialog.kind !== 'fix' && (
        <ReasonDialog
          title={dialog.kind === 'exclude' ? `Exclude ${dialogSample.label}?` : `What is wrong with ${dialogSample.label}?`}
          item={dialogSample.item}
          action={dialog.kind === 'exclude' ? 'Exclude' : 'Send to triage'}
          onClose={() => setDialog(null)}
          onSubmit={(reason) => {
            const targetId = dialog.sampleId;
            const kind = dialog.kind;
            const priorVisible = visible;
            setDialog(null);
            void record(targetId, kind === 'exclude' ? 'rejected' : 'needs_revision', reason).then((ok) => {
              if (!ok) return;
              if (kind === 'problem') setStep(3);
              else advanceFrom(targetId, priorVisible);
            });
          }}
        />
      )}
    </div>
  );
}
