import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeDirectorySha256 } from './sync-studios.mjs';
import {
  DEFAULT_R2_BUNDLES_BUCKET,
  OSI_DETACHED_SIG_SCHEMA,
  OSI_R2_BUNDLES_PLAN_SCHEMA,
  OSI_TUF_SPEC_VERSION,
  R2_BUNDLES_ORIGIN,
  assertContainedPath,
  assertProductionUploadKeyset,
  buildR2BundlesPackage,
  canonicalJson,
  generateBundleKeyset,
  publishR2Bundles,
  sha256Hex,
  validateStudioSlugStrict,
  validateStudioVersion,
  verifyEd25519Hex,
  verifyR2Parity,
} from './publish-r2-bundles.mjs';

const SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'publish-r2-bundles.mjs');

const SYNTHETIC_STUDIOS = [
  { slug: 'sigcurve', name: 'SigCurve', version: '0.3.2', discipline: 'analysis', repoName: 'SigCurve', staticWeb: false },
  { slug: 'pstash', name: 'pStash', version: '0.2.1', discipline: 'biology', repoName: 'pStash', staticWeb: false },
  { slug: 'flowcyto', name: 'FlowCyto', version: '0.1.13', discipline: 'biology', repoName: 'FlowCyto', staticWeb: false },
  { slug: 'pixelogy', name: 'Pixelogy', version: '0.2.0', discipline: 'biology', repoName: 'Pixelogy', staticWeb: false },
  { slug: 'bondsmith', name: 'BondSmith', version: '0.4.0', discipline: 'chemistry', repoName: 'BondSmith', staticWeb: false },
  { slug: 'figsmith', name: 'FigSmith', version: '0.2.1', discipline: 'analysis', repoName: 'FigSmith', staticWeb: false },
  { slug: 'cytocount', name: 'CytoCount', version: '2.6.0', discipline: 'biology', repoName: 'CytoCount', staticWeb: true },
];

/**
 * Create a completely isolated temporary repository fixture (studios.lock.json,
 * apps/hub/public/registry.json, and synthetic studio dist directories).
 * NEVER reads `../smart-cell-counter` or any sibling repo outside `os.tmpdir()`.
 */
function createIsolatedRepoFixture({
  studios = SYNTHETIC_STUDIOS,
  mismatchSlug = null,
  injectFile = null,
} = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'osi-r2-isolated-'));
  const repoRoot = path.join(tmpRoot, 'repo');
  const fixturesRoot = path.join(tmpRoot, 'studio-dists');
  fs.mkdirSync(path.join(repoRoot, 'apps', 'hub', 'public'), { recursive: true });
  fs.mkdirSync(fixturesRoot, { recursive: true });

  const lockStudios = [];
  const registryApps = [];

  for (const s of studios) {
    const distDir = path.join(fixturesRoot, s.slug);
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(distDir, 'index.html'),
      `<!doctype html><title>${s.slug}</title><link rel="stylesheet" href="./assets/app.css"><script src="./assets/app.js"></script>`,
    );
    fs.writeFileSync(path.join(distDir, 'assets', 'app.js'), `console.log(${JSON.stringify(s.slug)});`);
    fs.writeFileSync(path.join(distDir, 'assets', 'app.css'), `body { color: #111; }`);
    fs.writeFileSync(path.join(distDir, 'assets', 'engine.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    fs.writeFileSync(
      path.join(distDir, 'studio.manifest.json'),
      JSON.stringify({ schemaVersion: 1, slug: s.slug, name: s.name, version: s.version, discipline: s.discipline }),
    );

    // Compute exact expected staged directory SHA-256 BEFORE adding skipped staticWeb files (sw.js)
    // or any injected secret/bad files.
    const expectedDirSha = computeDirectorySha256(distDir);
    const lockSha = mismatchSlug === s.slug ? 'f'.repeat(64) : expectedDirSha;

    if (s.staticWeb) {
      // Must be skipped during staging for staticWeb studios
      fs.writeFileSync(path.join(distDir, 'sw.js'), 'self.skipWaiting();');
    }
    if (injectFile && injectFile.slug === s.slug) {
      injectFile.apply(distDir);
    }

    const commit = `${s.slug.padEnd(7, '0')}1234567890abcdef`.slice(0, 40);
    const r2Url = `${R2_BUNDLES_ORIGIN}/${s.slug}/${encodeURIComponent(s.version)}/index.html`;
    const ghUrl = `https://jameshyojaelee.github.io/${s.repoName}/`;

    lockStudios.push({
      slug: s.slug,
      name: s.name,
      discipline: s.discipline,
      repoUrl: `https://github.com/jameshyojaelee/${s.repoName}.git`,
      gitCommit: commit,
      version: s.version,
      distIosPath: path.relative(repoRoot, distDir),
      staticWeb: Boolean(s.staticWeb),
      urlScheme: s.slug,
      bundleSha256: lockSha,
    });

    registryApps.push({
      id: s.slug,
      version: s.version,
      tier: 'A',
      discipline: s.discipline,
      engineOwner: s.name,
      runtime: 'web-wasm',
      description: `${s.name} synthetic studio`,
      tags: ['tier-0'],
      minHostVersion: '0.1.0',
      platforms: {
        'web-r2': {
          url: r2Url,
          sizeBytes: 1024,
          sha256: lockSha,
        },
        'web-github-pages': {
          url: ghUrl,
          sizeBytes: 1024,
          sha256: lockSha,
        },
      },
      manifestSha256: lockSha,
      toolManifestSha256: '1'.repeat(64),
      provenance: {
        repo: `https://github.com/jameshyojaelee/${s.repoName}`,
        commit,
      },
      revoked: false,
    });
  }

  fs.writeFileSync(
    path.join(repoRoot, 'studios.lock.json'),
    JSON.stringify({ schemaVersion: 1, host: { name: 'OSI', bundleId: 'com.osi.test', version: '0.1.0' }, studios: lockStudios }, null, 2),
  );
  fs.writeFileSync(
    path.join(repoRoot, 'apps', 'hub', 'public', 'registry.json'),
    JSON.stringify(
      {
        schemaVersion: 'registry.v2',
        generatedAtIso: '2026-12-23T00:00:00Z',
        signing: { targetsVersion: 2, expiresIso: '2027-12-31T23:59:59Z', signatures: [] },
        apps: registryApps,
      },
      null,
      2,
    ),
  );

  return { tmpRoot, repoRoot, fixturesRoot };
}

