import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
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

test('rejects unsafe or traversal studio slugs before any rmSync path join', () => {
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

test('validates studio manifest schema strictly', () => {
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

test('studios.lock.json pins gitCommit and 64-char bundleSha256 for all 7 studios', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'studios.lock.json'), 'utf8'));
  assert.ok(lock.studios.length >= 7);
  for (const s of lock.studios) {
    assert.equal(validateStudioSlug(s.slug), s.slug);
    assert.equal(typeof s.gitCommit, 'string');
    assert.ok(s.gitCommit.length >= 7, `${s.slug} missing gitCommit`);
    assert.match(s.bundleSha256, /^[0-9a-f]{64}$/, `${s.slug} missing bundleSha256`);
  }
  const cyto = lock.studios.find((s) => s.slug === 'cytocount');
  assert.equal(cyto?.version, '2.9.0');
  assert.equal(cyto?.gitCommit, 'b6379f6');
});

test('canonical .csv/.heic routing and CytoCount folder parity across JSON, JS, and Rust', () => {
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

test('PWA shim enforces open_image_path, HEIC, collision-safe imports, and Hub-only offline toggle', () => {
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

test('repository includes MIT LICENSE and Hub-scoped Strict Offline ACL', () => {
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
  assert.ok(sw.includes("const CACHE_NAME = 'osi-pwa-v12';"));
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

test('osi-pwa-shim.js enforces Hub-only offline toggle, cross-studio vault/plugin isolation, %73tudios/replaceState defense, and sanitized SVG handoffs', async () => {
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

test('copyDirRecursive & assertSafeTargetDir reject symlinks, dotfiles, and private key files', () => {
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

test('macOS/iOS plist scheme/file-association parity, Vault extension coverage, and CSP hardening', () => {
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
  assert.ok(tauriConf.app.security.csp.includes("frame-src osiwidget: http://osiwidget.localhost https://osiwidget.localhost"));
  assert.ok(tauriConf.app.security.csp.includes('osiapp:'));

  // 4. PWA _headers includes form-action & frame-src
  const headers = fs.readFileSync(path.join(REPO_ROOT, 'apps/hub/public/_headers'), 'utf8');
  assert.ok(headers.includes("form-action 'self'"));
  assert.ok(headers.includes("frame-src 'none'"));

  // 5. Fresh R2 sync emits all 36 previously missing Vault extensions into generated routing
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

test('PWA PNG/JPEG/SVG firewall, privacy-tier lock, frozen __TAURI__, SW R2 network-first & offline install, and repo hygiene', async () => {
  const vm = await import('node:vm');
  const zlib = await import('node:zlib');
  const { JSDOM } = await import('jsdom');
  const DomParserCtor = new JSDOM().window.DOMParser;

  // 1. Repo hygiene checks (no hardcoded scratch paths, HSTS + Permissions-Policy, ios-ci permissions, SECURITY.md)
  const e2eSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/hub/e2e/phase2-e2e.mjs'), 'utf8');
  assert.doesNotMatch(e2eSrc, /\/scratch\//i);
  const headers = fs.readFileSync(path.join(REPO_ROOT, 'apps/hub/public/_headers'), 'utf8');
  assert.ok(headers.includes('Strict-Transport-Security:'));
  assert.ok(headers.includes('Permissions-Policy:'));
  const iosCi = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ios-ci.yml'), 'utf8');
  assert.match(iosCi, /^permissions:\s*\n\s+contents:\s*read/m);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'SECURITY.md')));

  // Helper to construct real IEEE CRC-32 PNG chunks
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const pngChunk = (type, data, badCrc = false) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    const sum = crc32(out.subarray(4, 8 + data.length));
    out.writeUInt32BE(badCrc ? (sum ^ 0xdeadbeef) >>> 0 : sum, 8 + data.length);
    return out;
  };
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr1x1 = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  const validIdatData = zlib.deflateSync(Buffer.from([0, 255, 0, 0]));
  const phiPng = Buffer.concat([
    pngSig,
    pngChunk('IHDR', ihdr1x1),
    pngChunk('tEXt', Buffer.from('Patient\0JaneDoe_MRN8821')),
    pngChunk('IDAT', validIdatData),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const badCrcPng = Buffer.concat([
    pngSig,
    pngChunk('IHDR', ihdr1x1),
    pngChunk('IDAT', validIdatData, true),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const dupIhdrPng = Buffer.concat([
    pngSig,
    pngChunk('IHDR', ihdr1x1),
    pngChunk('IHDR', ihdr1x1),
    pngChunk('IDAT', validIdatData),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const bogusIdatPng = Buffer.concat([
    pngSig,
    pngChunk('IHDR', ihdr1x1),
    pngChunk('IDAT', Buffer.from('NOTZLIB12345')),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);

  // Boot osi-pwa-shim.js for pstash + figsmith
  const shimSource = fs.readFileSync(path.join(REPO_ROOT, 'apps/hub/public/osi-pwa-shim.js'), 'utf8');
  const sharedStores = { vault: new Map(), handoffs: new Map() };
  const sharedLs = new Map();
  const boot = (pathname) => {
    const indexedDB = {
      open: () => {
        const req = {};
        const db = {
          objectStoreNames: { contains: (n) => Boolean(sharedStores[n]) },
          createObjectStore: (n) => { sharedStores[n] = new Map(); },
          transaction: (n) => ({
            objectStore: () => ({
              getAll: () => {
                const r = {};
                queueMicrotask(() => { r.result = Array.from(sharedStores[n].values()); r.onsuccess?.(); });
                return r;
              },
              get: (k) => {
                const r = {};
                queueMicrotask(() => { r.result = sharedStores[n].get(k) ?? null; r.onsuccess?.(); });
                return r;
              },
              put: (val) => {
                const r = {};
                sharedStores[n].set(String(val.path ?? val.handoffId), val);
                queueMicrotask(() => r.onsuccess?.());
                return r;
              },
              delete: (k) => {
                const r = {};
                sharedStores[n].delete(k);
                queueMicrotask(() => r.onsuccess?.());
                return r;
              },
            }),
          }),
        };
        queueMicrotask(() => { req.result = db; req.onupgradeneeded?.(); req.onsuccess?.(); });
        return req;
      },
    };
    const win = {
      location: { href: `https://app.openscienceinfra.com${pathname}`, origin: 'https://app.openscienceinfra.com', host: 'app.openscienceinfra.com', pathname, search: '' },
      history: { replaceState: () => {}, pushState: () => {} },
      navigator: { userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_2 like Mac OS X)', maxTouchPoints: 5 },
      localStorage: { getItem: (k) => sharedLs.get(k) ?? null, setItem: (k, v) => sharedLs.set(k, String(v)) },
      document: { readyState: 'complete', documentElement: { style: {}, dataset: {}, classList: { add: () => {} } }, querySelector: () => null, addEventListener: () => {} },
      addEventListener: () => {},
      dispatchEvent: () => true,
      requestAnimationFrame: (cb) => cb(),
      setTimeout,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      CustomEvent: class { constructor(_n, init) { this.detail = init?.detail; } },
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      DOMParser: DomParserCtor,
      indexedDB,
      crypto: {},
    };
    win.window = win;
    vm.runInNewContext(shimSource, win);
    return win;
  };

  const pstash = boot('/studios/pstash/index.html');
  const figsmith = boot('/studios/figsmith/index.html');
  const pInvoke = pstash.__TAURI__.core.invoke;
  const fInvoke = figsmith.__TAURI__.core.invoke;

  // 2. window.__TAURI__ is frozen & non-writable; set_privacy_tier blocks self-downgrade
  assert.equal(Object.isFrozen(pstash.__TAURI__), true);
  assert.equal(Object.isFrozen(pstash.__TAURI__.core), true);
  assert.equal(Object.getOwnPropertyDescriptor(pstash, '__TAURI__').writable, false);
  await assert.rejects(() => pInvoke('plugin:pstash|set_privacy_tier', { tier: 'open_local_default' }), /Permission denied/);
  assert.equal(await pInvoke('plugin:pstash|set_privacy_tier', { tier: 'strict_offline' }), 'strict_offline');
  await assert.rejects(() => pInvoke('plugin:pstash|set_privacy_tier', { tier: 'summary_only' }), /Permission denied/);

  // 3. osi.panel.png/1 strips tEXt PHI chunks, computes cleanSha256 != rawSha256, and rejects corrupt PNGs
  const pngCreated = await pInvoke('plugin:osi-platform|create_handoff', {
    input: {
      fromStudio: 'pstash',
      toStudio: 'figsmith',
      payloadContract: 'osi.panel.png/1',
      mimeType: 'image/png',
      label: 'Clean Blot Panel',
      fileName: 'blot.png',
      bytesBase64: phiPng.toString('base64'),
    },
  });
  assert.match(pngCreated.cleanSha256, /^[0-9a-f]{64}$/);
  assert.notEqual(pngCreated.cleanSha256, pngCreated.rawSha256);
  const pngConsumed = await fInvoke('plugin:osi-platform|consume_handoff', { handoffId: pngCreated.handoffId });
  const deliveredPng = Buffer.from(pngConsumed.bytesBase64, 'base64');
  assert.equal(deliveredPng.includes(Buffer.from('JaneDoe_MRN8821')), false);
  assert.equal(deliveredPng.includes(Buffer.from('tEXt')), false);

  for (const [label, badPng] of [['bad CRC', badCrcPng], ['dup IHDR', dupIhdrPng], ['bogus IDAT', bogusIdatPng]]) {
    await assert.rejects(
      () =>
        pInvoke('plugin:osi-platform|create_handoff', {
          input: {
            fromStudio: 'pstash',
            toStudio: 'figsmith',
            payloadContract: 'osi.panel.png/1',
            mimeType: 'image/png',
            label: 'Bad PNG',
            fileName: 'bad.png',
            bytesBase64: badPng.toString('base64'),
          },
        }),
      /PNG|CRC|IHDR|IDAT/i,
      `expected rejection for ${label}`,
    );
  }

  // 4. JPEG APP0 JFIF thumbnail PHI is stripped inside inline <image> SVG, and reserved marker 0xF0 is refused
  const jfifWithThumb = Buffer.concat([
    Buffer.from([0xff, 0xd8]), // SOI
    Buffer.from([0xff, 0xe0, 0x00, 0x1c]), // APP0 len=28 (2 + 14 header + 12 bytes thumbnail PHI)
    Buffer.from('JFIF\0', 'ascii'),
    Buffer.from([0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x02, 0x02]), // Xthumb=2, Ythumb=2
    Buffer.from('PHI_PATIENT_', 'ascii'), // 12-byte thumbnail payload
    Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00]), // SOF0
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]), // SOS
    Buffer.from([0x00, 0xff, 0x00, 0xff, 0xd9]), // stuffed byte + EOI
  ]);
  const svgWithJfif = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><image width="10" height="10" href="data:image/jpeg;base64,${jfifWithThumb.toString('base64')}"/></svg>`;
  const jfifHandoff = await pInvoke('plugin:osi-platform|create_handoff', {
    input: {
      fromStudio: 'pstash',
      toStudio: 'figsmith',
      payloadContract: 'osi.panel.svg-raster/1',
      mimeType: 'image/svg+xml',
      label: 'JPEG Panel',
      fileName: 'panel.svg',
      bytesBase64: Buffer.from(svgWithJfif).toString('base64'),
    },
  });
  const jfifConsumed = await fInvoke('plugin:osi-platform|consume_handoff', { handoffId: jfifHandoff.handoffId });
  const cleanedSvgText = Buffer.from(jfifConsumed.bytesBase64, 'base64').toString('utf8');
  const b64Match = /data:image\/jpeg;base64,([A-Za-z0-9+/=]+)/.exec(cleanedSvgText);
  assert.ok(b64Match);
  const cleanedJpeg = Buffer.from(b64Match[1], 'base64');
  assert.equal(cleanedJpeg.includes(Buffer.from('PHI_PATIENT_')), false, 'APP0 JFIF thumbnail PHI must be stripped');

  // 5. Reject host paths in metadata/sourceUri and reject unsupported SVG visual attribute `style`
  await assert.rejects(
    () =>
      pInvoke('plugin:osi-platform|create_handoff', {
        input: {
          fromStudio: 'pstash',
          toStudio: 'figsmith',
          mimeType: 'text/csv',
          label: 'Table',
          fileName: 'data.csv',
          bytesBase64: Buffer.from('a,b\n1,2\n').toString('base64'),
          metadata: { note: 'src=/Users/clinician/Patient_MRN.svs' },
        },
      }),
    /host file paths/i,
  );
  await assert.rejects(
    () =>
      pInvoke('plugin:osi-platform|create_handoff', {
        input: {
          fromStudio: 'pstash',
          toStudio: 'figsmith',
          mimeType: 'image/svg+xml',
          label: 'Styled SVG',
          fileName: 'styled.svg',
          bytesBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:red" width="5" height="5"/></svg>').toString('base64'),
        },
      }),
    /unsupported visual attribute: style/i,
  );

  // 6. sw.js uses network-first for mutable R2 TUF/registry metadata & skips precache fetch when strict_offline=true
  const swSource = fs.readFileSync(path.join(REPO_ROOT, 'apps/hub/public/sw.js'), 'utf8');
  const swCaches = new Map();
  const makeCache = (name) => {
    if (!swCaches.has(name)) swCaches.set(name, new Map());
    const store = swCaches.get(name);
    return {
      match: async (req) => {
        const key = typeof req === 'string' ? req : req.url;
        const found = store.get(key);
        return found ? found.clone() : undefined;
      },
      put: async (req, res) => {
        const key = typeof req === 'string' ? req : req.url;
        store.set(key, res.clone());
      },
    };
  };
  let fetchCalls = [];
  let r2Version = 1;
  const listeners = {};
  const swCtx = {
    location: { origin: 'https://app.openscienceinfra.com' },
    caches: {
      open: async (name) => makeCache(name),
      keys: async () => Array.from(swCaches.keys()),
      delete: async (k) => swCaches.delete(k),
    },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    fetch: async (req) => {
      const url = typeof req === 'string' ? req : req.url;
      fetchCalls.push(url);
      if (url === 'https://bundles.openscienceinfra.com/tuf/timestamp.json') {
        return new Response(JSON.stringify({ version: r2Version }), { status: 200 });
      }
      return new Response('asset-body-v' + r2Version, { status: 200 });
    },
    URL,
    Headers,
    Response,
    Request,
  };
  swCtx.self = swCtx;
  vm.runInNewContext(swSource, swCtx);

  // Enable Strict Offline Mode via authenticated Hub message, then fire install -> ZERO network fetches!
  let waitP = null;
  listeners.message({
    source: { url: 'https://app.openscienceinfra.com/' },
    data: { type: 'OSI_SET_STRICT_OFFLINE', enabled: true },
    waitUntil: (p) => { waitP = p; },
  });
  await waitP;
  fetchCalls = [];
  listeners.install({ waitUntil: (p) => { waitP = p; } });
  await waitP;
  assert.equal(fetchCalls.length, 0, 'sw.js install must not fetch CORE_PRECACHE under Strict Offline Mode');

  // Turn offline OFF -> mutable /tuf/timestamp.json must be network-first (sees v1 then v2, never frozen!)
  listeners.message({
    source: { url: 'https://app.openscienceinfra.com/' },
    data: { type: 'OSI_SET_STRICT_OFFLINE', enabled: false },
    waitUntil: (p) => { waitP = p; },
  });
  await waitP;

  let respP = null;
  listeners.fetch({
    request: new Request('https://bundles.openscienceinfra.com/tuf/timestamp.json'),
    respondWith: (p) => { respP = p; },
  });
  assert.equal((await (await respP).json()).version, 1);

  r2Version = 2;
  listeners.fetch({
    request: new Request('https://bundles.openscienceinfra.com/tuf/timestamp.json'),
    respondWith: (p) => { respP = p; },
  });
  assert.equal((await (await respP).json()).version, 2, 'mutable R2 TUF metadata must not freeze at cached v1');

  // Immutable versioned bundle asset stays cache-first (does not hit network a second time)
  fetchCalls = [];
  listeners.fetch({
    request: new Request('https://bundles.openscienceinfra.com/sigcurve/0.3.2/assets/app.js'),
    respondWith: (p) => { respP = p; },
  });
  await respP;
  assert.equal(fetchCalls.length, 1);
  listeners.fetch({
    request: new Request('https://bundles.openscienceinfra.com/sigcurve/0.3.2/assets/app.js'),
    respondWith: (p) => { respP = p; },
  });
  await respP;
  assert.equal(fetchCalls.length, 1, 'immutable versioned bundle asset should be served cache-first');
});

test('osi-live-v2: PWA shim executes QR pairing, HMAC replay guard, Pencil batching, DLT homography & glare/scale pre-flight', async () => {
  const shimSource = fs.readFileSync(path.join(REPO_ROOT, 'apps/hub/public/osi-pwa-shim.js'), 'utf8');
  const storage = new Map();
  const fakeWindow = {
    location: { pathname: '/', search: '', host: 'localhost', href: 'http://localhost/' },
    addEventListener: () => {},
    dispatchEvent: () => true,
    requestAnimationFrame: (cb) => cb(),
  };
  const sandbox = {
    window: fakeWindow,
    navigator: { userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_2)', platform: 'MacIntel', maxTouchPoints: 5 },
    document: {
      documentElement: { classList: { add: () => {} }, dataset: {}, style: {} },
      readyState: 'complete',
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, v),
    },
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Map,
    Set,
    Array,
    Object,
    JSON,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Error,
    btoa,
    atob,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
    CustomEvent: class CustomEvent {
      constructor(type, detail) {
        this.type = type;
        this.detail = detail;
      }
    },
  };
  vm.runInNewContext(shimSource, sandbox);
  const invoke = fakeWindow.__TAURI__.core.invoke;

  await invoke('plugin:osi-platform|set_strict_offline', { enabled: true });

  await assert.rejects(
    invoke('plugin:osi-platform|create_ios_pairing_challenge', {
      input: { wsUrl: 'wss://cloud.example.com:47881/osi-live-v2' },
    }),
    /OSI_NON_LOCAL_HOST/,
  );

  const created = await invoke('plugin:osi-platform|create_ios_pairing_challenge', {
    input: { wsUrl: 'ws://192.168.1.90:47881/osi-live-v2', ttlMs: 60_000 },
  });
  assert.equal(created.strictOffline, true);
  assert.equal(created.transport, 'local_lan');

  const pairingCodeSha256 = crypto
    .createHash('sha256')
    .update(created.challenge.pairingCode)
    .digest('hex');
  const ack = {
    kind: 'ios.qr_pairing_ack.v2',
    sessionId: created.challenge.sessionId,
    deviceName: 'iPad Pro',
    iosAppVersion: '0.2.0',
    pencilGeneration: 'apple_pencil_pro',
    pairingCodeSha256,
    acceptedAtIso: new Date().toISOString(),
  };
  const session = await invoke('plugin:osi-platform|verify_ios_pairing_ack', {
    challenge: created.challenge,
    ack,
  });
  assert.equal(session.sessionId, created.challenge.sessionId);

  const batch = await invoke('plugin:osi-platform|validate_pencil_stroke_batch', {
    input: {
      expectedSessionId: session.sessionId,
      lastAcceptedSeq: 0,
      hmacSecret: session.hmacSecret,
      strokes: [
        {
          kind: 'ios.pencil_stroke.v2',
          sessionId: session.sessionId,
          imageId: 'petri-1',
          imageSha256: 'a'.repeat(64),
          strokeId: 'st-1',
          seq: 1,
          phase: 'began',
          tool: 'roi_polygon',
          points: [
            { xNorm: 0.2, yNorm: 0.2, pressure: 0.8, altitudeRad: 1.1, azimuthRad: 0.4, timestampMs: 5 },
          ],
        },
        {
          kind: 'ios.pencil_stroke.v2',
          sessionId: session.sessionId,
          imageId: 'petri-1',
          imageSha256: 'a'.repeat(64),
          strokeId: 'st-stale',
          seq: 1,
          phase: 'moved',
          tool: 'roi_polygon',
          points: [
            { xNorm: 0.3, yNorm: 0.3, pressure: 0.8, altitudeRad: 1.1, azimuthRad: 0.4, timestampMs: 9 },
          ],
        },
      ],
    },
  });
  assert.equal(batch.acceptedStrokes.length, 1);
  assert.deepEqual(Array.from(batch.droppedStaleSeqs), [1]);

  const verified = await invoke('plugin:osi-platform|live_v2_verify_envelope', {
    envelope: batch.signedEnvelopes[0],
    secret: session.hmacSecret,
    options: { expectedSourceApp: 'openscienceinfra-ios', expectedTargetApp: 'pixelogy' },
  });
  assert.equal(verified.valid, true);
  assert.equal(verified.strictOffline, true);

  await assert.rejects(
    invoke('plugin:osi-platform|live_v2_verify_envelope', {
      envelope: batch.signedEnvelopes[0],
      secret: session.hmacSecret,
    }),
    /OSI_REPLAY_DETECTED/,
  );

  const hom = await invoke('plugin:osi-platform|rectify_quad_homography_params', {
    input: {
      sourceCorners: [
        [120, 80],
        [880, 110],
        [960, 740],
        [60, 700],
      ],
      outputWidthPx: 1200,
      outputHeightPx: 800,
      physicalWidthMm: 120,
    },
  });
  assert.ok(hom.reprojectionRmsePx < 1e-8);
  assert.equal(hom.conditionOk, true);
  assert.equal(hom.rectifiedUmPerPx, 100);

  const glare = await invoke('plugin:osi-platform|evaluate_capture_glare_and_scale', {
    input: {
      lumaSamples: [...Array(95).fill(110), ...Array(5).fill(255)],
      bitDepth: 8,
      calibrationReference: {
        kind: 'plate_96_well',
        measuredSpanPx: 1277.6,
        spanAxis: 'outer_length',
      },
    },
  });
  assert.equal(glare.clippedPct, 5);
  assert.equal(glare.severity, 'block');
  assert.equal(glare.umPerPx, 100);
  assert.equal(glare.calibrationSource, 'plate_96_well');
});
