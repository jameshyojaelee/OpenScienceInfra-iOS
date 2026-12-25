#!/usr/bin/env node
/**
 * sync-studios.mjs
 *
 * Reads `studios.lock.json`, validates every studio slug and manifest schema, safely copies
 * each studio's built `dist-ios/` (or `staticWeb`) bundle into `apps/hub/public/studios/<slug>/`,
 * merges every manifest into `apps/hub/src/generated/studios.json`, computes deterministic
 * bundle SHA-256 digests, and generates BOTH:
 *   - `src-tauri/generated/osi-document-types.json`
 *   - `src-tauri/src/generated_routing.rs`
 * so Web, PWA, and Native Rust extension/scheme/folder routing stay 100% 1:1 with zero drift.
 *
 * Adding App #8+ requires ONLY adding an entry to `studios.lock.json` and running this script.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCK_PATH = path.join(ROOT, 'studios.lock.json');
const R2_BUNDLES_ORIGIN = 'https://bundles.openscienceinfra.com';
const GITHUB_PAGES_ORIGIN = 'https://jameshyojaelee.github.io';

function resolveSyncPaths(outputRoot = ROOT) {
  return {
    hubStudiosDir: path.join(outputRoot, 'apps', 'hub', 'public', 'studios'),
    generatedJson: path.join(outputRoot, 'apps', 'hub', 'src', 'generated', 'studios.json'),
    chunkManifestJson: path.join(outputRoot, 'apps', 'hub', 'public', 'chunk-manifest.json'),
    docTypesJson: path.join(outputRoot, 'src-tauri', 'generated', 'osi-document-types.json'),
    rustRoutingRs: path.join(outputRoot, 'src-tauri', 'src', 'generated_routing.rs'),
  };
}

export function deriveGithubPagesFallbackUrl(studio) {
  const fromUrl = typeof studio.repoUrl === 'string'
    ? studio.repoUrl.split('/').filter(Boolean).pop()?.replace(/\.git$/i, '')
    : null;
  const repoName = fromUrl || studio.name || studio.slug;
  return `${GITHUB_PAGES_ORIGIN}/${repoName}/`;
}

export function buildR2StudioEntryUrl(slug, version, entryFile = 'index.html') {
  validateStudioSlug(slug);
  const cleanEntry = String(entryFile || 'index.html').replace(/^(\.\/|\/)+/, '');
  return `${R2_BUNDLES_ORIGIN}/${slug}/${encodeURIComponent(version)}/${cleanEntry}`;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const VALID_DISCIPLINES = new Set(['biology', 'chemistry', 'analysis']);

const PWA_HEAD_TAGS = [
  '<meta name="mobile-web-app-capable" content="yes" />',
  '<meta name="apple-mobile-web-app-capable" content="yes" />',
  '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />',
  '<meta name="apple-mobile-web-app-title" content="Open Science Infra" />',
  '<link rel="manifest" href="/manifest.webmanifest" />',
  '<link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon.png" />',
  '<script src="/osi-pwa-shim.js"></script>',
].join('\n    ');

const MAX_SINGLE_FILE_BYTES = 20 * 1024 * 1024; // Keep every file < 20 MiB (Cloudflare Pages 25 MiB cap)
const CHUNK_SIZE_BYTES = 18 * 1024 * 1024;
const STATIC_STUDIO_SKIP_ROOT_FILES = new Set(['sw.js', 'manifest.json', 'manifest.webmanifest']);

/**
 * Canonical shared-extension owners (mirrors `apps/hub/src/lib/routing.ts`).
 * Prevents `.csv`/`.tsv`/`.xlsx` or `.png`/`.tif`/`.heic` from drifting across Web, PWA, and Rust.
 */
export const CANONICAL_SHARED_EXTENSION_OWNER = {
  csv: 'sigcurve',
  tsv: 'sigcurve',
  xlsx: 'sigcurve',
  xls: 'sigcurve',
  png: 'pixelogy',
  jpg: 'pixelogy',
  jpeg: 'pixelogy',
  heic: 'pixelogy',
  heif: 'pixelogy',
  tif: 'pixelogy',
  tiff: 'pixelogy',
  svg: 'figsmith',
};

