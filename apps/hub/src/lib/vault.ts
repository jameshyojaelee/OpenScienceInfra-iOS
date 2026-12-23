import type { PickedFile } from '@osi/mobile-kit';
import { routeFileToStudio } from './routing';
import { findStudio, type StudioEntry } from './studios';

/**
 * Canonical shared-vault folders (`/Vault/<Folder>/`) and the studio that owns each.
 * A folder named after a studio slug (`/Vault/<slug>/`, STUDIO_CONTRACT.md §4) is
 * also recognised, so App #7+ needs no edit here.
 */
export const VAULT_FOLDERS: ReadonlyArray<{ folder: string; owner: string }> = [
  { folder: 'Plasmids', owner: 'pstash' },
  { folder: 'Cytometry', owner: 'flowcyto' },
  { folder: 'Imaging', owner: 'pixelogy' },
  { folder: 'CellCounts', owner: 'cytocount' },
  { folder: 'Chemistry', owner: 'bondsmith' },
  { folder: 'Stats', owner: 'sigcurve' },
  { folder: 'Figures', owner: 'figsmith' },
];

export const OTHER_FOLDER = 'Other';

export interface VaultFileView {
  file: PickedFile;
  /** Studio the file opens in: routed by extension, else the folder's owner. */
  studio: StudioEntry | null;
}

export interface VaultGroup {
  folder: string;
  owner: StudioEntry | null;
  files: VaultFileView[];
}

export const HANDOFF_FOLDER = 'Handoff';
/** `Handoff/Imports/`: where `pick_files` puts files no studio folder claims. */
export const IMPORTS_FOLDER = 'Imports';

/**
 * Top-level vault folder of a path as returned by `vault_list`
 * (`/var/.../Documents/OSI-Vault/Imaging/run1/a.tif` -> `Imaging`).
 * Returns `null` for handoff payloads (`Handoff/<id>/...`): the inbox already shows those.
 * Paths with no `OSI-Vault`/`Vault` segment fall back to their parent directory.
 */
export function vaultFolderOf(path: string): string | null {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  let rootIndex = parts.findIndex((p) => /^osi-vault$/i.test(p));
  if (rootIndex < 0) rootIndex = parts.findIndex((p) => /^vault$/i.test(p));
  if (rootIndex < 0) {
    return parts.length >= 2 ? (parts[parts.length - 2] ?? OTHER_FOLDER) : OTHER_FOLDER;
  }
  const rel = parts.slice(rootIndex + 1);
  if (rel.length < 2) return OTHER_FOLDER;
  const top = rel[0] ?? OTHER_FOLDER;
  if (top.toLowerCase() === HANDOFF_FOLDER.toLowerCase()) {
    return rel.length >= 3 && rel[1]?.toLowerCase() === IMPORTS_FOLDER.toLowerCase() ? IMPORTS_FOLDER : null;
  }
  return top;
}

function folderOwner(folder: string, studios: readonly StudioEntry[]): StudioEntry | null {
  if (folder === OTHER_FOLDER || folder === IMPORTS_FOLDER) return null;
  const known = VAULT_FOLDERS.find((f) => f.folder.toLowerCase() === folder.toLowerCase());
  return findStudio(studios, known?.owner ?? folder);
}

/**
 * Group vault files by top-level folder. Known folders come first in canonical order, then
 * any other folder alphabetically, then `Imports`, then `Other`. File order inside a folder is
 * the order `vault_list` returns (currently sorted by path; PickedFile has no timestamp).
 */
export function groupVaultFiles(files: readonly PickedFile[], studios: readonly StudioEntry[]): VaultGroup[] {
  const groups = new Map<string, VaultGroup>();
  for (const file of files) {
    const folder = vaultFolderOf(file.path);
    if (folder === null) continue;
    let group = groups.get(folder.toLowerCase());
    if (!group) {
      const known = VAULT_FOLDERS.find((f) => f.folder.toLowerCase() === folder.toLowerCase());
      group = { folder: known?.folder ?? folder, owner: folderOwner(folder, studios), files: [] };
      groups.set(folder.toLowerCase(), group);
    }
    const studio = routeFileToStudio(file.name || file.path, studios) ?? group.owner;
    group.files.push({ file, studio });
  }
  const rank = (g: VaultGroup) => {
    if (g.folder === OTHER_FOLDER) return VAULT_FOLDERS.length + 3;
    if (g.folder === IMPORTS_FOLDER) return VAULT_FOLDERS.length + 2;
    const i = VAULT_FOLDERS.findIndex((f) => f.folder === g.folder);
    return i >= 0 ? i : VAULT_FOLDERS.length + 1;
  };
  return [...groups.values()].sort((a, b) => rank(a) - rank(b) || a.folder.localeCompare(b.folder));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}
