import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { HandoffPayload } from '@osi/mobile-kit';
import {
  Compass,
  CornerDownLeft,
  FileText,
  Inbox,
  Layers,
  LayoutGrid,
  Plug,
  Search,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react';
import { isOsiDesktopHost } from '../lib/platform';
import { verifyHandoffProvenance } from '../lib/provenance';
import { baseName, isRemoteUrl } from '../lib/routing';
import { isBlinded, studioName, type HubRun } from '../lib/runs';
import { DISCIPLINE_LABEL, findStudio, hexToRgba, type StudioEntry } from '../lib/studios';
import { formatBytes, type VaultFileView, type VaultGroup } from '../lib/vault';
import { AUTO_UI_PACKS, type AutoUiPackSpec } from './AutoUiRenderer';

export type CommandSwitchableView = 'home' | 'store' | 'autoui' | 'ledger' | 'mission-control';

export type CommandCategory = 'studios' | 'tools' | 'runs' | 'handoffs' | 'vault' | 'views';

const CATEGORY_LABEL: Readonly<Record<CommandCategory, string>> = {
  studios: 'Studios',
  tools: 'Catalog Auto-UI Tools',
  runs: 'Active Runs',
  handoffs: 'Handoff Inbox',
  vault: 'Vault Files',
  views: 'Quick Views',
};

const CATEGORY_ORDER: readonly CommandCategory[] = [
  'studios',
  'tools',
  'runs',
  'handoffs',
  'vault',
  'views',
];

const CATEGORY_TIE_BONUS: Readonly<Record<CommandCategory, number>> = {
  views: 6,
  studios: 5,
  tools: 4,
  runs: 3,
  handoffs: 2,
  vault: 1,
};

const MAX_QUERY_CHARS = 200;
const MAX_EMPTY_QUERY_VAULT_ITEMS = 16;
const MAX_SEARCH_RESULTS = 50;

/** C0/C1 control chars + Unicode bidi override / zero-width spoofing chars (Trojan Source / RLO). */
// eslint-disable-next-line no-control-regex
const CONTROL_OR_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;
// eslint-disable-next-line no-control-regex
const STRIP_UNSAFE_DISPLAY_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;

function stripUnpairedSurrogates(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i]! + input[i + 1]!;
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += input[i]!;
    }
  }
  return out;
}

/**
 * Scrub untrusted file/run/handoff display strings and queries:
 * - removes unpaired UTF-16 surrogates, C0/C1 control bytes, null bytes, and Unicode RLO/bidi spoofing chars;
 * - normalizes whitespace to single spaces;
 * - caps code-point length without splitting surrogate pairs.
 */
export function sanitizeDisplayText(value: unknown, maxLength = 140): string {
  if (typeof value !== 'string') return '';
  const wellFormed = stripUnpairedSurrogates(value);
  const cleaned = wellFormed
    .replace(/[\t\r\n]+/g, ' ')
    .replace(STRIP_UNSAFE_DISPLAY_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const codePoints = Array.from(cleaned);
  if (maxLength > 0 && codePoints.length > maxLength) {
    return `${codePoints.slice(0, Math.max(1, maxLength - 1)).join('')}…`;
  }
  return cleaned;
}

/** Validate a studio slug before forwarding to `launch(...)`. */
export function sanitizeStudioSlug(slug: unknown): string | null {
  if (typeof slug !== 'string') return null;
  if (CONTROL_OR_BIDI_RE.test(slug)) return null;
  const normalized = slug.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(normalized) ? normalized : null;
}

/** Validate an Auto-UI pack/capability identifier while preserving its declared casing. */
export function sanitizeCapabilityId(id: unknown): string | null {
  if (typeof id !== 'string') return null;
  if (CONTROL_OR_BIDI_RE.test(id)) return null;
  const trimmed = id.trim();
  if (!trimmed || trimmed.includes('..')) return null;
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed) ? trimmed : null;
}

/** Validate a handoff identifier before placing it in launch options / query params. */
export function sanitizeHandoffId(handoffId: unknown): string | null {
  if (typeof handoffId !== 'string') return null;
  if (CONTROL_OR_BIDI_RE.test(handoffId)) return null;
  const trimmed = handoffId.trim();
  if (!trimmed || trimmed.includes('..')) return null;
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(trimmed) ? trimmed : null;
}

/**
 * Validate a Vault file path before forwarding to `openVaultFile`:
 * - rejects control chars, null bytes, bidi overrides, protocol-relative URLs, and arbitrary URI schemes
 *   (`javascript:`, `data:`, `http:`, `https:`, `file:`, `vbscript:`), permitting only local paths and `preview://`;
 * - rejects raw or percent-encoded `.` / `..` path traversal segments.
 */
