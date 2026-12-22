import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { DISCIPLINE_TABS, type DisciplineFilter } from '../lib/studios';

interface DisciplineTabsProps {
  value: DisciplineFilter;
  counts: Record<DisciplineFilter, number>;
  onChange: (next: DisciplineFilter) => void;
}

export function DisciplineTabs({ value, counts, onChange }: DisciplineTabsProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const buttonRefs = useRef<Partial<Record<DisciplineFilter, HTMLButtonElement | null>>>({});
  const [pill, setPill] = useState<{ left: number; width: number } | null>(null);

  const measure = () => {
    const container = containerRef.current;
    const active = buttonRefs.current[value];
    if (!container || !active) return;
    if (active.offsetWidth > 0) {
      setPill({ left: active.offsetLeft, width: active.offsetWidth });
    }
  };

  useLayoutEffect(measure, [value, counts]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  });

  return (
    <div
      ref={containerRef}
      role="tablist"
      aria-label="Filter studios by discipline"
      className="no-scrollbar glass relative flex w-full gap-1 overflow-x-auto rounded-2xl p-1 sm:inline-flex sm:w-auto"
    >
      {pill && (
        <span
          aria-hidden="true"
          className="segmented-pill pointer-events-none absolute top-1 bottom-1 left-0 rounded-xl bg-white shadow-[0_6px_22px_rgba(0,0,0,0.4)]"
          style={{
            width: `${pill.width}px`,
            transform: `translate3d(${pill.left}px, 0, 0)`,
          }}
        />
      )}
      {DISCIPLINE_TABS.map((tab) => {
        const selected = tab.id === value;
        return (
          <button
            key={tab.id}
            ref={(el) => {
              buttonRefs.current[tab.id] = el;
            }}
            type="button"
            role="tab"
            id={`tab-${tab.id}`}
            aria-selected={selected}
            aria-controls="studio-grid"
            onClick={() => onChange(tab.id)}
            className={`press-scale relative z-10 inline-flex min-h-11 flex-1 shrink-0 items-center justify-center gap-2 rounded-xl px-2 text-[13.5px] font-medium sm:min-w-[76px] sm:flex-none sm:px-3.5 ${
              selected
                ? pill
                  ? 'text-obsidian'
                  : 'bg-white text-obsidian shadow-[0_4px_18px_rgba(0,0,0,0.35)]'
                : 'text-subtle hover:bg-white/[0.05] hover:text-white'
            }`}
          >
            {tab.label}
            <span
              className={`hidden rounded-md px-1.5 py-px font-mono text-[10.5px] transition-colors sm:inline ${
                selected ? 'bg-obsidian/10 text-obsidian/70' : 'bg-white/[0.07] text-muted'
              }`}
            >
              {counts[tab.id]}
            </span>
          </button>
        );
      })}
    </div>
  );
}