const CANONICAL_VAULT_FOLDERS = {
  pstash: 'Plasmids',
  flowcyto: 'Cytometry',
  pixelogy: 'Imaging',
  cytocount: 'CellCounts',
  bondsmith: 'Chemistry',
  sigcurve: 'Stats',
  figsmith: 'Figures',
};

/** Used when a studio's `dist-ios/` manifest is absent. Keep each list a superset of the shipped manifest's. */
const FALLBACK_META = {
  pstash: {
    tagline: 'Molecular cloning, plasmid maps & sequencing checks',
    replaces: 'SnapGene & Benchling',
    accentHex: '#a78bfa',
    supportedExtensions: [
      'pstash', 'dna', 'rna', 'prot', 'ftrs', 'gb', 'gbk', 'genbank', 'ape',
      'fa', 'fasta', 'fna', 'faa', 'fastq', 'fq', 'ab1', 'abi', 'scf', 'ztr',
      'gff', 'gff3', 'xdna', 'embl', 'sbd', 'sbol', 'snapgene',
    ],
    handoffIn: ['application/vnd.pstash.construct+json'],
    handoffOut: ['image/svg+xml', 'application/pdf', 'text/csv'],
    supportsApplePencil: true,
    requiresCamera: false,
    requiresVideoExport: false,
  },
  flowcyto: {
    tagline: 'Conventional flow, 64-detector spectral & CyTOF cytometry',
    replaces: 'FlowJo, Cytobank & OMIQ',
    accentHex: '#38bdf8',
    supportedExtensions: ['fcs', 'lmd', 'wsp', 'flowcyto', 'xml', 'acs', 'xit'],
    handoffIn: ['text/csv'],
    handoffOut: ['application/x-prism-pzfx', 'image/svg+xml', 'application/pdf'],
    supportsApplePencil: true,
    requiresCamera: false,
    requiresVideoExport: false,
  },
  pixelogy: {
    tagline: 'Bio-imaging, 3D confocal, blots, gels & histology (RUO)',
    replaces: 'Image Lab, Imaris & HALO',
    accentHex: '#fbbf24',
    supportedExtensions: [
      'tif', 'tiff', 'ome', 'czi', 'nd2', 'lif', 'svs', 'ndpi', 'mrxs', 'qptiff', 'dcm', 'nii',
      'png', 'jpg', 'jpeg', 'bmp', 'dng', 'heic', 'heif',
      'btf', 'gel', 'gif', 'ims', 'lsm', 'oib', 'oif', 'oir', 'roi', 'scn', 'vsi', 'zarr',
      'pixelogy',
    ],
    handoffIn: ['image/tiff', 'image/png', 'image/heic'],
    handoffOut: ['text/csv', 'image/png', 'image/tiff', 'application/pdf'],
    supportsApplePencil: true,
    requiresCamera: true,
    requiresVideoExport: false,
  },
  cytocount: {
    tagline: 'On-device brightfield and fluorescence cell counting.',
    replaces: 'Countess 3 FL / manual hemocytometer clickers',
    accentHex: '#34d399',
    supportedExtensions: ['tif', 'tiff', 'png', 'jpg', 'jpeg', 'heic', 'heif'],
    handoffIn: ['image/tiff', 'image/png', 'image/jpeg', 'image/heic'],
    handoffOut: ['text/csv', 'image/png', 'application/pdf'],
    supportsApplePencil: false,
    requiresCamera: true,
    requiresVideoExport: false,
  },
  bondsmith: {
    tagline: 'Publication chemical CAD & 120fps Bruker 1D NMR',
    replaces: 'ChemDraw & MestReNova',
    accentHex: '#fb7185',
    supportedExtensions: [
      'chem', 'chemz', 'mol', 'mol2', 'sdf', 'smi', 'smiles', 'pdb', 'cif', 'mmcif', 'xyz',
      'cdxml', 'cdx', 'jdx', 'dx', 'jcamp', 'fid', 'ser', 'mnova', 'bondsmith',
    ],
    handoffIn: ['chemical/x-mdl-molfile', 'chemical/x-daylight-smiles'],
    handoffOut: ['image/svg+xml', 'application/pdf', 'text/csv'],
    supportsApplePencil: true,
    requiresCamera: false,
    requiresVideoExport: false,
  },
  sigcurve: {
    tagline: 'Biostatistics, 43 curve models & publication graphing',
    replaces: 'GraphPad Prism & OriginPro',
    accentHex: '#60a5fa',
    supportedExtensions: ['sigcurve', 'pzfx', 'prism', 'csv', 'tsv', 'txt', 'xlsx', 'xls', 'sav'],
    handoffIn: ['application/x-prism-pzfx', 'text/csv', 'application/vnd.sigcurve.table+json'],
    handoffOut: ['image/svg+xml', 'application/pdf', 'text/x-python', 'text/x-r'],
    supportsApplePencil: true,
    requiresCamera: false,
    requiresVideoExport: false,
  },
  figsmith: {
    tagline: 'Scientific schematics, journal plates & 60fps animations',
    replaces: 'BioRender & Adobe Illustrator',
    accentHex: '#de7454',
    supportedExtensions: ['figsmith', 'figsmithz', 'svg', 'pdf', 'eps', 'ai'],
    handoffIn: ['image/svg+xml', 'application/pdf', 'image/png', 'image/tiff'],
    handoffOut: ['image/svg+xml', 'application/pdf', 'video/mp4', 'image/gif'],
    supportsApplePencil: true,
    requiresCamera: false,
    requiresVideoExport: true,
  },
};