export function sanitizeVaultFilePath(rawPath: unknown): string | null {
  if (typeof rawPath !== 'string') return null;
  if (rawPath.length === 0 || rawPath.length > 1024) return null;
  if (CONTROL_OR_BIDI_RE.test(rawPath)) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (/^(?:\/\/|\\\\)/.test(trimmed)) return null;

  let pathBody = trimmed;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    const rest = schemeMatch[2]!;
    if (scheme !== 'preview' || !rest.startsWith('//') || rest.startsWith('///')) {
      return null;
    }
    pathBody = rest.slice(2);
    if (!pathBody) return null;
  }

  const segments = pathBody.replace(/\\/g, '/').split('/');
  // Block single- or multi-percent-encoded dots, path separators, or control bytes (`%2e`, `%252e`, `%2f`, `%5c`, `%00`..`%1f`, `%7f`),
  // while permitting literal `%` in scientific filenames like `10%_FBS_growth.csv`.
  const encodedTraversalOrCtrlRe = /%(?:25)*(?:0[0-9a-f]|1[0-9a-f]|7f|2e|2f|5c)/i;
  for (const seg of segments) {
    if (!seg) continue;
    if (seg === '.' || seg === '..') return null;
    if (encodedTraversalOrCtrlRe.test(seg)) return null;
  }
  return trimmed;
}

/** Guard CSS hex accent colors against style injection. */
export function sanitizeAccentHex(hex: unknown): string {
  if (typeof hex !== 'string') return '#8a94a6';
  const trimmed = hex.trim();
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(trimmed) ? trimmed : '#8a94a6';
}

/** True when keyboard focus is inside an editable form control or `contenteditable` region. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof Element)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  const editableAncestor = target.closest(
    'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
  );
  return editableAncestor !== null;
}

export interface CommandPaletteItem {
  id: string;
  category: CommandCategory;
  title: string;
  subtitle: string;
  metaBadge: string;
  accentHex: string;
  keywords: readonly string[];
  /** Compact identifiers eligible for character-subsequence fuzzy matching (title is always eligible). */
  fuzzyTargets: readonly string[];
  onSelect: () => void;
}

/**
 * Deterministic linear-time subsequence fuzzy scorer (never uses `RegExp` on user input).
 * Rewards consecutive character runs and word-boundary hits; rejects overly dispersed matches.
 */
function scoreSubsequence(token: string, candidate: string): number {
  if (token.length < 2 || candidate.length === 0 || token.length > candidate.length) return 0;
  let tIdx = 0;
  let firstMatch = -1;
  let prevMatch = -2;
  let consecutive = 0;
  let boundaryHits = 0;

  for (let cIdx = 0; cIdx < candidate.length && tIdx < token.length; cIdx += 1) {
    if (candidate.charCodeAt(cIdx) === token.charCodeAt(tIdx)) {
      if (firstMatch === -1) firstMatch = cIdx;
      if (cIdx === prevMatch + 1) consecutive += 1;
      if (cIdx === 0) {
        boundaryHits += 1;
      } else {
        const prevChar = candidate[cIdx - 1]!;
        if (prevChar === ' ' || prevChar === '-' || prevChar === '_' || prevChar === '.') {
          boundaryHits += 1;
        }
      }
      prevMatch = cIdx;
      tIdx += 1;
    }
  }

  if (tIdx < token.length || firstMatch < 0) return 0;
  const span = prevMatch - firstMatch + 1;
  if (span > token.length * 3 + 4) return 0;
  const gaps = span - token.length;
  return Math.max(10, 28 + consecutive * 6 + boundaryHits * 5 - gaps * 2 - Math.min(firstMatch, 8));
}

function scoreTokenAgainstField(token: string, fieldLower: string, weight: number, allowFuzzy: boolean): number {
  if (!fieldLower) return 0;
  if (fieldLower === token) return Math.round(140 * weight);
  if (fieldLower.startsWith(token)) return Math.round(108 * weight);

  const words = fieldLower.split(/[\s./_-]+/);
  for (const word of words) {
    if (word === token) return Math.round(102 * weight);
    if (word.startsWith(token)) return Math.round(86 * weight);
  }

  const subIdx = fieldLower.indexOf(token);
  if (subIdx >= 0) {
    return Math.round((68 - Math.min(subIdx, 18)) * weight);
  }

  if (allowFuzzy && fieldLower.length <= 48) {
    const fuzzy = scoreSubsequence(token, fieldLower);
    if (fuzzy > 0) return Math.round(fuzzy * weight);
  }
  return 0;
}

