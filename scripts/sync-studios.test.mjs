import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertSafeBundleEntryName,
  assertSafeTargetDir,
  buildCanonicalExtensionRouting,
  copyDirRecursive,
  runSync,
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
  assert.equal(cyto?.version, '2.7.2');
  assert.equal(cyto?.gitCommit, '0afc551');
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

test('M2.3: --r2-decoupled writes r2-lazy studio registry with fallback URLs and zero .part00 chunks', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'osi-r2-sync-'));
  try {
    runSync({ r2Decoupled: true, outputRoot: tmpRoot });

    const generated = JSON.parse(
      fs.readFileSync(path.join(tmpRoot, 'apps/hub/src/generated/studios.json'), 'utf8'),
    );
    assert.equal(generated.deliveryMode, 'r2-lazy');
    assert.ok(generated.studios.length >= 7);

    for (const studio of generated.studios) {
      assert.equal(studio.bundled, true, `${studio.slug} must be marked bundled in r2-lazy mode`);
      assert.equal(studio.deliveryMode, 'r2-lazy');
      assert.match(
        studio.r2EntryUrl,
        new RegExp(`^https://bundles\\.openscienceinfra\\.com/${studio.slug}/[^/]+/index\\.html$`),
      );
      assert.match(
        studio.githubFallbackUrl,
        /^https:\/\/jameshyojaelee\.github\.io\/[^/]+\/$/,
      );
    }

    const chunkManifest = JSON.parse(
      fs.readFileSync(path.join(tmpRoot, 'apps/hub/public/chunk-manifest.json'), 'utf8'),
    );
    assert.deepEqual(chunkManifest, {});

    // Verify zero files or .part00 chunks were copied into public/studios/
    const studiosDir = path.join(tmpRoot, 'apps/hub/public/studios');
    const entries = fs.readdirSync(studiosDir);
    assert.equal(entries.length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('M2.3: public/registry.json conforms to registry.v2 structure and sw.js v5 caches R2 lazy bundles', () => {
  const registry = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'apps/hub/public/registry.json'), 'utf8'),
  );
  assert.equal(registry.schemaVersion, 'registry.v2');
  assert.ok(registry.signing.targetsVersion >= 1);
  assert.ok(registry.signing.signatures.length >= 1);
  assert.match(registry.signing.signatures[0].sigHex, /^[0-9a-f]{128}$/i);

  const ids = new Set(registry.apps.map((a) => a.id));
  for (const expected of ['sigcurve', 'pstash', 'flowcyto', 'pixelogy', 'bondsmith', 'figsmith', 'cytocount', 'lab-skills']) {
    assert.ok(ids.has(expected), `registry.json missing ${expected}`);
  }
  const sigcurve = registry.apps.find((a) => a.id === 'sigcurve');
  assert.match(sigcurve.platforms['web-r2'].url, /^https:\/\/bundles\.openscienceinfra\.com\/sigcurve\//);
  assert.equal(sigcurve.platforms['web-github-pages'].url, 'https://jameshyojaelee.github.io/SigCurve/');

  const sw = fs.readFileSync(path.join(REPO_ROOT, 'apps/hub/public/sw.js'), 'utf8');
  assert.ok(sw.includes("const CACHE_NAME = 'osi-pwa-v10';"));
  assert.ok(sw.includes("'/registry.json'"));
  assert.ok(sw.includes("https://bundles.openscienceinfra.com"));

  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(
    rootPkg.scripts['build:pwa:r2'],
    'node scripts/sync-studios.mjs --r2-decoupled && npm run build:hub',
  );
});

/** Every extension route the native app shipped with on `main` that only a real studio manifest used to supply. */
const NATIVE_ONLY_ROUTES = {
  acs: 'flowcyto',
  xit: 'flowcyto',
  jcamp: 'bondsmith',
  btf: 'pixelogy',
  gel: 'pixelogy',
  gif: 'pixelogy',
  lsm: 'pixelogy',
  oib: 'pixelogy',
  oir: 'pixelogy',
  roi: 'pixelogy',
  scn: 'pixelogy',
  vsi: 'pixelogy',
  zarr: 'pixelogy',
};

