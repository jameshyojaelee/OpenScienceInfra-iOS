import type { CSSProperties } from 'react';
import { ArrowUpRight, Hourglass } from 'lucide-react';
import { DISCIPLINE_LABEL, hexToRgba, type StudioEntry } from '../lib/studios';

export function StudioMonogram({ studio, size = 40 }: { studio: StudioEntry; size?: number }) {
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
        background: `linear-gradient(145deg, ${hexToRgba(studio.accentHex, 0.2)}, ${hexToRgba(studio.accentHex, 0.05)})`,
        boxShadow: `inset 0 0 0 1px ${hexToRgba(studio.accentHex, 0.3)}`,
      }}
    >
      {studio.name.slice(0, 2)}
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
  const extPreview = studio.supportedExtensions.slice(0, 4);
  const extMore = studio.supportedExtensions.length - extPreview.length;
  const style = {
    '--accent': accent,
    animationDelay: `${Math.min(index, 8) * 30}ms`,
  } as CSSProperties;

  return (
    <article
      data-testid="studio-card"
      data-slug={studio.slug}
      aria-labelledby={`studio-${studio.slug}-name`}
      className="studio-card glass animate-rise group relative flex flex-col overflow-hidden rounded-[20px] p-5"
      style={style}
    >
      {/* Subtle accent glow + top hairline */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute -top-24 -left-16 h-52 w-64 rounded-full opacity-55 blur-3xl transition-opacity duration-300 group-hover:opacity-85"
        style={{ background: hexToRgba(accent, 0.16) }}
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-6 top-0 h-px"
        style={{ background: `linear-gradient(90deg, transparent, ${hexToRgba(accent, 0.65)}, transparent)` }}
      />

      <div className="relative flex items-center gap-3">
        <StudioMonogram studio={studio} />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <h3 id={`studio-${studio.slug}-name`} className="truncate text-[16.5px] font-semibold tracking-[-0.02em] text-white">
              {studio.name}
            </h3>
            <span className="font-mono text-[10.5px] text-muted">v{studio.version}</span>
          </div>
          <div className="mt-1 flex items-center gap-1.5">
            <span
              className="font-mono text-[10px] font-medium tracking-wider uppercase"
              style={{ color: accent }}
            >
              {DISCIPLINE_LABEL[studio.discipline] ?? studio.discipline}
            </span>
            {!studio.bundled && (
              <span className="inline-flex items-center gap-1 rounded bg-amber-400/[0.1] px-1.5 py-0.5 font-mono text-[9.5px] text-amber-300 uppercase">
                <Hourglass className="h-2.5 w-2.5" aria-hidden="true" />
                Pending
              </span>
            )}
          </div>
        </div>
      </div>

      <p className="relative mt-3.5 text-[13.5px] leading-relaxed text-subtle">{studio.tagline}</p>

      <div className="relative mt-4 flex flex-wrap gap-1 font-mono text-[10px] text-muted">
        {extPreview.map((ext) => (
          <span key={ext} className="rounded-md border border-white/[0.06] bg-white/[0.025] px-1.5 py-0.5">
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
          className="press-scale flex min-h-10 w-full items-center justify-between rounded-xl border border-white/[0.1] bg-white/[0.04] px-3.5 text-[13px] font-medium text-white transition-colors hover:border-white/[0.22] hover:bg-white/[0.09]"
        >
          <span>Open {studio.name}</span>
          <ArrowUpRight className="h-4 w-4 text-muted transition-transform duration-200 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-white" aria-hidden="true" />
        </button>
      </div>
    </article>
  );
}