/**
 * Score a command item against a user query. Returns `0` when the item does not match.
 * Multi-token queries require EVERY whitespace-delimited token to match (`AND` semantics).
 */
export function scoreCommandItem(
  item: Pick<CommandPaletteItem, 'category' | 'title' | 'subtitle' | 'keywords' | 'fuzzyTargets'>,
  rawQuery: string,
): number {
  const cleanQuery = sanitizeDisplayText(rawQuery, MAX_QUERY_CHARS).toLowerCase();
  if (!cleanQuery) return 1;

  const tokens = cleanQuery
    .split(/[\s/]+/)
    .map((t) => t.replace(/^\.+/, ''))
    .filter(Boolean);
  if (tokens.length === 0) return 0;

  const titleLower = item.title.toLowerCase();
  const subtitleLower = item.subtitle.toLowerCase();
  const keywordsLower = item.keywords.map((k) => k.toLowerCase()).filter(Boolean);
  const fuzzyLower = item.fuzzyTargets.map((k) => k.toLowerCase()).filter(Boolean);

  let total = 0;
  for (const token of tokens) {
    let best = scoreTokenAgainstField(token, titleLower, 1.0, true);
    for (const target of fuzzyLower) {
      best = Math.max(best, scoreTokenAgainstField(token, target, 0.9, true));
    }
    for (const kw of keywordsLower) {
      best = Math.max(best, scoreTokenAgainstField(token, kw, 0.82, false));
    }
    best = Math.max(best, scoreTokenAgainstField(token, subtitleLower, 0.65, false));

    if (best <= 0) return 0;
    total += best;
  }

  return total + CATEGORY_TIE_BONUS[item.category];
}

export interface CommandPaletteSection {
  category: CommandCategory;
  label: string;
  items: CommandPaletteItem[];
}

export function filterAndGroupCommandItems(
  allItems: readonly CommandPaletteItem[],
  rawQuery: string,
): CommandPaletteSection[] {
  const cleanQuery = sanitizeDisplayText(rawQuery, MAX_QUERY_CHARS);
  if (!cleanQuery) {
    let vaultCount = 0;
    const byCategory = new Map<CommandCategory, CommandPaletteItem[]>();
    for (const item of allItems) {
      if (item.category === 'vault') {
        if (vaultCount >= MAX_EMPTY_QUERY_VAULT_ITEMS) continue;
        vaultCount += 1;
      }
      const bucket = byCategory.get(item.category);
      if (bucket) bucket.push(item);
      else byCategory.set(item.category, [item]);
    }
    return CATEGORY_ORDER.flatMap((cat) => {
      const items = byCategory.get(cat);
      return items && items.length > 0 ? [{ category: cat, label: CATEGORY_LABEL[cat], items }] : [];
    });
  }

  const scored: Array<{ item: CommandPaletteItem; score: number; index: number }> = [];
  for (let i = 0; i < allItems.length; i += 1) {
    const item = allItems[i]!;
    const score = scoreCommandItem(item, cleanQuery);
    if (score > 0) scored.push({ item, score, index: i });
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const top = scored.slice(0, MAX_SEARCH_RESULTS);

  const sectionMap = new Map<CommandCategory, { maxScore: number; firstIndex: number; items: CommandPaletteItem[] }>();
  for (const entry of top) {
    const existing = sectionMap.get(entry.item.category);
    if (existing) {
      existing.items.push(entry.item);
    } else {
      sectionMap.set(entry.item.category, {
        maxScore: entry.score,
        firstIndex: entry.index,
        items: [entry.item],
      });
    }
  }

  return [...sectionMap.entries()]
    .sort(([, a], [, b]) => b.maxScore - a.maxScore || a.firstIndex - b.firstIndex)
    .map(([category, group]) => ({
      category,
      label: CATEGORY_LABEL[category],
      items: group.items,
    }));
}

function isNativeTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  studios: readonly StudioEntry[];
  autoUiPacks?: readonly AutoUiPackSpec[];
  runs: readonly HubRun[];
  vaultGroups: readonly VaultGroup[];
  handoffs: readonly HandoffPayload[];
  currentView: 'home' | 'contact-sheet' | 'store' | 'autoui' | 'ledger' | 'mission-control';
  strictOffline: boolean;
  onLaunchStudio: (slug: string) => void;
  onOpenAutoUiTool: (packId: string, capabilityId: string) => void;
  onOpenRun: (run: HubRun) => void;
  onOpenVaultFile: (view: VaultFileView) => void;
  onOpenHandoff: (handoff: HandoffPayload) => void;
  onSwitchView: (view: CommandSwitchableView) => void;
  onOpenConnectAi: () => void;
}

