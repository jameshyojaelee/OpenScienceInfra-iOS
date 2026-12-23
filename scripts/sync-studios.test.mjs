import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertSafeTargetDir,
  buildCanonicalExtensionRouting,
  validateStudioManifest,
  validateStudioSlug,
} from './sync-studios.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('P0-OSI-3: rejects unsafe or traversal studio slugs before any rmSync path join', () => {
  for (const bad of ['', '../evil', '../../etc', 'a/b', '.hidden', 'UPPER', '-dash', 'a'.repeat(33)]) {
    assert.throws(() => validateStudioSlug(bad));
    assert.throws(() => assertSafeTargetDir('/tmp/hub/studios', bad));
  }
  assert.equal(validateStudioSlug('cytocount'), 'cytocount');
  assert.equal(
    assertSafeTargetDir('/tmp/hub/studios', 'cytocount'),
    path.resolve('/tmp/hub/studios/cytocount'),
  );
});

test('P0-OSI-3: validates studio manifest schema strictly', () => {
  assert.doesNotThrow(() =>
    validateStudioManifest(
      {
        schemaVersion: 1,
        slug: 'cytocount',
        name: 'CytoCount',
        version: '2.6.0',
        discipline: 'biology',
        accentHex: '#34d399',
        supportedExtensions: ['tif', 'heic'],
      },
      'cytocount',
    ),
  );

  assert.throws(() => validateStudioManifest({ schemaVersion: 99, slug: 'x' }, 'x'));
  assert.throws(() =>
    validateStudioManifest(
      { schemaVersion: 1, slug: 'other', name: 'X', version: '1.0.0', discipline: 'biology' },
      'expected',
    ),
  );
  assert.throws(() =>
    validateStudioManifest(
      { schemaVersion: 1, slug: 'x', name: 'X', version: '1.0.0', discipline: 'physics' },
      'x',
    ),
  );
  assert.throws(() =>
    validateStudioManifest(
      { schemaVersion: 1, slug: 'x', name: 'X', version: '1.0.0', discipline: 'biology', accentHex: 'red' },
      'x',
    ),
  );
});

test('P0-OSI-3: studios.lock.json pins gitCommit and 64-char bundleSha256 for all 7 studios', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'studios.lock.json'), 'utf8'));
  assert.ok(lock.studios.length >= 7);
  for (const s of lock.studios) {
    assert.equal(validateStudioSlug(s.slug), s.slug);
    assert.equal(typeof s.gitCommit, 'string');
    assert.ok(s.gitCommit.length >= 7, `${s.slug} missing gitCommit`);
    assert.match(s.bundleSha256, /^[0-9a-f]{64}$/, `${s.slug} missing bundleSha256`);
  }
  const cyto = lock.studios.find((s) => s.slug === 'cytocount');
  assert.equal(cyto?.version, '2.6.0');
});

test('P0-OSI-2 & P0-OSI-4: canonical .csv/.heic routing and CytoCount folder parity across JSON, JS, and Rust', () => {
  const generated = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'apps/hub/src/generated/studios.json'), 'utf8'),
  );
  const canonical = buildCanonicalExtensionRouting(generated.studios);
  assert.equal(canonical.csv, 'sigcurve');
  assert.equal(canonical.tsv, 'sigcurve');
  assert.equal(canonical.heic, 'pixelogy');
  assert.equal(canonical.heif, 'pixelogy');

  const docTypes = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'src-tauri/generated/osi-document-types.json'), 'utf8'),
  );
  assert.equal(docTypes.extensionRouting.csv, 'sigcurve');
  assert.equal(docTypes.extensionRouting.heic, 'pixelogy');

  const rustRouting = fs.readFileSync(path.join(REPO_ROOT, 'src-tauri/src/generated_routing.rs'), 'utf8');
  assert.ok(rustRouting.includes('("csv", "sigcurve")'));
  assert.ok(rustRouting.includes('("heic", "pixelogy")'));
  assert.ok(rustRouting.includes('("cytocount", "CellCounts")'));
});

test('P0-OSI-1, P0-OSI-2 & P0-OSI-5: PWA shim enforces open_image_path, HEIC, collision-safe imports, and Hub-only offline toggle', () => {
  const shim = fs.readFileSync(path.join(REPO_ROOT, 'apps/hub/public/osi-pwa-shim.js'), 'utf8');
  assert.ok(shim.includes("case 'open_image_path':"));
  assert.ok(shim.includes("heic: 'pixelogy'"));
  assert.ok(shim.includes("heif: 'pixelogy'"));
  assert.ok(shim.includes('um_per_px: null'));
  assert.ok(shim.includes("calibrationSource: 'uncalibrated'"));
  assert.ok(shim.includes('only the Hub shell may change Strict Offline Mode'));
  assert.ok(shim.includes("schemaVersion: 'osi-handoff-v2'"));
  assert.ok(shim.includes('fromApp: fromSlug'));
  assert.ok(shim.includes('toApp: toSlug'));
  assert.ok(shim.includes("protocol: 'osi-handoff-v2'"));
  assert.ok(shim.includes('sanitizeSubdir'));
  assert.ok(shim.includes("summary_only"));
});

test('P0-OSI-5: repository includes MIT LICENSE and Hub-scoped Strict Offline ACL', () => {
  const license = fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8');
  assert.ok(license.includes('MIT License'));

  const defaultToml = fs.readFileSync(
    path.join(REPO_ROOT, 'plugins/tauri-plugin-osi-platform/permissions/default.toml'),
    'utf8',
  );
  const defaultPermsBlock = defaultToml.slice(defaultToml.indexOf('permissions = ['));
  assert.ok(!defaultPermsBlock.includes('"allow-set-strict-offline"'));

  const hubToml = fs.readFileSync(
    path.join(REPO_ROOT, 'plugins/tauri-plugin-osi-platform/permissions/hub.toml'),
    'utf8',
  );
  const hubPermsBlock = hubToml.slice(hubToml.indexOf('permissions = ['));
  assert.ok(hubPermsBlock.includes('"allow-set-strict-offline"'));
});