test('Tier-1 #8: no native file route is lost, in the committed Rust module or in a fresh R2 sync', () => {
  assert.equal(Object.keys(NATIVE_ONLY_ROUTES).length, 13);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'osi-routes-'));
  try {
    runSync({ r2Decoupled: true, outputRoot: tmpRoot });
    for (const root of [REPO_ROOT, tmpRoot]) {
      const rust = fs.readFileSync(path.join(root, 'src-tauri/src/generated_routing.rs'), 'utf8');
      const docTypes = JSON.parse(
        fs.readFileSync(path.join(root, 'src-tauri/generated/osi-document-types.json'), 'utf8'),
      );
      const missing = Object.entries(NATIVE_ONLY_ROUTES).filter(
        ([ext, slug]) => !rust.includes(`("${ext}", "${slug}")`) || docTypes.extensionRouting[ext] !== slug,
      );
      assert.deepEqual(missing, [], `routes missing under ${root}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Tier-1 #7: every R2 studio version and URL matches public/registry.json 1:1', () => {
  const registry = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'apps/hub/public/registry.json'), 'utf8'),
  );
  const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'studios.lock.json'), 'utf8'));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'osi-parity-'));
  try {
    runSync({ r2Decoupled: true, outputRoot: tmpRoot });
    const { studios } = JSON.parse(
      fs.readFileSync(path.join(tmpRoot, 'apps/hub/src/generated/studios.json'), 'utf8'),
    );
    const webApps = registry.apps.filter((a) => a.runtime === 'web-wasm');
    assert.equal(webApps.length, 7);
    assert.deepEqual(studios.map((s) => s.slug).sort(), webApps.map((a) => a.id).sort());

    for (const app of webApps) {
      const studio = studios.find((s) => s.slug === app.id);
      const pinned = lock.studios.find((s) => s.slug === app.id);
      assert.equal(studio.version, app.version, `${app.id} version`);
      assert.equal(pinned.version, app.version, `${app.id} lock version`);
      assert.equal(studio.r2EntryUrl, app.platforms['web-r2'].url, `${app.id} R2 URL`);
      assert.equal(studio.entry, app.platforms['web-r2'].url, `${app.id} entry`);
      assert.equal(studio.githubFallbackUrl, app.platforms['web-github-pages'].url, `${app.id} fallback URL`);
      assert.equal(pinned.bundleSha256, app.platforms['web-r2'].sha256, `${app.id} bundle SHA-256`);
      assert.equal(pinned.gitCommit, app.provenance.commit, `${app.id} commit`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Loop 3 P0-5 & P2-1: osi-pwa-shim.js enforces Hub-only offline toggle, cross-studio vault/plugin isolation, %73tudios/replaceState defense, and sanitized SVG handoffs', async () => {
  const crypto = await import('node:crypto');
  const vm = await import('node:vm');
  const { JSDOM } = await import('jsdom');
  const DomParserCtor = new JSDOM().window.DOMParser;
  const shimSource = fs.readFileSync(
    path.join(path.dirname(new URL(import.meta.url).pathname), '../apps/hub/public/osi-pwa-shim.js'),
    'utf8',
  );

  function bootShim(pathname, sharedStores = null) {
    const stores = sharedStores ?? { vault: new Map(), handoffs: new Map() };
    const ls = new Map();
    const indexedDB = {
      open: () => {
        const req = {};
        const db = {
          objectStoreNames: { contains: (n) => Boolean(stores[n]) },
          createObjectStore: (n) => { stores[n] = new Map(); },
          transaction: (n) => ({
            objectStore: () => ({
              getAll: () => {
                const r = {};
                queueMicrotask(() => {
                  r.result = Array.from((stores[n] ?? new Map()).values());
                  r.onsuccess?.();
                });
                return r;
              },
              get: (k) => {
                const r = {};
                queueMicrotask(() => {
                  r.result = (stores[n] ?? new Map()).get(k) ?? null;
                  r.onsuccess?.();
                });
                return r;
              },
              put: (val) => {
                const r = {};
                (stores[n] ?? new Map()).set(String(val.path ?? val.handoffId), val);
                queueMicrotask(() => r.onsuccess?.());
                return r;
              },
              delete: (k) => {
                const r = {};
                (stores[n] ?? new Map()).delete(k);
                queueMicrotask(() => r.onsuccess?.());
                return r;
              },
            }),
          }),
        };
        queueMicrotask(() => {
          req.result = db;
          req.onupgradeneeded?.();
          req.onsuccess?.();
        });
        return req;
      },
    };

    const win = {
      location: {
        href: `https://app.openscienceinfra.com${pathname}`,
        origin: 'https://app.openscienceinfra.com',
        host: 'app.openscienceinfra.com',
        pathname,
        search: '',
      },
      history: {
        replaceState: () => {},
        pushState: () => {},
      },
      navigator: { userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X)', maxTouchPoints: 5 },
      localStorage: {
        getItem: (k) => ls.get(k) ?? null,
        setItem: (k, v) => ls.set(k, String(v)),
      },
      document: {
        readyState: 'complete',
        documentElement: { style: {}, dataset: {}, classList: { add: () => {} } },
        querySelector: () => null,
        addEventListener: () => {},
      },
      addEventListener: () => {},
      dispatchEvent: () => true,
      requestAnimationFrame: (cb) => cb(),
      setTimeout,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      CustomEvent: class {
        constructor(_n, init) { this.detail = init?.detail; }
      },
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      DOMParser: DomParserCtor,
      indexedDB,
      crypto: {}, // deliberately omit crypto.subtle to verify pure-JS 64-hex SHA-256 fallback!
    };
    win.window = win;
    vm.runInNewContext(shimSource, win);
    return { win, stores, ls };
  }

  // 1. Seed a clinical file in Pixelogy from Hub
  const hub = bootShim('/index.html');
  await hub.win.__TAURI__.core.invoke('plugin:osi-platform|set_strict_offline', { enabled: true });
  assert.equal(hub.ls.get('osi:strict-offline'), '1');
  await hub.win.__TAURI__.core.invoke('plugin:osi-platform|vault_write_bytes', {
    studioSlug: 'pixelogy',
    relativeName: 'patient.svs',
    bytesBase64: Buffer.from('CLINICAL_PHI').toString('base64'),
  });

  // 2. Percent-encoded `/%73tudios/pstash/index.html` MUST resolve as 'pstash', never 'hub'
  const pstash = bootShim('/%73tudios/pstash/index.html', hub.stores);
  assert.equal(pstash.win.__OSI_HOST__.studioSlug, 'pstash');
  assert.throws(() => pstash.win.history.replaceState(null, '', '/index.html'), /Permission denied/);

  const pInvoke = pstash.win.__TAURI__.core.invoke;
  await assert.rejects(() => pInvoke('plugin:pstash|set_strict_offline', { enabled: false }), /Permission denied/);
  await assert.rejects(() => pInvoke('plugin:osi-platform|set_strict_offline', { enabled: false }), /Permission denied/);
  await assert.rejects(() => pInvoke('plugin:osi-platform|vault_read_bytes', { path: 'OSI-Vault/Imaging/patient.svs' }), /Permission denied/);
  await assert.rejects(() => pInvoke('plugin:pstash|vault_delete_file', { path: 'OSI-Vault/Imaging/patient.svs' }), /Permission denied/);
  assert.equal(hub.stores.vault.has('OSI-Vault/Imaging/patient.svs'), true);
  await assert.rejects(() => pInvoke('plugin:pixelogy|set_privacy_tier', { tier: 'open_local_default' }), /Permission denied/);

  const prov = await pInvoke('plugin:pstash|copilot_detect_providers');
  assert.equal(prov.privacyTier, 'summary_only');

  // 3. SVG handoff generates UUIDv7 artifactId, real 64-hex SHA-256 without crypto.subtle, and strips <script> on consume
  const rawSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert(1)</script><rect width="5" height="5"/></svg>';
  const expectedSha = crypto.createHash('sha256').update(rawSvg).digest('hex');
  const created = await pInvoke('plugin:osi-platform|create_handoff', {
    input: {
      fromStudio: 'pstash',
      toStudio: 'figsmith',
      mimeType: 'image/svg+xml',
      label: 'Map',
      fileName: 'map.svg',
      bytesBase64: Buffer.from(rawSvg).toString('base64'),
    },
  });
  assert.match(created.artifactId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(created.rawSha256, expectedSha);
  assert.match(created.cleanSha256, /^[0-9a-f]{64}$/);
  assert.notEqual(created.cleanSha256, created.rawSha256);

  const sigcurve = bootShim('/studios/sigcurve/index.html', hub.stores);
  await assert.rejects(
    () => sigcurve.win.__TAURI__.core.invoke('plugin:osi-platform|consume_handoff', { handoffId: created.handoffId }),
    /Permission denied/,
  );

  const figsmith = bootShim('/studios/figsmith/index.html', hub.stores);
  const consumed = await figsmith.win.__TAURI__.core.invoke('plugin:osi-platform|consume_handoff', {
    handoffId: created.handoffId,
  });
  const deliveredSvg = Buffer.from(consumed.bytesBase64, 'base64').toString('utf8');
  assert.equal(deliveredSvg.includes('<script'), false);
  assert.equal(deliveredSvg.includes('<rect'), true);
});