/** Strictly validate a studio slug before using it in any filesystem path. */
export function validateStudioSlug(slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    throw new Error(
      `Invalid studio slug ${JSON.stringify(slug)}: must match ${SLUG_RE.source}`,
    );
  }
  return slug;
}

/**
 * Reject dotfiles (`.env`, `.git`, `.DS_Store`, etc.) and private key / secret files
 * (`*private*`, `*keyset*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`) before copying into hub bundles.
 */
export function assertSafeBundleEntryName(name, relPath) {
  if (name.startsWith('.')) {
    throw new Error(
      `Refusing to sync dotfile or hidden entry in studio bundle (fail-closed secret guard): ${relPath}`,
    );
  }
  const lower = name.toLowerCase();
  if (
    lower.includes('private') ||
    lower.includes('keyset') ||
    lower === 'id_rsa' ||
    lower === 'id_ed25519' ||
    lower === 'credentials.json' ||
    lower.endsWith('.pem') ||
    lower.endsWith('.key') ||
    lower.endsWith('.p8') ||
    lower.endsWith('.p12') ||
    lower.endsWith('.pfx') ||
    lower.endsWith('.jks')
  ) {
    throw new Error(
      `Refusing to sync private key or secret file in studio bundle: ${relPath}`,
    );
  }
}