export function CommandPalette({
  open,
  onOpenChange,
  studios,
  autoUiPacks = AUTO_UI_PACKS,
  runs,
  vaultGroups,
  handoffs,
  currentView,
  strictOffline,
  onLaunchStudio,
  onOpenAutoUiTool,
  onOpenRun,
  onOpenVaultFile,
  onOpenHandoff,
  onSwitchView,
  onOpenConnectAi,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const inputId = `${baseId}-search`;

  const closePalette = useCallback(() => {
    onOpenChange(false);
  }, [onOpenChange]);

  // Global keyboard shortcuts: Cmd+K / Ctrl+K toggle anywhere; `/` opens when outside editable fields & modals.
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;

      const isModK =
        (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k';
      if (isModK) {
        if (e.repeat) return;
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(!open);
        return;
      }

      if (open && e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onOpenChange(false);
        return;
      }

      if (
        !open &&
        !e.repeat &&
        e.key === '/' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.defaultPrevented
      ) {
        if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) {
          return;
        }
        if (document.querySelector('[role="dialog"][aria-modal="true"]') !== null) {
          return;
        }
        e.preventDefault();
        onOpenChange(true);
      }
    };

    document.addEventListener('keydown', onGlobalKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onGlobalKeyDown, true);
    };
  }, [open, onOpenChange]);

  // Capture focus prior to opening, auto-focus combobox input, and restore focus on close.
  useLayoutEffect(() => {
    if (open) {
      const currentActive = document.activeElement;
      if (
        currentActive instanceof HTMLElement &&
        currentActive !== document.body &&
        !dialogRef.current?.contains(currentActive)
      ) {
        previousFocusRef.current = currentActive;
      }
      setQuery('');
      setActiveIndex(0);
      inputRef.current?.focus();
      return;
    }

    const toRestore = previousFocusRef.current;
    previousFocusRef.current = null;
    if (toRestore && document.contains(toRestore)) {
      const openModalDialogs = Array.from(
        document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'),
      );
      const canRestoreFocus =
        openModalDialogs.length === 0 ||
        openModalDialogs.some((dlg) => dlg.contains(toRestore));
      if (canRestoreFocus) {
        toRestore.focus();
      }
    }
  }, [open]);

  const allItems = useMemo<CommandPaletteItem[]>(() => {
    const items: CommandPaletteItem[] = [];

    // 1. Bundled & registered Studios
    for (const studio of studios) {
      const safeSlug = sanitizeStudioSlug(studio.slug);
      if (!safeSlug) continue;
      const safeName = sanitizeDisplayText(studio.name, 80) || safeSlug;
      const safeTagline = sanitizeDisplayText(studio.tagline, 140);
      const safeReplaces = sanitizeDisplayText(studio.replaces, 100);
      const accent = sanitizeAccentHex(studio.accentHex);
      const isRemoteLaunch =
        studio.bundled &&
        !isOsiDesktopHost() &&
        ((studio.deliveryMode === 'r2-lazy' && !isNativeTauriRuntime()) ||
          isRemoteUrl(studio.entry));
      const metaBadge = !studio.bundled
        ? 'Pending'
        : strictOffline && isRemoteLaunch
          ? 'Offline blocked'
          : DISCIPLINE_LABEL[studio.discipline];

      const cleanExts = studio.supportedExtensions
        .map((ext) => sanitizeDisplayText(ext, 24).replace(/^\./, '').toLowerCase())
        .filter(Boolean);

      items.push({
        id: `studio:${safeSlug}`,
        category: 'studios',
        title: safeName,
        subtitle: safeTagline,
        metaBadge,
        accentHex: accent,
        keywords: [
          safeSlug,
          studio.discipline,
          DISCIPLINE_LABEL[studio.discipline],
          safeReplaces,
          ...cleanExts,
        ],
        fuzzyTargets: [safeSlug, ...cleanExts.slice(0, 6)],
        onSelect: () => {
          onOpenChange(false);
          onLaunchStudio(safeSlug);
        },
      });
    }

    // 2. Catalog Auto-UI Tools (e.g. `lab-skills`)
    for (const pack of autoUiPacks) {
      const safePackId = sanitizeCapabilityId(pack.id);
      if (!safePackId) continue;
      const safePackName = sanitizeDisplayText(pack.name, 60) || safePackId;
      const accent = sanitizeAccentHex(pack.accentHex);
      for (const cap of pack.capabilities) {
        const safeCapId = sanitizeCapabilityId(cap.id);
        if (!safeCapId) continue;
        const safeTitle = sanitizeDisplayText(cap.title, 100) || safeCapId;
        const safeTool = sanitizeDisplayText(cap.tool, 60);
        const safeDesc = sanitizeDisplayText(cap.description, 120);
        items.push({
          id: `tool:${safePackId}:${safeCapId}`,
          category: 'tools',
          title: safeTitle,
          subtitle: `${safePackName} · ${safeTool}${safeDesc ? ` — ${safeDesc}` : ''}`,
          metaBadge: safePackId,
          accentHex: accent,
          keywords: [
            safePackId,
            safePackName,
            safeCapId,
            safeTool,
            safeDesc,
            pack.discipline,
            'autoui',
            'auto-ui',
            'catalog',
            'tool',
          ],
          fuzzyTargets: [safeCapId, safeTool, safePackId],
          onSelect: () => {
            onOpenChange(false);
            onOpenAutoUiTool(safePackId, safeCapId);
          },
        });
      }
    }

    // 3. Active Runs (opening in Blinded Contact Sheet QC)
    // Privacy invariant: NEVER index sample filenames or conditions while `isBlinded(run)` is true.
    for (const run of runs) {
      const safeRunId = sanitizeDisplayText(run.runId, 80);
      if (!safeRunId) continue;
      const runBlinded = isBlinded(run);
      const safeTitle = sanitizeDisplayText(run.title, 120) || safeRunId;
      const ownerName = sanitizeDisplayText(studioName(run.studioSlug), 60);
      const ownerStudio = findStudio(studios, run.studioSlug);
      const accent = sanitizeAccentHex(ownerStudio?.accentHex ?? '#60a5fa');
      const count = run.items.length;
      const subtitle = `${ownerName} · ${count} sample${count === 1 ? '' : 's'} · ${run.studyState}${
        runBlinded ? ' · Blinded' : ''
      }`;
      const unblindedFileTokens = runBlinded
        ? []
        : run.items.slice(0, 24).map((it) => sanitizeDisplayText(it.fileName, 80));

      items.push({
        id: `run:${safeRunId}`,
        category: 'runs',
        title: safeTitle,
        subtitle,
        metaBadge: 'Contact Sheet',
        accentHex: accent,
        keywords: [
          safeRunId,
          run.studioSlug,
          ownerName,
          run.studyState,
          'run',
          'contact sheet',
          'qc',
          ...unblindedFileTokens,
        ],
        fuzzyTargets: [safeRunId, ownerName],
        onSelect: () => {
          onOpenChange(false);
          onOpenRun(run);
        },
      });
    }

    // 4. Handoff Inbox Items (`openHandoff`) — quarantine invalid/tampered digests
    for (const handoff of handoffs) {
      if (verifyHandoffProvenance(handoff).status === 'invalid') continue;
      const safeId = sanitizeHandoffId(handoff.handoffId);
      const safeTo = sanitizeStudioSlug(handoff.toStudio);
      if (!safeId || !safeTo) continue;
      const targetStudio = findStudio(studios, safeTo);
      if (!targetStudio) continue;
      const fromStudio = findStudio(studios, handoff.fromStudio);
      const fromLabel = sanitizeDisplayText(fromStudio?.name ?? handoff.fromStudio, 48) || 'Studio';
      const toLabel = sanitizeDisplayText(targetStudio.name, 48) || targetStudio.slug;
      const safeFileName = sanitizeDisplayText(handoff.fileName, 96);
      const safeLabel = sanitizeDisplayText(handoff.label, 120) || safeFileName || safeId;
      const safeMime = sanitizeDisplayText(handoff.mimeType, 80);

      items.push({
        id: `handoff:${safeId}`,
        category: 'handoffs',
        title: safeLabel,
        subtitle: `${fromLabel} → ${toLabel}${safeFileName ? ` · ${safeFileName}` : ''}`,
        metaBadge: `Open in ${toLabel}`,
        accentHex: sanitizeAccentHex(targetStudio.accentHex),
        keywords: [
          safeId,
          safeLabel,
          safeFileName,
          safeMime,
          fromLabel,
          toLabel,
          targetStudio.slug,
          'handoff',
          'inbox',
        ],
        fuzzyTargets: [safeFileName, toLabel],
        onSelect: () => {
          onOpenChange(false);
          onOpenHandoff({
            ...handoff,
            handoffId: safeId,
            toStudio: targetStudio.slug,
          });
        },
      });
    }

    // 5. Vault Files (`openVaultFile`)
    for (const group of vaultGroups) {
      const safeFolder = sanitizeDisplayText(group.folder, 48) || 'Vault';
      for (const viewItem of group.files) {
        if (!viewItem.studio) continue;
        const safeTargetSlug = sanitizeStudioSlug(viewItem.studio.slug);
        const safePath = sanitizeVaultFilePath(viewItem.file.path);
        if (!safeTargetSlug || !safePath) continue;

        const safeName =
          sanitizeDisplayText(viewItem.file.name || baseName(safePath), 120) || 'Vault file';
        const safeExt = sanitizeDisplayText(viewItem.file.extension, 24)
          .replace(/^\./, '')
          .toLowerCase();
        const safeStudioName = sanitizeDisplayText(viewItem.studio.name, 48) || safeTargetSlug;
        const sizeLabel = formatBytes(viewItem.file.sizeBytes);

        items.push({
          id: `vault:${safePath}`,
          category: 'vault',
          title: safeName,
          subtitle: `/Vault/${safeFolder}${sizeLabel ? ` · ${sizeLabel}` : ''}`,
          metaBadge: `Open in ${safeStudioName}`,
          accentHex: sanitizeAccentHex(viewItem.studio.accentHex),
          keywords: [
            safeName,
            safeExt,
            safeFolder,
            safeStudioName,
            safeTargetSlug,
            'vault',
            'file',
          ],
          fuzzyTargets: [safeName, safeExt],
          onSelect: () => {
            onOpenChange(false);
            onOpenVaultFile({
              ...viewItem,
              file: {
                ...viewItem.file,
                path: safePath,
              },
            });
          },
        });
      }
    }

    // 6. Quick View Switches (`Studios`, `Catalog`, `Tools`, `Connect AI`)
    items.push(
      {
        id: 'view:studios',
        category: 'views',
        title: 'Studios',
        subtitle: 'Switch to studio launcher, drop strip, handoffs & vault',
        metaBadge: currentView === 'home' ? 'Active' : 'View',
        accentHex: '#eef1f6',
        keywords: ['studios', 'home', 'launcher', 'workspace', 'view'],
        fuzzyTargets: ['studios', 'home'],
        onSelect: () => {
          onOpenChange(false);
          onSwitchView('home');
        },
      },
      {
        id: 'view:catalog',
        category: 'views',
        title: 'Catalog',
        subtitle: 'Browse verified packages, web bundles & Auto-UI tools',
        metaBadge: currentView === 'store' ? 'Active' : 'View',
        accentHex: '#60a5fa',
        keywords: ['catalog', 'store', 'packages', 'registry', 'view'],
        fuzzyTargets: ['catalog', 'store'],
        onSelect: () => {
          onOpenChange(false);
          onSwitchView('store');
        },
      },
      {
        id: 'view:tools',
        category: 'views',
        title: 'Tools',
        subtitle: 'Open schema-driven Auto-UI tool runner',
        metaBadge: currentView === 'autoui' ? 'Active' : 'View',
        accentHex: '#0072B2',
        keywords: ['tools', 'autoui', 'auto-ui', 'lab-skills', 'runner', 'view'],
        fuzzyTargets: ['tools', 'autoui'],
        onSelect: () => {
          onOpenChange(false);
          onSwitchView('autoui');
        },
      },
      {
        id: 'view:ledger',
        category: 'views',
        title: 'Ledger & Provenance',
        subtitle: 'Inspect hash-chained attempts.jsonl and verified Methods counts',
        metaBadge: currentView === 'ledger' ? 'Active' : 'View',
        accentHex: '#10b981',
        keywords: ['ledger', 'provenance', 'attempts', 'audit', 'methods', 'hash', 'view'],
        fuzzyTargets: ['ledger', 'provenance'],
        onSelect: () => {
          onOpenChange(false);
          onSwitchView('ledger');
        },
      },
      {
        id: 'view:mission-control',
        category: 'views',
        title: 'Mission Control',
        subtitle: 'Parallel agent threads, Dual Diff, Slurm HPC & Companion approvals',
        metaBadge: currentView === 'mission-control' ? 'Active' : 'View',
        accentHex: '#38bdf8',
        keywords: ['mission control', 'parallel', 'worktree', 'slurm', 'hpc', 'diff', 'companion', 'agent', 'view'],
        fuzzyTargets: ['mission', 'slurm', 'hpc'],
        onSelect: () => {
          onOpenChange(false);
          onSwitchView('mission-control');
        },
      },
      {
        id: 'view:connect-ai',
        category: 'views',
        title: 'Connect AI',
        subtitle: 'Configure MCP agents and local-first privacy guardrails',
        metaBadge: 'Dialog',
        accentHex: '#34d399',
        keywords: ['connect ai', 'mcp', 'agent', 'assistant', 'privacy', 'wizard'],
        fuzzyTargets: ['connectai', 'mcp'],
        onSelect: () => {
          onOpenChange(false);
          onOpenConnectAi();
        },
      },
    );

    return items;
  }, [
    autoUiPacks,
    currentView,
    handoffs,
    onLaunchStudio,
    onOpenAutoUiTool,
    onOpenChange,
    onOpenConnectAi,
    onOpenHandoff,
    onOpenRun,
    onOpenVaultFile,
    onSwitchView,
    runs,
    strictOffline,
    studios,
    vaultGroups,
  ]);

  const sections = useMemo(() => filterAndGroupCommandItems(allItems, query), [allItems, query]);
  const flatItems = useMemo(() => sections.flatMap((s) => s.items), [sections]);

  const clampedActiveIndex =
    flatItems.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), flatItems.length - 1);
  const activeItem = clampedActiveIndex >= 0 ? flatItems[clampedActiveIndex] ?? null : null;

  useEffect(() => {
    if (!open || !activeItem) return;
    const el = optionRefs.current.get(activeItem.id);
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeItem]);

  const optionDomId = useCallback(
    (itemId: string, index: number) =>
      `${baseId}-opt-${index}-${itemId.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
    [baseId],
  );

  const handleDialogKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (flatItems.length > 0) {
        setActiveIndex((prev) => {
          const base = Math.min(Math.max(prev, 0), flatItems.length - 1);
          return (base + 1) % flatItems.length;
        });
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (flatItems.length > 0) {
        setActiveIndex((prev) => {
          const base = Math.min(Math.max(prev, 0), flatItems.length - 1);
          return (base - 1 + flatItems.length) % flatItems.length;
        });
      }
      return;
    }

    if (e.key === 'Enter') {
      // Allow native click when user tabbed onto Clear / Close button instead of combobox input.
      if (e.target !== inputRef.current && e.target instanceof HTMLButtonElement) {
        return;
      }
      e.preventDefault();
      if (activeItem) {
        activeItem.onSelect();
      }
      return;
    }

    if (e.key === 'Tab') {
      const container = dialogRef.current;
      if (!container) return;
      const focusable = Array.from(
        container.querySelectorAll<HTMLElement>(
          'input:not([disabled]), button:not([disabled]):not([tabindex="-1"])',
        ),
      );
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const activeEl = document.activeElement as HTMLElement | null;

      if (!activeEl || !container.contains(activeEl)) {
        e.preventDefault();
        first.focus();
        return;
      }
      if (e.shiftKey && activeEl === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && activeEl === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  if (!open) return null;

  const indexById = new Map<string, number>();
  for (let i = 0; i < flatItems.length; i += 1) {
    indexById.set(flatItems[i]!.id, i);
  }

  const renderCategoryIcon = (item: CommandPaletteItem) => {
    if (item.category === 'studios') {
      return (
        <span
          aria-hidden="true"
          className="h-2.5 w-2.5 rounded-full"
          style={{ backgroundColor: item.accentHex }}
        />
      );
    }
    if (item.category === 'tools') return <Terminal className="h-3.5 w-3.5" aria-hidden="true" />;
    if (item.category === 'runs') return <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />;
    if (item.category === 'handoffs') return <Inbox className="h-3.5 w-3.5" aria-hidden="true" />;
    if (item.category === 'vault') return <FileText className="h-3.5 w-3.5" aria-hidden="true" />;
    if (item.id === 'view:connect-ai') return <Plug className="h-3.5 w-3.5" aria-hidden="true" />;
    if (item.id === 'view:catalog') return <Compass className="h-3.5 w-3.5" aria-hidden="true" />;
    if (item.id === 'view:tools') return <Terminal className="h-3.5 w-3.5" aria-hidden="true" />;
    return <Layers className="h-3.5 w-3.5" aria-hidden="true" />;
  };

  return (
    <div
      data-testid="command-palette-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault();
          closePalette();
        }
      }}
      className="fixed inset-0 z-[75] flex items-start justify-center bg-black/78 px-3 pt-[9vh] pb-6 backdrop-blur-md sm:px-4 sm:pt-[13vh]"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command Palette"
        data-testid="command-palette"
        onKeyDown={handleDialogKeyDown}
        className="w-full max-w-[620px] overflow-hidden rounded-2xl border border-white/[0.1] bg-[#050608] text-ink shadow-[0_32px_90px_rgba(0,0,0,0.85),inset_0_1px_0_rgba(255,255,255,0.07)]"
      >
        <div className="flex items-center gap-2.5 border-b border-white/[0.07] px-3.5 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls={listboxId}
            aria-activedescendant={
              activeItem ? optionDomId(activeItem.id, clampedActiveIndex) : undefined
            }
            aria-label="Search studios, tools, runs, vault, and handoffs"
            data-testid="command-palette-input"
            value={query}
            maxLength={MAX_QUERY_CHARS}
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            placeholder="Search studios, tools, runs, vault, handoffs…"
            onChange={(e) => {
              setQuery(e.target.value.slice(0, MAX_QUERY_CHARS));
              setActiveIndex(0);
            }}
            className="min-h-9 min-w-0 flex-1 bg-transparent text-[14.5px] text-white placeholder:text-muted focus:outline-none"
          />
          {query.length > 0 && (
            <button
              type="button"
              data-testid="command-palette-clear"
              aria-label="Clear search query"
              onClick={() => {
                setQuery('');
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
              className="inline-flex h-7 items-center rounded-lg border border-white/[0.08] bg-white/[0.03] px-2 font-mono text-[11px] text-subtle hover:border-white/[0.16] hover:text-white"
            >
              Clear
            </button>
          )}
          <button
            type="button"
            data-testid="command-palette-close"
            aria-label="Close command palette"
            onClick={closePalette}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.025] px-2 font-mono text-[10.5px] text-muted hover:border-white/[0.16] hover:text-white"
          >
            <span>esc</span>
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>

        <div
          id={listboxId}
          role="listbox"
          aria-label="Command results"
          data-testid="command-palette-results"
          className="max-h-[min(60vh,420px)] overflow-y-auto overscroll-contain p-1.5"
        >
          {flatItems.length === 0 ? (
            <div
              data-testid="command-palette-empty"
              className="px-4 py-10 text-center text-[13px] text-muted"
            >
              No matching studios, tools, runs, or vault items.
            </div>
          ) : (
            sections.map((section) => (
              <div key={section.category} className="mb-1 last:mb-0">
                <div
                  aria-hidden="true"
                  className="px-2.5 pt-2 pb-1 font-mono text-[10.5px] font-medium tracking-wider text-muted uppercase"
                >
                  {section.label}
                </div>
                {section.items.map((item) => {
                  const idx = indexById.get(item.id) ?? 0;
                  const isActive = idx === clampedActiveIndex;
                  const domId = optionDomId(item.id, idx);
                  return (
                    <button
                      key={item.id}
                      id={domId}
                      ref={(node) => {
                        if (node) optionRefs.current.set(item.id, node);
                        else optionRefs.current.delete(item.id);
                      }}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={isActive}
                      data-testid={`command-item-${item.id}`}
                      onMouseMove={() => {
                        if (activeIndex !== idx) setActiveIndex(idx);
                      }}
                      onClick={() => item.onSelect()}
                      className={`flex min-h-11 w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors ${
                        isActive
                          ? 'bg-white/[0.075] text-white shadow-[inset_0_0_0_1px_rgba(255,255,255,0.11)]'
                          : 'text-ink hover:bg-white/[0.04]'
                      }`}
                    >
                      <span
                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-white/[0.07]"
                        style={{
                          backgroundColor: hexToRgba(item.accentHex, 0.1),
                          color: item.accentHex,
                        }}
                      >
                        {renderCategoryIcon(item)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13.5px] font-medium text-white">
                          {item.title}
                        </span>
                        {item.subtitle && (
                          <span className="block truncate text-[11.5px] text-muted">
                            {item.subtitle}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 rounded-md border border-white/[0.07] bg-white/[0.025] px-2 py-0.5 font-mono text-[10.5px] text-subtle">
                        {item.metaBadge}
                      </span>
                      {isActive && (
                        <CornerDownLeft
                          className="h-3.5 w-3.5 shrink-0 text-subtle"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] bg-white/[0.015] px-3.5 py-2 font-mono text-[10.5px] text-muted">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/[0.1] bg-white/[0.03] px-1 py-0.5 text-[10px] text-subtle">
                ↑↓
              </kbd>
              Navigate
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/[0.1] bg-white/[0.03] px-1 py-0.5 text-[10px] text-subtle">
                ↵
              </kbd>
              Open
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-white/[0.1] bg-white/[0.03] px-1 py-0.5 text-[10px] text-subtle">
                esc
              </kbd>
              Close
            </span>
          </div>
          {strictOffline ? (
            <span
              data-testid="command-palette-offline-badge"
              className="inline-flex items-center gap-1 text-emerald-300"
            >
              <ShieldCheck className="h-3 w-3" aria-hidden="true" />
              Strict Offline
            </span>
          ) : (
            <span>Local index · 0 network</span>
          )}
        </div>
      </div>
    </div>
  );
}
