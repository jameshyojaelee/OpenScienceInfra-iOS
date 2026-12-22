#!/usr/bin/env node
/**
 * sync-studios.mjs
 *
 * Reads `studios.lock.json`, copies each studio's built `dist-ios/` bundle into
 * `apps/hub/public/studios/<slug>/`, merges every `studio.manifest.json` into
 * `apps/hub/src/generated/studios.json`, and generates `src-tauri/gen/osi-document-types.json`
 * (used to populate iOS Info.plist CFBundleDocumentTypes & UTImportedTypeDeclarations).
 *
 * Adding App #7+ requires ONLY adding an entry to `studios.lock.json` and running this script.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCK_PATH = path.join(ROOT, 'studios.lock.json');
const HUB_STUDIOS_DIR = path.join(ROOT, 'apps', 'hub', 'public', 'studios');
const GENERATED_JSON = path.join(ROOT, 'apps', 'hub', 'src', 'generated', 'studios.json');
const CHUNK_MANIFEST_JSON = path.join(ROOT, 'apps', 'hub', 'public', 'chunk-manifest.json');
const DOC_TYPES_JSON = path.join(ROOT, 'src-tauri', 'generated', 'osi-document-types.json');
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

const strict = process.argv.includes('--strict');
const lock = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));

fs.mkdirSync(HUB_STUDIOS_DIR, { recursive: true });
fs.mkdirSync(path.dirname(GENERATED_JSON), { recursive: true });
fs.mkdirSync(path.dirname(DOC_TYPES_JSON), { recursive: true });

const FALLBACK_META = {
  pstash: {
    tagline: 'Molecular cloning, plasmid maps & sequencing checks',
    replaces: 'SnapGene & Benchling',
    accentHex: '#a78bfa',
    supportedExtensions: ['pstash', 'dna', 'rna', 'prot', 'gb', 'gbk', 'ape', 'fa', 'fasta', 'fastq', 'ab1', 'scf', 'ztr', 'gff3', 'xdna'],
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
    supportedExtensions: ['fcs', 'wsp', 'flowcyto', 'xml'],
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
    supportedExtensions: ['tif', 'tiff', 'ome', 'czi', 'nd2', 'lif', 'svs', 'dcm', 'nii', 'png', 'jpg', 'jpeg', 'dng'],
    handoffIn: ['image/tiff', 'image/png'],
    handoffOut: ['text/csv', 'image/png', 'image/tiff', 'application/pdf'],
    supportsApplePencil: true,
    requiresCamera: true,
    requiresVideoExport: false,
  },
  cytocount: {
    tagline: 'On-device brightfield and fluorescence cell counting.',
    replaces: 'Countess 3 FL / manual hemocytometer clickers',
    accentHex: '#34d399',
    supportedExtensions: ['tif', 'tiff', 'png', 'jpg', 'jpeg'],
    handoffIn: ['image/tiff', 'image/png', 'image/jpeg'],
    handoffOut: ['text/csv', 'image/png', 'application/pdf'],
    supportsApplePencil: false,
    requiresCamera: true,
    requiresVideoExport: false,
  },
  bondsmith: {
    tagline: 'Publication chemical CAD & 120fps Bruker 1D NMR',
    replaces: 'ChemDraw & MestReNova',
    accentHex: '#fb7185',
    supportedExtensions: ['chem', 'chemz', 'mol', 'sdf', 'cdxml', 'jdx', 'dx', 'fid'],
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
    supportedExtensions: ['sigcurve', 'pzfx', 'prism', 'csv', 'tsv', 'xlsx'],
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
    supportedExtensions: ['figsmith', 'figsmithz', 'svg'],
    handoffIn: ['image/svg+xml', 'application/pdf', 'image/png', 'image/tiff'],
    handoffOut: ['image/svg+xml', 'application/pdf', 'video/mp4', 'image/gif'],
    supportsApplePencil: true,
    requiresCamera: false,
    requiresVideoExport: true,
  },
};

const STATIC_STUDIO_SKIP_ROOT_FILES = new Set(['sw.js', 'manifest.json', 'manifest.webmanifest']);

function copyDirRecursive(src, dest, skipRootFiles = null) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipRootFiles && skipRootFiles.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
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
      .replace(/^\s*<meta[^>]+name=["'](?:mobile-web-app-capable|apple-mobile-web-app-capable|apple-mobile-web-app-status-bar-style|apple-mobile-web-app-title)["'][^>]*>\r?\n?/gim, '');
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

const resolvedStudios = [];
const extToStudio = {};
const chunkManifest = {};
let missingCount = 0;

for (const studio of lock.studios) {
  const distDir = path.resolve(ROOT, studio.distIosPath);
  const manifestPath = path.join(distDir, 'studio.manifest.json');
  const targetDir = path.join(HUB_STUDIOS_DIR, studio.slug);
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

  if (fs.existsSync(distDir) && fs.existsSync(manifestPath)) {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.schemaVersion !== 1 || manifest.slug !== studio.slug) {
      throw new Error(`Invalid studio.manifest.json for ${studio.slug}: ${manifestPath}`);
    }
    copyDirRecursive(distDir, targetDir);
    injectPwaShimIntoEntry(targetDir, manifest.entry || 'index.html');
    splitOversizedAssets(targetDir, studio.slug, chunkManifest);
    bundled = true;
    console.log(`[sync-studios] Synced ${studio.slug} v${manifest.version} -> ${path.relative(ROOT, targetDir)}`);
  } else if (studio.staticWeb && fs.existsSync(distDir) && fs.existsSync(path.join(distDir, studio.entry || 'index.html'))) {
    manifest = {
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
    };
    copyDirRecursive(distDir, targetDir, STATIC_STUDIO_SKIP_ROOT_FILES);
    injectPwaShimIntoEntry(targetDir, manifest.entry, true);
    splitOversizedAssets(targetDir, studio.slug, chunkManifest);
    bundled = true;
    console.log(`[sync-studios] Synced static web studio ${studio.slug} v${manifest.version} -> ${path.relative(ROOT, targetDir)}`);
  } else {
    missingCount += 1;
    const msg = `[sync-studios] Pending module build for ${studio.slug} (expected ${path.relative(ROOT, manifestPath)})`;
    if (strict) {
      throw new Error(msg);
    }
    console.warn(msg);
  }

  const merged = {
    schemaVersion: 1,
    slug: studio.slug,
    name: manifest?.name ?? studio.name,
    version: manifest?.version ?? '0.1.0-dev',
    discipline: manifest?.discipline ?? studio.discipline,
    tagline: manifest?.tagline ?? fallback.tagline,
    replaces: manifest?.replaces ?? fallback.replaces,
    accentHex: manifest?.accentHex ?? fallback.accentHex,
    icon: bundled && manifest?.icon ? `./studios/${studio.slug}/${manifest.icon}` : null,
    entry: `./studios/${studio.slug}/${manifest?.entry ?? 'index.html'}`,
    pluginName: manifest?.pluginName ?? studio.slug,
    urlScheme: studio.urlScheme ?? studio.slug,
    supportedExtensions: manifest?.supportedExtensions ?? fallback.supportedExtensions,
    handoffIn: manifest?.handoffIn ?? fallback.handoffIn,
    handoffOut: manifest?.handoffOut ?? fallback.handoffOut,
    minRamMb: manifest?.minRamMb ?? 256,
    supportsApplePencil: manifest?.supportsApplePencil ?? fallback.supportsApplePencil,
    requiresCamera: manifest?.requiresCamera ?? fallback.requiresCamera,
    requiresVideoExport: manifest?.requiresVideoExport ?? fallback.requiresVideoExport,
    odrPacks: manifest?.odrPacks ?? studio.odrPacks ?? [],
    bundled,
  };

  for (const ext of merged.supportedExtensions) {
    const clean = String(ext).toLowerCase().replace(/^\./, '');
    if (clean && !extToStudio[clean]) {
      extToStudio[clean] = studio.slug;
    }
  }

  resolvedStudios.push(merged);
}

fs.writeFileSync(
  GENERATED_JSON,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      host: lock.host,
      studios: resolvedStudios,
    },
    null,
    2,
  ) + '\n',
);

fs.writeFileSync(CHUNK_MANIFEST_JSON, JSON.stringify(chunkManifest, null, 2) + '\n');

fs.writeFileSync(
  DOC_TYPES_JSON,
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

console.log(
  `[sync-studios] Wrote ${resolvedStudios.length} studios (${resolvedStudios.length - missingCount} bundled, ${missingCount} pending) and ${Object.keys(extToStudio).length} file extension routes.`,
);