test('verifyR2Parity confirms 1:1 parity on isolated temp fixtures without reading sibling repos', () => {
  const { tmpRoot, repoRoot } = createIsolatedRepoFixture();
  try {
    const parity = verifyR2Parity({ repoRoot });
    assert.equal(parity.ok, true);
    assert.equal(parity.studioCount, 7);
    for (const s of parity.studios) {
      assert.equal(s.r2EntryUrl, `${R2_BUNDLES_ORIGIN}/${s.slug}/${s.version}/index.html`);
      assert.match(s.bundleSha256, /^[0-9a-f]{64}$/);
      assert.ok(s.distIosPath.startsWith(tmpRoot));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('buildR2BundlesPackage signs EVERY staged file in TUF targets, verifies real digest parity, and executes --upload with real keys', () => {
  const { tmpRoot, repoRoot } = createIsolatedRepoFixture();
  try {
    const outDir = path.join(tmpRoot, 'out');
    const keyset = generateBundleKeyset(); // real non-deterministic keyset
    const nowIso = '2026-12-23T15:00:00Z';

    const res = buildR2BundlesPackage({
      repoRoot,
      outDir,
      keyset,
      nowIso,
      strictParity: true,
    });

    assert.equal(res.uploadPlan.schemaVersion, OSI_R2_BUNDLES_PLAN_SCHEMA);
    assert.equal(res.uploadPlan.parityVerified, true);
    assert.deepEqual(res.uploadPlan.parityMismatches, []);
    assert.equal(res.uploadPlan.dryRun, true);
    assert.equal(res.uploadPlan.studioCount, 7);
    assert.equal(res.uploadPlan.bucket, DEFAULT_R2_BUNDLES_BUCKET);

    // 7 studios * 5 files (index.html, studio.manifest.json, assets/app.js, assets/app.css, assets/engine.wasm) = 35 + 9 metadata = 44
    assert.equal(res.uploadPlan.objects.length, 44);
    assert.equal(
      res.uploadPlan.objects.some((o) => o.key.endsWith('/sw.js')),
      false,
    );

    // Verify EVERY staged file (including assets/*.js, CSS, WASM) is signed in TUF targets.json with exact SHA-256 & byte length!
    const targets = JSON.parse(fs.readFileSync(path.join(outDir, 'tuf/targets.json'), 'utf8'));
    for (const s of SYNTHETIC_STUDIOS) {
      for (const rel of ['index.html', 'studio.manifest.json', 'assets/app.js', 'assets/app.css', 'assets/engine.wasm']) {
        const key = `${s.slug}/${s.version}/${rel}`;
        const obj = res.uploadPlan.objects.find((o) => o.key === key);
        assert.ok(obj, `missing upload object ${key}`);
        const target = targets.signed.targets[key];
        assert.ok(target, `missing TUF target entry for ${key}`);
        assert.equal(target.sha256, obj.sha256);
        assert.equal(target.length, obj.sizeBytes);
        assert.equal(target.appId, s.slug);
        assert.equal(target.appVersion, s.version);
      }
    }

    // Verify signed registry.json + detached registry.json.sig + TUF metadata chain
    const regBytes = fs.readFileSync(path.join(outDir, 'registry.json'));
    const reg = JSON.parse(regBytes.toString('utf8'));
    assert.equal(reg.schemaVersion, 'registry.v2');
    assert.equal(reg.signing.signatures.length, 2);
    const targetsPayload = Buffer.from(
      canonicalJson({
        targetsVersion: reg.signing.targetsVersion,
        expiresIso: reg.signing.expiresIso,
        apps: reg.apps,
      }),
      'utf8',
    );
    for (const sig of reg.signing.signatures) {
      assert.equal(verifyEd25519Hex(keyset.keys[sig.keyId].publicKeyHex, targetsPayload, sig.sigHex), true);
    }

    const detached = JSON.parse(fs.readFileSync(path.join(outDir, 'registry.json.sig'), 'utf8'));
    assert.equal(detached.schemaVersion, OSI_DETACHED_SIG_SCHEMA);
    assert.equal(detached.sha256, sha256Hex(regBytes));
    assert.equal(detached.length, regBytes.length);

    const root = JSON.parse(fs.readFileSync(path.join(outDir, 'tuf/root.json'), 'utf8'));
    const snapshot = JSON.parse(fs.readFileSync(path.join(outDir, 'tuf/snapshot.json'), 'utf8'));
    const timestamp = JSON.parse(fs.readFileSync(path.join(outDir, 'tuf/timestamp.json'), 'utf8'));
    assert.equal(root.signed.specVersion, OSI_TUF_SPEC_VERSION);
    assert.equal(timestamp.signed.expires, '2026-12-24T15:00:00Z');
    assert.equal(timestamp.signed.snapshot.sha256, sha256Hex(fs.readFileSync(path.join(outDir, 'tuf/snapshot.json'))));
    assert.equal(snapshot.signed.meta['targets.json'].sha256, sha256Hex(fs.readFileSync(path.join(outDir, 'tuf/targets.json'))));

    // Dry-run execution requires no credentials
    const dryRun = publishR2Bundles(res.uploadPlan, { upload: false, env: {} });
    assert.equal(dryRun.dryRun, true);
    assert.equal(dryRun.uploadedCount, 0);
    assert.equal(dryRun.plannedCount, 44);

    // --upload without credentials refuses cleanly
    assert.throws(() => publishR2Bundles(res.uploadPlan, { upload: true, env: {} }), /CLOUDFLARE_API_TOKEN/);

    // --upload with real non-deterministic keyset + credentials invokes wrangler for every object
    const calls = [];
    const uploaded = publishR2Bundles(res.uploadPlan, {
      upload: true,
      env: { CLOUDFLARE_API_TOKEN: 'tok', CLOUDFLARE_ACCOUNT_ID: 'acc' },
      execFileFn: (bin, args) => calls.push([bin, ...args]),
    });
    assert.equal(uploaded.dryRun, false);
    assert.equal(uploaded.uploadedCount, 44);
    assert.equal(calls.length, 44);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('parityVerified reports false on digest mismatch and metadata-only mode NEVER signs directory hash as index.html', () => {
  const { tmpRoot, repoRoot } = createIsolatedRepoFixture({ mismatchSlug: 'sigcurve' });
  try {
    // 1. Staged mismatch reports parityVerified: false (and throws under strictParity: true)
    const outMismatch = path.join(tmpRoot, 'out-mismatch');
    const resMismatch = buildR2BundlesPackage({
      repoRoot,
      outDir: outMismatch,
      seed: 'mismatch-test-seed',
    });
    assert.equal(resMismatch.uploadPlan.parityVerified, false);
    assert.equal(resMismatch.uploadPlan.parityMismatches.length, 1);
    assert.match(resMismatch.uploadPlan.parityMismatches[0], /sigcurve/);

    assert.throws(
      () =>
        buildR2BundlesPackage({
          repoRoot,
          outDir: path.join(tmpRoot, 'out-strict'),
          seed: 'mismatch-test-seed',
          strictParity: true,
        }),
      /parity check failed/i,
    );

    // 2. Metadata-only mode reports parityVerified: false and NEVER signs a directory hash as index.html!
    const outMeta = path.join(tmpRoot, 'out-meta');
    const resMeta = buildR2BundlesPackage({
      repoRoot,
      outDir: outMeta,
      seed: 'meta-only-seed',
      stageBundles: false,
    });
    assert.equal(resMeta.uploadPlan.parityVerified, false);
    assert.equal(resMeta.uploadPlan.objects.length, 9);

    const targets = JSON.parse(fs.readFileSync(path.join(outMeta, 'tuf/targets.json'), 'utf8'));
    assert.ok(targets.signed.targets['registry.json']);
    for (const s of SYNTHETIC_STUDIOS) {
      assert.equal(
        targets.signed.targets[`${s.slug}/${s.version}/index.html`],
        undefined,
        `metadata-only mode must NEVER sign directory hash as ${s.slug}/${s.version}/index.html`,
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('staging rejects dotfiles, private key files, and symlinks (fail-closed secret guard)', () => {
  const secretCases = [
    { label: '.env dotfile', apply: (dir) => fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1') },
    { label: '.DS_Store dotfile', apply: (dir) => fs.writeFileSync(path.join(dir, '.DS_Store'), 'junk') },
    {
      label: '.git directory',
      apply: (dir) => {
        fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.git', 'config'), '[core]');
      },
    },
    { label: 'private key json', apply: (dir) => fs.writeFileSync(path.join(dir, 'keyset.private.json'), '{}') },
    { label: 'pem file', apply: (dir) => fs.writeFileSync(path.join(dir, 'assets', 'cert.pem'), '---BEGIN---') },
    { label: 'key file', apply: (dir) => fs.writeFileSync(path.join(dir, 'assets', 'signing.key'), 'secret') },
    { label: 'keyset file', apply: (dir) => fs.writeFileSync(path.join(dir, 'my-keyset.json'), '{}') },
    {
      label: 'symlink inside bundle',
      apply: (dir) => {
        const outside = path.join(path.dirname(dir), 'outside-secret.txt');
        fs.writeFileSync(outside, 'top-secret');
        fs.symlinkSync(outside, path.join(dir, 'assets', 'leak.txt'));
      },
    },
  ];

  for (const sc of secretCases) {
    const { tmpRoot, repoRoot } = createIsolatedRepoFixture({
      studios: [SYNTHETIC_STUDIOS[0]],
      injectFile: { slug: 'sigcurve', apply: sc.apply },
    });
    try {
      const outDir = path.join(tmpRoot, 'out');
      assert.throws(
        () => buildR2BundlesPackage({ repoRoot, outDir, seed: 'secret-guard-seed' }),
        /Refusing to stage/i,
        `expected staging rejection for ${sc.label}`,
      );
      // Ensure failed studio staging directory was cleaned up (no leaked files)
      assert.equal(fs.existsSync(path.join(outDir, 'bundles', 'sigcurve', '0.3.2')), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
});

test('path traversal protection rejects version "../../../victim" without touching sibling directory', () => {
  // Direct unit checks on validators & containment
  for (const badSlug of ['', '../evil', 'a/b', 'UPPER', '.hidden', 'a'.repeat(33)]) {
    assert.throws(() => validateStudioSlugStrict(badSlug));
  }
  for (const badVersion of ['', '../../../victim', '1.0..0', '1.0/2', '1.0\\2', '.1.0', '-1.0', 'a'.repeat(65)]) {
    assert.throws(() => validateStudioVersion(badVersion));
  }
  assert.equal(validateStudioVersion('0.3.2-rc.1+build_42'), '0.3.2-rc.1+build_42');
  assert.throws(() => assertContainedPath('/tmp/osi-out', 'bundles', 'sigcurve', '../../../victim'));

  // Full end-to-end regression test with a real sibling victim directory
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'osi-r2-traversal-'));
  try {
    const victimDir = path.join(tmpRoot, 'victim');
    fs.mkdirSync(victimDir, { recursive: true });
    const sentinel = path.join(victimDir, 'keep.txt');
    fs.writeFileSync(sentinel, 'DO-NOT-DELETE');

    const repoRoot = path.join(tmpRoot, 'repo');
    const outDir = path.join(tmpRoot, 'out');
    const studioSrc = path.join(tmpRoot, 'src-sigcurve');
    fs.mkdirSync(path.join(repoRoot, 'apps', 'hub', 'public'), { recursive: true });
    fs.mkdirSync(studioSrc, { recursive: true });
    fs.writeFileSync(path.join(studioSrc, 'index.html'), '<h1>hi</h1>');

    const maliciousVersion = '../../../victim';
    const sha = computeDirectorySha256(studioSrc);
    fs.writeFileSync(
      path.join(repoRoot, 'studios.lock.json'),
      JSON.stringify({
        schemaVersion: 1,
        host: { name: 'OSI', bundleId: 'com.osi.test', version: '0.1.0' },
        studios: [
          {
            slug: 'sigcurve',
            name: 'SigCurve',
            discipline: 'analysis',
            repoUrl: 'https://github.com/jameshyojaelee/SigCurve.git',
            gitCommit: '0123456789abcdef',
            version: maliciousVersion,
            distIosPath: path.relative(repoRoot, studioSrc),
            urlScheme: 'sigcurve',
            bundleSha256: sha,
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(repoRoot, 'apps', 'hub', 'public', 'registry.json'),
      JSON.stringify({
        schemaVersion: 'registry.v2',
        generatedAtIso: '2026-12-23T00:00:00Z',
        signing: { targetsVersion: 1, expiresIso: '2027-12-31T23:59:59Z', signatures: [] },
        apps: [
          {
            id: 'sigcurve',
            version: maliciousVersion,
            tier: 'A',
            discipline: 'analysis',
            engineOwner: 'SigCurve',
            runtime: 'web-wasm',
            description: 'evil',
            tags: ['tier-0'],
            minHostVersion: '0.1.0',
            platforms: {
              'web-r2': {
                url: `${R2_BUNDLES_ORIGIN}/sigcurve/${encodeURIComponent(maliciousVersion)}/index.html`,
                sizeBytes: 11,
                sha256: sha,
              },
              'web-github-pages': {
                url: 'https://jameshyojaelee.github.io/SigCurve/',
                sizeBytes: 11,
                sha256: sha,
              },
            },
            manifestSha256: sha,
            toolManifestSha256: '1'.repeat(64),
            provenance: { repo: 'https://github.com/jameshyojaelee/SigCurve', commit: '0123456789abcdef' },
            revoked: false,
          },
        ],
      }),
    );

    assert.throws(
      () => buildR2BundlesPackage({ repoRoot, outDir, seed: 'traversal-test' }),
      /Invalid studio version/,
    );
    // Sibling victim directory and sentinel file MUST remain completely untouched!
    assert.equal(fs.existsSync(sentinel), true);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'DO-NOT-DELETE');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('safe --keygen and CLI --upload keyset guards refuse missing/deterministic/dev-seed keys', () => {
  const { tmpRoot, repoRoot } = createIsolatedRepoFixture({ studios: [SYNTHETIC_STUDIOS[0]] });
  try {
    const keysDir = path.join(tmpRoot, 'keys');
    const privPath = path.join(keysDir, 'keyset.private.json');
    const outDir = path.join(tmpRoot, 'out');

    // 1. Safe --keygen writes strictly 0600 atomically and refuses overwrite without --force
    const gen1 = spawnSync('node', [SCRIPT_PATH, '--keygen', '--keys-dir', keysDir], { encoding: 'utf8' });
    assert.equal(gen1.status, 0, gen1.stderr);
    assert.equal(fs.statSync(privPath).mode & 0o777, 0o600);

    const genNoForce = spawnSync('node', [SCRIPT_PATH, '--keygen', '--keys-dir', keysDir], { encoding: 'utf8' });
    assert.notEqual(genNoForce.status, 0);
    assert.match(genNoForce.stderr, /Refusing to overwrite/);

    fs.chmodSync(privPath, 0o644);
    const genForce = spawnSync('node', [SCRIPT_PATH, '--keygen', '--keys-dir', keysDir, '--force'], { encoding: 'utf8' });
    assert.equal(genForce.status, 0, genForce.stderr);
    assert.equal(fs.statSync(privPath).mode & 0o777, 0o600);

    // 2. CLI --upload refuses missing --keys-dir, nonexistent dir, deterministic keyset, or hardcoded dev-seed keyset
    const env = { ...process.env, CLOUDFLARE_API_TOKEN: 'tok', CLOUDFLARE_ACCOUNT_ID: 'acc' };

    const noKeys = spawnSync('node', [SCRIPT_PATH, '--repo-root', repoRoot, '--out-dir', outDir, '--upload'], {
      encoding: 'utf8',
      env,
    });
    assert.notEqual(noKeys.status, 0);
    assert.match(noKeys.stderr, /--keys-dir/);

    const missingKeys = spawnSync(
      'node',
      [SCRIPT_PATH, '--repo-root', repoRoot, '--out-dir', outDir, '--keys-dir', path.join(tmpRoot, 'nope'), '--upload'],
      { encoding: 'utf8', env },
    );
    assert.notEqual(missingKeys.status, 0);
    assert.match(missingKeys.stderr, /not found/);

    const detKeysDir = path.join(tmpRoot, 'det-keys');
    generateBundleKeyset({ seed: 'test-seed', outDir: detKeysDir });
    const detRun = spawnSync(
      'node',
      [SCRIPT_PATH, '--repo-root', repoRoot, '--out-dir', outDir, '--keys-dir', detKeysDir, '--upload'],
      { encoding: 'utf8', env },
    );
    assert.notEqual(detRun.status, 0);
    assert.match(detRun.stderr, /deterministic/i);

    const devKeysDir = path.join(tmpRoot, 'dev-keys');
    const devKs = generateBundleKeyset({ seed: 'osi-r2-bundles-dev', outDir: devKeysDir });
    devKs.deterministic = false;
    fs.writeFileSync(path.join(devKeysDir, 'keyset.private.json'), JSON.stringify(devKs, null, 2));
    assert.throws(() => assertProductionUploadKeyset(devKs), /hardcoded dev seed/i);
    const devRun = spawnSync(
      'node',
      [SCRIPT_PATH, '--repo-root', repoRoot, '--out-dir', outDir, '--keys-dir', devKeysDir, '--upload'],
      { encoding: 'utf8', env },
    );
    assert.notEqual(devRun.status, 0);
    assert.match(devRun.stderr, /hardcoded dev seed/i);

    // Programmatic publishR2Bundles also refuses deterministic upload plan
    const detPlan = buildR2BundlesPackage({ repoRoot, outDir: path.join(tmpRoot, 'out-det'), seed: 'test-seed' }).uploadPlan;
    assert.throws(() => publishR2Bundles(detPlan, { upload: true, env }), /deterministic/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('P0-6: rejects symlink escape in outDir/bundles, 0644/symlinked private keys, unverified parity --upload, and tampered github-pages/manifest sha256', () => {
  const { tmpRoot, repoRoot } = createIsolatedRepoFixture({ studios: [SYNTHETIC_STUDIOS[0]] });
  try {
    // 1. Symlinked `<outDir>/bundles` pointing at a sibling victim directory MUST be refused before rmSync!
    const victimDir = path.join(tmpRoot, 'victim-outside');
    fs.mkdirSync(victimDir, { recursive: true });
    const precious = path.join(victimDir, 'precious.txt');
    fs.writeFileSync(precious, 'KEEP-SAFE');

    const outSym = path.join(tmpRoot, 'out-symlink');
    fs.mkdirSync(outSym, { recursive: true });
    fs.symlinkSync(victimDir, path.join(outSym, 'bundles'));

    assert.throws(
      () => buildR2BundlesPackage({ repoRoot, outDir: outSym, seed: 'sym-test' }),
      /symbolic link/i,
    );
    assert.equal(fs.existsSync(precious), true, 'victim file outside outDir must survive');
    assert.equal(fs.readFileSync(precious, 'utf8'), 'KEEP-SAFE');

    // 2. verifyR2Parity rejects tampered `web-github-pages.sha256` and tampered `manifestSha256`
    const regPath = path.join(repoRoot, 'apps', 'hub', 'public', 'registry.json');
    const origReg = fs.readFileSync(regPath, 'utf8');
    const tamperedGh = JSON.parse(origReg);
    tamperedGh.apps[0].platforms['web-github-pages'].sha256 = '0'.repeat(64);
    fs.writeFileSync(regPath, JSON.stringify(tamperedGh));
    assert.throws(() => verifyR2Parity({ repoRoot }), /web-github-pages sha256/);

    const tamperedManifest = JSON.parse(origReg);
    tamperedManifest.apps[0].manifestSha256 = '0'.repeat(64);
    fs.writeFileSync(regPath, JSON.stringify(tamperedManifest));
    assert.throws(() => verifyR2Parity({ repoRoot }), /manifestSha256/);
    fs.writeFileSync(regPath, origReg);

    // 3. assertProductionUploadKeyset rejects 0644 private key and symlinked keysDir / keyset.private.json
    const prodKeysDir = path.join(tmpRoot, 'prod-keys');
    const prodKs = generateBundleKeyset({ outDir: prodKeysDir });
    const privPath = path.join(prodKeysDir, 'keyset.private.json');
    if (process.platform !== 'win32') {
      fs.chmodSync(privPath, 0o644);
      assert.throws(
        () => assertProductionUploadKeyset(prodKs, { keysDir: prodKeysDir }),
        /insecure permissions/i,
      );
      fs.chmodSync(privPath, 0o600);
    }
    const symKeysDir = path.join(tmpRoot, 'sym-keys');
    fs.symlinkSync(prodKeysDir, symKeysDir);
    assert.throws(
      () => assertProductionUploadKeyset(prodKs, { keysDir: symKeysDir }),
      /not a symlink/i,
    );

    // 4. publishR2Bundles(--upload) refuses `parityVerified: false` even with a real production keyset
    const unverifiedPlan = buildR2BundlesPackage({
      repoRoot,
      outDir: path.join(tmpRoot, 'out-meta-prod'),
      keyset: prodKs,
      stageBundles: false,
    }).uploadPlan;
    assert.equal(unverifiedPlan.parityVerified, false);
    assert.throws(
      () =>
        publishR2Bundles(unverifiedPlan, {
          upload: true,
          env: { CLOUDFLARE_API_TOKEN: 'tok', CLOUDFLARE_ACCOUNT_ID: 'acc' },
          execFileFn: () => {
            throw new Error('wrangler must never run when parityVerified is false');
          },
        }),
      /parity is not verified/i,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Loop 11 P0-5 & P0-6: verifyR2Parity catches generated/disk bundle drift, and buildR2BundlesPackage matches sourceBundleSha256 + emits entrySha256', () => {
  const { tmpRoot, repoRoot } = createIsolatedRepoFixture({ studios: [SYNTHETIC_STUDIOS[0]] });
  try {
    // 1. Drift in apps/hub/src/generated/studios.json MUST fail verifyR2Parity!
    const genDir = path.join(repoRoot, 'apps', 'hub', 'src', 'generated');
    const pubStudioDir = path.join(repoRoot, 'apps', 'hub', 'public', 'studios', 'sigcurve');
    fs.mkdirSync(genDir, { recursive: true });
    fs.mkdirSync(pubStudioDir, { recursive: true });
    fs.writeFileSync(path.join(pubStudioDir, 'index.html'), '<h1>drifted</h1>');

    const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'studios.lock.json'), 'utf8'));
    fs.writeFileSync(
      path.join(genDir, 'studios.json'),
      JSON.stringify({
        studios: [{ slug: 'sigcurve', version: '0.9.9', bundleSha256: 'e'.repeat(64) }],
      }),
    );
    assert.throws(() => verifyR2Parity({ repoRoot }), /generated\/studios\.json version/);

    // Fix generated/studios.json version + hash to match lock, leaving public/studios/sigcurve drifted on disk -> MUST fail!
    fs.writeFileSync(
      path.join(genDir, 'studios.json'),
      JSON.stringify({
        studios: [{ slug: 'sigcurve', version: lock.studios[0].version, bundleSha256: lock.studios[0].bundleSha256 }],
      }),
    );
    assert.throws(() => verifyR2Parity({ repoRoot }), /public\/studios\/sigcurve disk sha256/);

    // Remove local generated dir so we test sourceBundleSha256 strict-parity resolution cleanly
    fs.rmSync(genDir, { recursive: true, force: true });
    fs.rmSync(path.join(repoRoot, 'apps', 'hub', 'public', 'studios'), { recursive: true, force: true });

    // 2. P0-6: Simulate a lockfile produced by `sync-studios.mjs --update-lock` where `bundleSha256`
    // is post-PWA-shim-injection while `sourceBundleSha256` is the pre-shim raw dist-ios digest!
    const rawDistSha = lock.studios[0].bundleSha256;
    const postShimSha = 'd'.repeat(64);
    lock.studios[0].sourceBundleSha256 = rawDistSha;
    lock.studios[0].bundleSha256 = postShimSha;
    fs.writeFileSync(path.join(repoRoot, 'studios.lock.json'), JSON.stringify(lock, null, 2));

    const regPath = path.join(repoRoot, 'apps', 'hub', 'public', 'registry.json');
    const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    reg.apps[0].manifestSha256 = postShimSha;
    reg.apps[0].platforms['web-r2'].sha256 = postShimSha;
    reg.apps[0].platforms['web-github-pages'].sha256 = postShimSha;
    fs.writeFileSync(regPath, JSON.stringify(reg, null, 2));

    const outDir = path.join(tmpRoot, 'out-source-parity');
    const built = buildR2BundlesPackage({
      repoRoot,
      outDir,
      seed: 'source-parity-seed',
      strictParity: true,
    });
    assert.equal(built.uploadPlan.parityVerified, true);

    // Emitted signed registry.json MUST include exact index.html `entrySha256` separate from directory `sha256`
    const signedReg = JSON.parse(fs.readFileSync(path.join(outDir, 'registry.json'), 'utf8'));
    const stagedIndexBytes = fs.readFileSync(path.join(outDir, 'bundles', 'sigcurve', '0.3.2', 'index.html'));
    const expectedEntrySha = sha256Hex(stagedIndexBytes);
    assert.equal(signedReg.apps[0].platforms['web-r2'].entrySha256, expectedEntrySha);
    assert.equal(signedReg.apps[0].platforms['web-github-pages'].entrySha256, expectedEntrySha);
    assert.notEqual(expectedEntrySha, signedReg.apps[0].platforms['web-r2'].sha256);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Loop 12/13 P1-6 & P1-10: validates non-web-wasm apps before signing, enforces TUF consistent-snapshot upload ordering, rejects .p8/id_ed25519 secrets, and hardens canonicalJson', () => {
  // 1. P1-10: canonicalJson rejects lone UTF-16 surrogates and unwraps Date.prototype.toJSON
  assert.throws(() => canonicalJson('\uD800'), /surrogate/i);
  assert.throws(() => canonicalJson({ ['\uDC00']: 1 }), /surrogate/i);
  assert.equal(canonicalJson(new Date(0)), '"1970-01-01T00:00:00.000Z"');

  // 2. P1-6: poisoned non-web-wasm app (uv-python) in public/registry.json MUST be refused before signing!
  const { tmpRoot, repoRoot } = createIsolatedRepoFixture({ studios: [SYNTHETIC_STUDIOS[0]] });
  try {
    const regPath = path.join(repoRoot, 'apps', 'hub', 'public', 'registry.json');
    const origReg = fs.readFileSync(regPath, 'utf8');
    const poisoned = JSON.parse(origReg);
    poisoned.apps.push({
      id: '../evil-injected-app',
      version: '../../9.9.9',
      runtime: 'uv-python',
      manifestSha256: 'not-even-a-sha',
      platforms: {
        'macos-arm64': {
          url: 'http://evil.example/payload.tar.gz',
          sha256: 'not-even-a-sha',
        },
      },
    });
    fs.writeFileSync(regPath, JSON.stringify(poisoned, null, 2));
    assert.throws(
      () => buildR2BundlesPackage({ repoRoot, outDir: path.join(tmpRoot, 'out-poison'), seed: 'poison-seed' }),
      /Invalid studio slug|Invalid studio version|parity verification failed/i,
    );

    // Valid slug/version but untrusted http:// URL on uv-python MUST also fail!
    const poisonedUrl = JSON.parse(origReg);
    poisonedUrl.apps.push({
      id: 'lab-skills',
      version: '0.1.0',
      runtime: 'uv-python',
      manifestSha256: 'a'.repeat(64),
      platforms: {
        'any-python': {
          url: 'http://evil.example/lab-skills.tar.gz',
          sha256: 'a'.repeat(64),
        },
      },
    });
    fs.writeFileSync(regPath, JSON.stringify(poisonedUrl, null, 2));
    assert.throws(
      () => buildR2BundlesPackage({ repoRoot, outDir: path.join(tmpRoot, 'out-poison2'), seed: 'poison-seed' }),
      /untrusted or non-HTTPS url/i,
    );

    // Restore clean registry and verify TUF consistent-snapshot upload ordering
    fs.writeFileSync(regPath, origReg);
    const outOrder = path.join(tmpRoot, 'out-order');
    const built = buildR2BundlesPackage({
      repoRoot,
      outDir: outOrder,
      seed: 'order-seed',
      strictParity: true,
    });
    const keys = built.uploadPlan.objects.map((o) => o.key);
    const idx = (k) => keys.indexOf(k);
    assert.ok(idx('tuf/1.root.json') < idx('registry.json.sig'));
    assert.ok(idx('tuf/2.targets.json') < idx('registry.json.sig'));
    assert.ok(idx('tuf/2.snapshot.json') < idx('registry.json.sig'));
    assert.ok(idx('registry.json.sig') < idx('registry.json'));
    assert.ok(idx('registry.json') < idx('tuf/targets.json'));
    assert.ok(idx('tuf/targets.json') < idx('tuf/snapshot.json'));
    assert.equal(idx('tuf/timestamp.json'), keys.length - 1, 'tuf/timestamp.json must be uploaded strictly last');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 3. P1-6: expanded secret file denylist rejects .p8, id_ed25519, id_rsa, .jks, credentials.json
  for (const secretName of ['AuthKey_1234.p8', 'id_ed25519', 'id_rsa', 'keystore.jks', 'credentials.json']) {
    const fix = createIsolatedRepoFixture({
      studios: [SYNTHETIC_STUDIOS[0]],
      injectFile: {
        slug: 'sigcurve',
        apply: (dir) => fs.writeFileSync(path.join(dir, 'assets', secretName), 'TOP_SECRET'),
      },
    });
    try {
      assert.throws(
        () => buildR2BundlesPackage({ repoRoot: fix.repoRoot, outDir: path.join(fix.tmpRoot, 'out'), seed: 'sec' }),
        /Refusing to stage/i,
        `expected secret rejection for ${secretName}`,
      );
    } finally {
      fs.rmSync(fix.tmpRoot, { recursive: true, force: true });
    }
  }
});