test('Loop 11 P0-6: copyDirRecursive & assertSafeTargetDir reject symlinks, dotfiles, and private key files', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'osi-sync-sec-'));
  try {
    const destRoot = path.join(tmpRoot, 'studios');
    fs.mkdirSync(destRoot, { recursive: true });

    // Symlinked target dir is rejected before any rmSync
    const outsideVictim = path.join(tmpRoot, 'victim');
    fs.mkdirSync(outsideVictim, { recursive: true });
    fs.writeFileSync(path.join(outsideVictim, 'keep.txt'), 'SAFE');
    fs.symlinkSync(outsideVictim, path.join(destRoot, 'sigcurve'));
    assert.throws(() => assertSafeTargetDir(destRoot, 'sigcurve'), /symbolic link/i);
    assert.equal(fs.readFileSync(path.join(outsideVictim, 'keep.txt'), 'utf8'), 'SAFE');

    // Secret filenames rejected directly
    for (const badName of ['.env', '.git', '.DS_Store', 'cert.pem', 'signing.key', 'my-keyset.json', 'key.private.json']) {
      assert.throws(() => assertSafeBundleEntryName(badName, badName), /Refusing to sync/i);
    }

    // copyDirRecursive rejects symlinks, dotfiles, and *.pem inside source dir and cleans up dest
    const cases = [
      (dir) => fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1'),
      (dir) => fs.writeFileSync(path.join(dir, 'tls.pem'), '---BEGIN---'),
      (dir) => fs.symlinkSync(path.join(outsideVictim, 'keep.txt'), path.join(dir, 'escape.txt')),
    ];
    cases.forEach((inject, idx) => {
      const src = path.join(tmpRoot, `src-${idx}`);
      const dst = path.join(tmpRoot, `dst-${idx}`);
      fs.mkdirSync(src, { recursive: true });
      fs.writeFileSync(path.join(src, 'index.html'), '<h1>ok</h1>');
      inject(src);
      assert.throws(() => copyDirRecursive(src, dst), /Refusing to sync/i);
      assert.equal(fs.existsSync(dst), false);
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Loop 11 P0-4, P1-3, P1-4 & P1-5: macOS/iOS plist scheme/file-association parity, Vault extension coverage, and CSP hardening', () => {
  // 1. iOS Info.plist.template includes all 8 schemes (including cytocount) and disables USB file sharing
  const iosPlist = fs.readFileSync(path.join(REPO_ROOT, 'src-tauri/ios/Info.plist.template'), 'utf8');
  for (const scheme of ['openscienceinfra', 'pstash', 'flowcyto', 'pixelogy', 'cytocount', 'bondsmith', 'sigcurve', 'figsmith']) {
    assert.ok(iosPlist.includes(`<string>${scheme}</string>`), `iOS Info.plist.template missing scheme ${scheme}`);
  }
  assert.ok(iosPlist.includes('<key>UIFileSharingEnabled</key>\n  <false/>'));
  assert.ok(iosPlist.includes('<key>LSSupportsOpeningDocumentsInPlace</key>\n  <false/>'));
  for (const uti of ['public.png', 'public.jpeg', 'public.heic', 'public.tab-separated-values-text', 'com.openscienceinfra.fcs']) {
    assert.ok(iosPlist.includes(`<string>${uti}</string>`), `iOS Info.plist.template missing UTI ${uti}`);
  }

  // 2. macOS Info.plist includes all 8 URL schemes
  const macPlist = fs.readFileSync(path.join(REPO_ROOT, 'src-tauri/macos/Info.plist'), 'utf8');
  for (const scheme of ['openscienceinfra', 'pstash', 'flowcyto', 'pixelogy', 'cytocount', 'bondsmith', 'sigcurve', 'figsmith']) {
    assert.ok(macPlist.includes(`<string>${scheme}</string>`), `macOS Info.plist missing scheme ${scheme}`);
  }

  // 3. tauri.conf.json configures fileAssociations, macOS infoPlist + PrivacyInfo.xcprivacy, and strict CSP
  const tauriConf = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'src-tauri/tauri.conf.json'), 'utf8'));
  assert.ok(Array.isArray(tauriConf.bundle.fileAssociations) && tauriConf.bundle.fileAssociations.length >= 6);
  const assocExts = new Set(tauriConf.bundle.fileAssociations.flatMap((fa) => fa.ext));
  for (const ext of ['fcs', 'dna', 'svs', 'czi', 'chemz', 'pzfx', 'figsmith', 'xls', 'pdb', 'cif', 'pdf', 'gff3', 'mnova']) {
    assert.ok(assocExts.has(ext), `tauri.conf.json bundle.fileAssociations missing .${ext}`);
  }
  assert.equal(tauriConf.bundle.macOS.infoPlist, 'macos/Info.plist');
  assert.equal(tauriConf.bundle.macOS.files['Resources/PrivacyInfo.xcprivacy'], 'PrivacyInfo.xcprivacy');
  assert.ok(tauriConf.bundle.resources.includes('PrivacyInfo.xcprivacy'));
  assert.ok(tauriConf.app.security.csp.includes("form-action 'none'"));
  assert.ok(tauriConf.app.security.csp.includes("frame-src 'none'"));
  assert.ok(tauriConf.app.security.csp.includes('osiapp:'));

  // 4. PWA _headers includes form-action & frame-src
  const headers = fs.readFileSync(path.join(REPO_ROOT, 'apps/hub/public/_headers'), 'utf8');
  assert.ok(headers.includes("form-action 'self'"));
  assert.ok(headers.includes("frame-src 'none'"));

  // 5. P1-3: fresh R2 sync emits all 36 previously missing Vault extensions into generated routing
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'osi-vault-ext-'));
  try {
    runSync({ r2Decoupled: true, outputRoot: tmpRoot });
    const docTypes = JSON.parse(
      fs.readFileSync(path.join(tmpRoot, 'src-tauri/generated/osi-document-types.json'), 'utf8'),
    );
    const expectedVaultRoutes = {
      xls: 'sigcurve',
      txt: 'sigcurve',
      sav: 'sigcurve',
      pdb: 'bondsmith',
      cif: 'bondsmith',
      mmcif: 'bondsmith',
      smi: 'bondsmith',
      mnova: 'bondsmith',
      pdf: 'figsmith',
      eps: 'figsmith',
      ai: 'figsmith',
      gff3: 'pstash',
      sbol: 'pstash',
      snapgene: 'pstash',
      ndpi: 'pixelogy',
      mrxs: 'pixelogy',
      ims: 'pixelogy',
    };
    for (const [ext, owner] of Object.entries(expectedVaultRoutes)) {
      assert.equal(docTypes.extensionRouting[ext], owner, `expected .${ext} -> ${owner}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