function assertNotSymlinkIfExists(targetPath, label = targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to follow symbolic link at ${label}`);
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
}

/**
 * Resolve `path.join(baseDir, slug)` and guarantee the target sits strictly inside `baseDir`
 * with zero symlink traversal on `baseDir` or `target` before any destructive `fs.rmSync` or write.
 */
export function assertSafeTargetDir(baseDir, slug) {
  validateStudioSlug(slug);
  const resolvedBase = path.resolve(baseDir);
  assertNotSymlinkIfExists(resolvedBase, resolvedBase);
  const resolvedTarget = path.resolve(resolvedBase, slug);
  const prefix = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
  if (!resolvedTarget.startsWith(prefix) || resolvedTarget === resolvedBase) {
    throw new Error(
      `Refusing to touch target path outside studios root: ${resolvedTarget} (root: ${resolvedBase})`,
    );
  }
  assertNotSymlinkIfExists(resolvedTarget, resolvedTarget);
  return resolvedTarget;
}

/** Validate a studio manifest object against the v1/v2 contract schema. */
export function validateStudioManifest(manifest, expectedSlug, sourceLabel = 'manifest') {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`Invalid ${sourceLabel} for ${expectedSlug}: expected JSON object`);
  }
  if (manifest.schemaVersion !== 1 && manifest.schemaVersion !== 'osi-app.v2') {
    throw new Error(
      `Invalid schemaVersion in ${sourceLabel} for ${expectedSlug}: ${JSON.stringify(manifest.schemaVersion)}`,
    );
  }
  validateStudioSlug(manifest.slug);
  if (manifest.slug !== expectedSlug) {
    throw new Error(
      `Manifest slug mismatch in ${sourceLabel}: expected ${expectedSlug}, got ${manifest.slug}`,
    );
  }
  if (typeof manifest.name !== 'string' || manifest.name.trim().length === 0) {
    throw new Error(`Missing studio name in ${sourceLabel} for ${expectedSlug}`);
  }
  if (typeof manifest.version !== 'string' || manifest.version.trim().length === 0) {
    throw new Error(`Missing studio version in ${sourceLabel} for ${expectedSlug}`);
  }
  if (!VALID_DISCIPLINES.has(manifest.discipline)) {
    throw new Error(
      `Invalid discipline ${JSON.stringify(manifest.discipline)} in ${sourceLabel} for ${expectedSlug}`,
    );
  }
  if (manifest.accentHex && !HEX_COLOR_RE.test(manifest.accentHex)) {
    throw new Error(
      `Invalid accentHex ${JSON.stringify(manifest.accentHex)} in ${sourceLabel} for ${expectedSlug}`,
    );
  }
  if (
    manifest.supportedExtensions !== undefined &&
    (!Array.isArray(manifest.supportedExtensions) ||
      !manifest.supportedExtensions.every((e) => typeof e === 'string'))
  ) {
    throw new Error(
      `Invalid supportedExtensions in ${sourceLabel} for ${expectedSlug}: expected string[]`,
    );
  }
  return manifest;
}

/**
 * Build canonical `extension -> studioSlug` routing matching `apps/hub/src/lib/routing.ts`.
 * Canonical shared-extension owners win first; remaining extensions use registry order.
 */
export function buildCanonicalExtensionRouting(studios) {
  const routing = {};
  const available = new Map(studios.map((s) => [s.slug, s]));
  for (const [ext, owner] of Object.entries(CANONICAL_SHARED_EXTENSION_OWNER)) {
    const studio = available.get(owner);
    if (
      studio &&
      studio.supportedExtensions.some((e) => String(e).toLowerCase().replace(/^\./, '') === ext)
    ) {
      routing[ext] = owner;
    }
  }
  for (const studio of studios) {
    for (const ext of studio.supportedExtensions) {
      const clean = String(ext).toLowerCase().replace(/^\./, '');
      if (clean && !routing[clean]) {
        routing[clean] = studio.slug;
      }
    }
  }
  return routing;
}

/** Compute deterministic SHA-256 over all files in `dir` (sorted relative POSIX paths + bytes). */
export function computeDirectorySha256(dir) {
  const files = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        files.push(path.relative(dir, fullPath).split(path.sep).join('/'));
      }
    }
  };
  walk(dir);
  files.sort();
  const hash = crypto.createHash('sha256');
  for (const rel of files) {
    const raw = fs.readFileSync(path.join(dir, rel));
    hash.update(rel);
    hash.update('\0');
    hash.update(String(raw.length));
    hash.update('\0');
    hash.update(raw);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function copyDirRecursive(src, dest, skipRootFiles = null) {
  const srcStat = fs.lstatSync(src);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error(`Refusing to sync non-directory or symlink source: ${src}`);
  }
  const resolvedDest = path.resolve(dest);
  assertNotSymlinkIfExists(path.dirname(resolvedDest), path.dirname(resolvedDest));
  assertNotSymlinkIfExists(resolvedDest, resolvedDest);

  fs.rmSync(resolvedDest, { recursive: true, force: true });
  fs.mkdirSync(resolvedDest, { recursive: true });

  try {
    const walk = (currentSrc, currentDest, isRoot) => {
      for (const entry of fs.readdirSync(currentSrc, { withFileTypes: true })) {
        const srcPath = path.join(currentSrc, entry.name);
        const relPath = path.relative(src, srcPath).split(path.sep).join('/');

        const entryStat = fs.lstatSync(srcPath);
        if (entry.isSymbolicLink() || entryStat.isSymbolicLink()) {
          throw new Error(`Refusing to sync symlink in studio bundle: ${relPath}`);
        }
        assertSafeBundleEntryName(entry.name, relPath);

        if (isRoot && skipRootFiles && skipRootFiles.has(entry.name)) continue;

        const destPath = path.join(currentDest, entry.name);
        if (entryStat.isDirectory()) {
          fs.mkdirSync(destPath, { recursive: true });
          walk(srcPath, destPath, false);
        } else if (entryStat.isFile()) {
          fs.copyFileSync(srcPath, destPath);
        } else {
          throw new Error(`Refusing to sync non-regular file in studio bundle: ${relPath}`);
        }
      }
    };
    walk(src, resolvedDest, true);
  } catch (err) {
    fs.rmSync(resolvedDest, { recursive: true, force: true });
    throw err;
  }
}

function injectPwaShimIntoEntry(studioDir, entryFile, stripStandalonePwaTags = false) {
  const htmlPath = path.join(studioDir, entryFile || 'index.html');
  if (!fs.existsSync(htmlPath)) return;
  let html = fs.readFileSync(htmlPath, 'utf8');
  if (stripStandalonePwaTags) {
    html = html
      .replace(/^\s*<link[^>]+rel=["']manifest["'][^>]*>\r?\n?/gim, '')
      .replace(/^\s*<link[^>]+rel=["']apple-touch-icon["'][^>]*>\r?\n?/gim, '')
      .replace(
        /^\s*<meta[^>]+name=["'](?:mobile-web-app-capable|apple-mobile-web-app-capable|apple-mobile-web-app-status-bar-style|apple-mobile-web-app-title)["'][^>]*>\r?\n?/gim,
        '',
      );
  }
  if (html.includes('/osi-pwa-shim.js')) {
    fs.writeFileSync(htmlPath, html);
    return;
  }
  const updated = html.includes('<head>')
    ? html.replace('<head>', `<head>\n    ${PWA_HEAD_TAGS}`)
    : `${PWA_HEAD_TAGS}\n${html}`;
  fs.writeFileSync(htmlPath, updated);
}

function splitOversizedAssets(studioDir, slug, chunkManifest) {
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const stat = fs.statSync(fullPath);
        if (stat.size > MAX_SINGLE_FILE_BYTES) {
          const raw = fs.readFileSync(fullPath);
          const relFromStudio = path.relative(studioDir, fullPath).split(path.sep).join('/');
          const publicUrl = `/studios/${slug}/${relFromStudio}`;
          const parts = [];
          let idx = 0;
          for (let offset = 0; offset < raw.length; offset += CHUNK_SIZE_BYTES) {
            const slice = raw.subarray(offset, Math.min(offset + CHUNK_SIZE_BYTES, raw.length));
            const suffix = `.part${String(idx).padStart(2, '0')}`;
            fs.writeFileSync(fullPath + suffix, slice);
            parts.push(publicUrl + suffix);
            idx += 1;
          }
          fs.unlinkSync(fullPath);
          chunkManifest[publicUrl] = {
            parts,
            size: raw.length,
            contentType: 'application/octet-stream',
          };
          console.log(
            `[sync-studios] Chunked oversized asset ${publicUrl} (${(raw.length / 1048576).toFixed(1)} MiB -> ${parts.length} parts <= 18 MiB for Cloudflare Pages)`,
          );
        }
      }
    }
  };
  walk(studioDir);
}

function readGitHead(repoDir) {
  try {
    if (!fs.existsSync(path.join(repoDir, '.git'))) return null;
    return execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function renderRustRoutingModule(extToStudio, studios) {
  const sortedExts = Object.keys(extToStudio).sort();
  const extLines = sortedExts.map((ext) => `    (${JSON.stringify(ext)}, ${JSON.stringify(extToStudio[ext])}),`);
  const schemeLines = studios.map((s) => `    (${JSON.stringify(s.urlScheme)}, ${JSON.stringify(s.slug)}),`);
  const folderLines = studios.map((s) => {
    const folder = CANONICAL_VAULT_FOLDERS[s.slug] ?? `Apps/${s.slug}`;
    return `    (${JSON.stringify(s.slug)}, ${JSON.stringify(folder)}),`;
  });

  return [
    '// @generated by scripts/sync-studios.mjs from studios.lock.json. DO NOT EDIT BY HAND.',
    '',
    'pub const CANONICAL_EXTENSION_ROUTES: &[(&str, &str)] = &[',
    ...extLines,
    '];',
    '',
    'pub const CANONICAL_URL_SCHEMES: &[(&str, &str)] = &[',
    ...schemeLines,
    '];',
    '',
    '#[allow(dead_code)]',
    'pub const CANONICAL_STUDIO_FOLDERS: &[(&str, &str)] = &[',
    ...folderLines,
    '];',
    '',
  ].join('\n');
}

function mergeUniqueExtensions(baseList, extraList) {
  const seen = new Set();
  const out = [];
  for (const raw of [...(baseList ?? []), ...(extraList ?? [])]) {
    const clean = String(raw).toLowerCase().replace(/^\./, '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function runSync({
  strict = false,
  verifyLock = false,
  updateLock = false,
  r2Decoupled = false,
  outputRoot = ROOT,
} = {}) {
  const lock = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
  const paths = resolveSyncPaths(outputRoot);
  fs.mkdirSync(paths.hubStudiosDir, { recursive: true });
  fs.mkdirSync(path.dirname(paths.generatedJson), { recursive: true });
  fs.mkdirSync(path.dirname(paths.chunkManifestJson), { recursive: true });
  fs.mkdirSync(path.dirname(paths.docTypesJson), { recursive: true });
  fs.mkdirSync(path.dirname(paths.rustRoutingRs), { recursive: true });

  if (r2Decoupled) {
    // Ensure decoupled PWA build contains zero copied studio bundles or .part00 chunks
    const resolvedStudiosDir = path.resolve(paths.hubStudiosDir);
    assertNotSymlinkIfExists(resolvedStudiosDir, resolvedStudiosDir);
    const studiosPrefix = resolvedStudiosDir.endsWith(path.sep)
      ? resolvedStudiosDir
      : resolvedStudiosDir + path.sep;
    for (const entry of fs.readdirSync(resolvedStudiosDir, { withFileTypes: true })) {
      const target = path.resolve(resolvedStudiosDir, entry.name);
      if (!target.startsWith(studiosPrefix) || target === resolvedStudiosDir) {
        throw new Error(`Refusing to remove entry outside studios root: ${target}`);
      }
      assertNotSymlinkIfExists(target, target);
      fs.rmSync(target, { recursive: true, force: true });
    }
  }

  const resolvedStudios = [];
  const chunkManifest = {};
  const seenSlugs = new Set();
  const seenSchemes = new Set();
  const seenPlugins = new Set();
  let missingCount = 0;
  let lockChanged = false;

  for (const studio of lock.studios) {
    validateStudioSlug(studio.slug);
    if (seenSlugs.has(studio.slug)) {
      throw new Error(`Duplicate studio slug in studios.lock.json: ${studio.slug}`);
    }
    seenSlugs.add(studio.slug);

    const scheme = String(studio.urlScheme ?? studio.slug).toLowerCase();
    if (seenSchemes.has(scheme)) {
      throw new Error(`Duplicate urlScheme ${scheme} in studios.lock.json (studio: ${studio.slug})`);
    }
    seenSchemes.add(scheme);

    const distDir = path.resolve(ROOT, studio.distIosPath);
    const manifestPath = path.join(distDir, 'studio.manifest.json');
    const targetDir = assertSafeTargetDir(paths.hubStudiosDir, studio.slug);
    const fallback = FALLBACK_META[studio.slug] ?? {
      tagline: `${studio.name} Studio`,
      replaces: '',
      accentHex: '#60a5fa',
      supportedExtensions: [],
      handoffIn: [],
      handoffOut: [],
      supportsApplePencil: true,
      requiresCamera: false,
      requiresVideoExport: false,
    };

    let bundled = false;
    let manifest = null;
    let bundleSha256 = studio.bundleSha256 ?? null;
    let sourceBundleSha256 = studio.sourceBundleSha256 ?? null;

    if (r2Decoupled) {
      if (!studio.version) {
        throw new Error(`studios.lock.json has no version for ${studio.slug}, so its R2 URL is unknown`);
      }
      if (fs.existsSync(manifestPath)) {
        manifest = validateStudioManifest(
          JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
          studio.slug,
          path.relative(ROOT, manifestPath),
        );
      }
      bundled = true;
      console.log(
        `[sync-studios] Registered R2-decoupled lazy studio ${studio.slug} v${studio.version} (no local bundle copy)`,
      );
    } else if (fs.existsSync(distDir) && fs.existsSync(manifestPath)) {
      manifest = validateStudioManifest(
        JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
        studio.slug,
        path.relative(ROOT, manifestPath),
      );
      copyDirRecursive(distDir, targetDir);
      // Compute raw source digest BEFORE PWA shim injection & asset chunking so
      // `publish-r2-bundles.mjs --strict-parity` matches byte-for-byte with zero deadlock.
      sourceBundleSha256 = computeDirectorySha256(targetDir);
      injectPwaShimIntoEntry(targetDir, manifest.entry || 'index.html');
      splitOversizedAssets(targetDir, studio.slug, chunkManifest);
      bundleSha256 = computeDirectorySha256(targetDir);
      bundled = true;
      console.log(
        `[sync-studios] Synced ${studio.slug} v${manifest.version} -> ${path.relative(outputRoot, targetDir)} (sha256:${bundleSha256.slice(0, 12)})`,
      );
    } else if (
      studio.staticWeb &&
      fs.existsSync(distDir) &&
      fs.existsSync(path.join(distDir, studio.entry || 'index.html'))
    ) {
      manifest = validateStudioManifest(
        {
          schemaVersion: 1,
          slug: studio.slug,
          name: studio.name,
          version: studio.version ?? '1.0.0',
          discipline: studio.discipline,
          tagline: studio.tagline ?? fallback.tagline,
          replaces: studio.replaces ?? fallback.replaces,
          accentHex: studio.accentHex ?? fallback.accentHex,
          icon: studio.icon ?? (fs.existsSync(path.join(distDir, 'icon.svg')) ? 'icon.svg' : null),
          entry: studio.entry ?? 'index.html',
          pluginName: studio.pluginName ?? studio.slug,
          supportedExtensions: studio.supportedExtensions ?? fallback.supportedExtensions,
          handoffIn: studio.handoffIn ?? fallback.handoffIn,
          handoffOut: studio.handoffOut ?? fallback.handoffOut,
          minRamMb: studio.minRamMb ?? 256,
          supportsApplePencil: studio.supportsApplePencil ?? fallback.supportsApplePencil,
          requiresCamera: studio.requiresCamera ?? fallback.requiresCamera,
          requiresVideoExport: studio.requiresVideoExport ?? fallback.requiresVideoExport,
          odrPacks: studio.odrPacks ?? [],
        },
        studio.slug,
        `studios.lock.json:${studio.slug}`,
      );
      copyDirRecursive(distDir, targetDir, STATIC_STUDIO_SKIP_ROOT_FILES);
      sourceBundleSha256 = computeDirectorySha256(targetDir);
      injectPwaShimIntoEntry(targetDir, manifest.entry, true);
      splitOversizedAssets(targetDir, studio.slug, chunkManifest);
      bundleSha256 = computeDirectorySha256(targetDir);
      bundled = true;
      console.log(
        `[sync-studios] Synced static web studio ${studio.slug} v${manifest.version} -> ${path.relative(outputRoot, targetDir)} (sha256:${bundleSha256.slice(0, 12)})`,
      );
    } else {
      missingCount += 1;
      const msg = `[sync-studios] Pending module build for ${studio.slug} (expected ${path.relative(ROOT, manifestPath)})`;
      if (strict) {
        throw new Error(msg);
      }
      console.warn(msg);
    }

    if (!r2Decoupled && bundled && bundleSha256) {
      if (verifyLock && studio.bundleSha256 && studio.bundleSha256 !== bundleSha256) {
        throw new Error(
          `Bundle SHA-256 mismatch for ${studio.slug}: lock=${studio.bundleSha256}, actual=${bundleSha256}`,
        );
      }
      if (updateLock) {
        if (studio.bundleSha256 !== bundleSha256) {
          studio.bundleSha256 = bundleSha256;
          lockChanged = true;
        }
        if (sourceBundleSha256 && studio.sourceBundleSha256 !== sourceBundleSha256) {
          studio.sourceBundleSha256 = sourceBundleSha256;
          lockChanged = true;
        }
        if (studio.version !== manifest.version) {
          studio.version = manifest.version;
          lockChanged = true;
        }
        if (studio.repoPath && !studio.staticWeb) {
          const head = readGitHead(path.resolve(ROOT, studio.repoPath));
          if (head && studio.gitCommit !== head) {
            studio.gitCommit = head;
            lockChanged = true;
          }
        }
      }
    }

    const pluginName = manifest?.pluginName ?? studio.slug;
    if (seenPlugins.has(pluginName)) {
      throw new Error(`Duplicate pluginName ${pluginName} in studios.lock.json (studio: ${studio.slug})`);
    }
    seenPlugins.add(pluginName);

    const supportedExtensions = mergeUniqueExtensions(
      mergeUniqueExtensions(manifest?.supportedExtensions, fallback.supportedExtensions),
      studio.extraExtensions,
    );

    // R2 serves the pinned release, which a local dist-ios/ build may be ahead of.
    const resolvedVersion = r2Decoupled
      ? studio.version
      : (manifest?.version ?? studio.version ?? '0.1.0-dev');
    const entryFile = manifest?.entry ?? studio.entry ?? 'index.html';
    const r2EntryUrl = buildR2StudioEntryUrl(studio.slug, resolvedVersion, entryFile);
    const githubFallbackUrl = deriveGithubPagesFallbackUrl(studio);

    const merged = {
      schemaVersion: 1,
      slug: studio.slug,
      name: manifest?.name ?? studio.name,
      version: resolvedVersion,
      discipline: manifest?.discipline ?? studio.discipline,
      tagline: manifest?.tagline ?? fallback.tagline,
      replaces: manifest?.replaces ?? fallback.replaces,
      accentHex: manifest?.accentHex ?? fallback.accentHex,
      icon: !r2Decoupled && bundled && manifest?.icon ? `./studios/${studio.slug}/${manifest.icon}` : null,
      entry: r2Decoupled ? r2EntryUrl : `./studios/${studio.slug}/${entryFile}`,
      ...(r2Decoupled
        ? {
            deliveryMode: 'r2-lazy',
            r2EntryUrl,
            githubFallbackUrl,
          }
        : {}),
      pluginName,
      urlScheme: scheme,
      supportedExtensions,
      handoffIn: manifest?.handoffIn ?? fallback.handoffIn,
      handoffOut: manifest?.handoffOut ?? fallback.handoffOut,
      minRamMb: manifest?.minRamMb ?? 256,
      supportsApplePencil: manifest?.supportsApplePencil ?? fallback.supportsApplePencil,
      requiresCamera: manifest?.requiresCamera ?? fallback.requiresCamera,
      requiresVideoExport: manifest?.requiresVideoExport ?? fallback.requiresVideoExport,
      odrPacks: manifest?.odrPacks ?? studio.odrPacks ?? [],
      gitCommit: studio.gitCommit ?? null,
      bundleSha256,
      ...(sourceBundleSha256 ? { sourceBundleSha256 } : {}),
      bundled,
    };

    resolvedStudios.push(merged);
  }

  const extToStudio = buildCanonicalExtensionRouting(resolvedStudios);

  fs.writeFileSync(
    paths.generatedJson,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        host: lock.host,
        ...(r2Decoupled ? { deliveryMode: 'r2-lazy' } : {}),
        studios: resolvedStudios,
      },
      null,
      2,
    ) + '\n',
  );

  fs.writeFileSync(paths.chunkManifestJson, JSON.stringify(chunkManifest, null, 2) + '\n');

  fs.writeFileSync(
    paths.docTypesJson,
    JSON.stringify(
      {
        bundleId: lock.host.bundleId,
        urlSchemes: ['openscienceinfra', ...resolvedStudios.map((s) => s.urlScheme)],
        extensionRouting: extToStudio,
        documentTypes: resolvedStudios.map((s) => ({
          studio: s.slug,
          name: `${s.name} Document`,
          extensions: s.supportedExtensions,
        })),
      },
      null,
      2,
    ) + '\n',
  );

  fs.writeFileSync(paths.rustRoutingRs, renderRustRoutingModule(extToStudio, resolvedStudios));

  if (updateLock && lockChanged) {
    fs.writeFileSync(LOCK_PATH, JSON.stringify(lock, null, 2) + '\n');
    console.log('[sync-studios] Updated studios.lock.json with pinned gitCommit and bundleSha256 digests.');
  }

  console.log(
    `[sync-studios] Wrote ${resolvedStudios.length} studios (${resolvedStudios.length - missingCount} bundled, ${missingCount} pending${r2Decoupled ? ', r2-decoupled' : ''}) and ${Object.keys(extToStudio).length} canonical file extension routes.`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSync({
    strict: process.argv.includes('--strict'),
    verifyLock: process.argv.includes('--verify-lock'),
    updateLock: process.argv.includes('--update-lock'),
    r2Decoupled: process.argv.includes('--r2-decoupled'),
  });
}
