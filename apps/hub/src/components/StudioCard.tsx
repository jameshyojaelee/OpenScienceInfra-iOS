import type { CSSProperties, ReactNode } from 'react';
import { ArrowUpRight, Camera, CircleCheck, Clapperboard, Hourglass, PenTool } from 'lucide-react';
import { DISCIPLINE_LABEL, hexToRgba, type StudioEntry } from '../lib/studios';

export function StudioMonogram({ studio, size = 44 }: { studio: StudioEntry; size?: number }) {
  if (studio.icon) {
    return (
      <img
        src={studio.icon}
        alt=""
        width={size}
        height={size}
        className="shrink-0 rounded-xl"
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 items-center justify-center rounded-xl font-semibold tracking-[-0.03em]"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.4,
        color: studio.accentHex,
        background: `linear-gradient(145deg, ${hexToRgba(studio.accentHex, 0.22)}, ${hexToRgba(studio.accentHex, 0.06)})`,
        boxShadow: `inset 0 0 0 1px ${hexToRgba(studio.accentHex, 0.35)}`,
      }}
    >
      {studio.name.slice(0, 2)}
    </span>
  );
}

function CapabilityPill({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.09] bg-white/[0.035] px-2.5 py-1 text-[11.5px] text-subtle">
      {icon}
      {label}
    </span>
  );
}

interface StudioCardProps {
  studio: StudioEntry;
  index: number;
  onLaunch: (studio: StudioEntry) => void;
}

export function StudioCard({ studio, index, onLaunch }: StudioCardProps) {
  const accent = studio.accentHex;
  const extPreview = studio.supportedExtensions.slice(0, 5);
  const extMore = studio.supportedExtensions.length - extPreview.length;
  const style = {
    '--accent': accent,
    animationDelay: `${Math.min(index, 8) * 35}ms`,
  } as CSSProperties;

  return (
    <article
      data-testid="studio-card"
      data-slug={studio.slug}
      aria-labelledby={`studio-${studio.slug}-name`}
      className="studio-card glass animate-rise group relative flex flex-col overflow-hidden rounded-[22px] p-4 sm:p-5"
      style={style}
    >
      {/* Accent glow + top hairline */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute -top-24 -left-16 h-56 w-72 rounded-full opacity-80 blur-3xl"
        style={{ background: hexToRgba(accent, 0.2) }}
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-6 top-0 h-px"
        style={{ background: `linear-gradient(90deg, transparent, ${hexToRgba(accent, 0.75)}, transparent)` }}
      />

      <div className="relative flex items-start gap-3">
        <StudioMonogram studio={studio} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 id={`studio-${studio.slug}-name`} className="truncate text-[17px] font-semibold tracking-[-0.02em] text-white">
              {studio.name}
            </h3>
            <span className="font-mono text-[10.5px] text-muted">v{studio.version}</span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <span
              className="rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium tracking-wider uppercase"
              style={{ color: accent, background: hexToRgba(accent, 0.12) }}
            >
              {DISCIPLINE_LABEL[studio.discipline] ?? studio.discipline}
            </span>
            {studio.bundled ? (
              <span className="inline-flex items-center gap-1 rounded-md bg-emerald-400/[0.1] px-1.5 py-0.5 font-mono text-[10px] font-medium tracking-wider text-emerald-300 uppercase">
                <CircleCheck className="h-3 w-3" aria-hidden="true" />
                Bundled
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-md bg-amber-400/[0.1] px-1.5 py-0.5 font-mono text-[10px] font-medium tracking-wider text-amber-300 uppercase">
                <Hourglass className="h-3 w-3" aria-hidden="true" />
                Pending build
              </span>
            )}
          </div>
        </div>
      </div>

      <p className="relative mt-4 text-[14.5px] leading-snug text-ink">{studio.tagline}</p>
      {studio.replaces && (
        <p className="relative mt-1.5 text-[12.5px] text-muted">
          Replaces <span className="text-subtle">{studio.replaces}</span>
        </p>
      )}

      <div className="relative mt-3.5 flex flex-wrap gap-1.5">
        {studio.supportsApplePencil && (
          <CapabilityPill icon={<PenTool className="h-3 w-3" aria-hidden="true" />} label="Apple Pencil" />
        )}
        {studio.requiresCamera && <CapabilityPill icon={<Camera className="h-3 w-3" aria-hidden="true" />} label="Camera" />}
        {studio.requiresVideoExport && (
          <CapabilityPill icon={<Clapperboard className="h-3 w-3" aria-hidden="true" />} label="Video export" />
        )}
      </div>

      <div className="relative mt-3 flex flex-wrap gap-1 font-mono text-[10.5px] text-muted">
        {extPreview.map((ext) => (
          <span key={ext} className="rounded bg-white/[0.04] px-1.5 py-0.5">
            .{ext}
          </span>
        ))}
        {extMore > 0 && <span className="px-1 py-0.5">+{extMore}</span>}
      </div>

      <div className="relative mt-auto pt-4">
        <button
          type="button"
          onClick={() => onLaunch(studio)}
          aria-label={`Open ${studio.name}`}
          className="press-scale flex min-h-11 w-full items-center justify-between rounded-xl border px-4 text-[14px] font-semibold"
          style={
            studio.bundled
              ? { background: accent, borderColor: accent, color: '#050608' }
              : { background: 'rgba(255,255,255,0.04)', borderColor: 'rgba(255,255,255,0.12)', color: '#eef1f6' }
          }
        >
          <span>Open {studio.name}</span>
          <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </article>
  );
}
