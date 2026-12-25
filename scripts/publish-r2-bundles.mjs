#!/usr/bin/env node
/**
 * publish-r2-bundles.mjs
 *
 * Packages Tier-0 studio bundles + signed `registry.json` + detached `registry.json.sig` +
 * full TUF metadata (`tuf/root.json`, `tuf/targets.json`, `tuf/snapshot.json`, `tuf/timestamp.json`)
 * for Cloudflare R2 (`bundles.openscienceinfra.com`).
 *
 * Guarantees:
 * - 1:1 parity check against `apps/hub/public/registry.json`, `studios.lock.json`, and
 *   `scripts/sync-studios.mjs --r2-decoupled`.
 * - 100% wire-compatible with `osi-core::tuf::TufVerifier`, `osi-core::manifest::Registry`,
 *   and `apps/hub/src/lib/registryLoader.ts::verifySignedRegistry`.
 * - Dry-run safe by default (zero Cloudflare credentials needed); supports `--upload` via
 *   `wrangler r2 object put` when credentials exist.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildR2StudioEntryUrl,
  computeDirectorySha256,
  deriveGithubPagesFallbackUrl,
  validateStudioSlug,
} from './sync-studios.mjs';

export const OSI_TUF_SPEC_VERSION = 'osi-tuf.v1';
export const OSI_DETACHED_SIG_SCHEMA = 'osi-detached-sig.v1';
export const OSI_R2_BUNDLES_PLAN_SCHEMA = 'osi-r2-bundles-plan.v1';
export const R2_BUNDLES_ORIGIN = 'https://bundles.openscienceinfra.com';
export const DEFAULT_R2_BUNDLES_BUCKET = 'osi-bundles';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC_STUDIO_SKIP_ROOT_FILES = new Set(['sw.js', 'manifest.json', 'manifest.webmanifest']);
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const HARDCODED_DEV_SEEDS = ['osi-r2-bundles-dev', 'osi-dev-ephemeral'];
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;

// -------------------------------------------------------------------------------------------------
// RFC 8785 Canonical JSON & Ed25519 Primitives (parity with osi-core & publish-registry.mjs)
// -------------------------------------------------------------------------------------------------

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function assertValidIJsonString(str) {
  if (LONE_SURROGATE_RE.test(str)) {
    throw new Error('Lone UTF-16 surrogate cannot be serialized to RFC 8785 I-JSON');
  }
}

export function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'object' && typeof value.toJSON === 'function') {
    return canonicalJson(value.toJSON());
  }
  const kind = typeof value;
  if (kind === 'boolean') return JSON.stringify(value);
  if (kind === 'string') {
    assertValidIJsonString(value);
    return JSON.stringify(value);
  }
  if (kind === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Non-finite number cannot be serialized to RFC 8785 canonical JSON');
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  if (kind === 'object') {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([k, v]) => {
        assertValidIJsonString(k);
        return `${JSON.stringify(k)}:${canonicalJson(v)}`;
      })
      .join(',')}}`;
  }
  throw new Error(`Unsupported value type for canonical JSON: ${kind}`);
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function privateKeyFromSeedHex(seedHex) {
  const seed = Buffer.from(seedHex, 'hex');
  if (seed.length !== 32) throw new Error('Ed25519 seed must be 32 bytes');
  return crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

function publicKeyFromHex(pubkeyHex) {
  const raw = Buffer.from(pubkeyHex, 'hex');
  if (raw.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

export function deriveEd25519Keypair(seed, keyId) {
  const seedBytes = crypto
    .createHash('sha256')
    .update(`osi-tuf-ed25519-v1:${seed}:${keyId}`)
    .digest();
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seedBytes]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return {
    keyId,
    publicKeyHex: spki.subarray(spki.length - 32).toString('hex'),
    privateKeySeedHex: seedBytes.toString('hex'),
  };
}

function pathExistsStrict(filePath) {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Atomically write a file via unique temp file + `chmod` + `rename`.
 * Guarantees `0o600` on private key files even if an older file existed with looser permissions.
 */
function writeFileAtomic(filePath, content, { mode = null, force = true } = {}) {
  if (!force && pathExistsStrict(filePath)) {
    throw new Error(`Refusing to overwrite existing file ${filePath}; pass --force to overwrite`);
  }
  if (pathExistsStrict(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symbolic link target ${filePath}`);
  }
  const dir = path.dirname(filePath);
  if (pathExistsStrict(dir) && fs.lstatSync(dir).isSymbolicLink()) {
    throw new Error(`Refusing to write inside symbolic link directory ${dir}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`,
  );
  try {
    const writeOpts = mode !== null ? { mode, flag: 'wx' } : { flag: 'wx' };
    fs.writeFileSync(tmpPath, content, writeOpts);
    if (mode !== null) {
      fs.chmodSync(tmpPath, mode);
    }
    fs.renameSync(tmpPath, filePath);
    if (mode !== null) {
      fs.chmodSync(filePath, mode);
    }
  } catch (err) {
    try {
      if (pathExistsStrict(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/** Strictly validate a studio slug (`^[a-z0-9][a-z0-9-]{0,31}$`). */
export function validateStudioSlugStrict(slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    throw new Error(`Invalid studio slug ${JSON.stringify(slug)}: must match ${SLUG_RE.source}`);
  }
  validateStudioSlug(slug);
  return slug;
}

/** Strictly validate a studio version (`^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$` with NO `..`, `/`, `\`). */
export function validateStudioVersion(version) {
  if (
    typeof version !== 'string' ||
    !VERSION_RE.test(version) ||
    version.includes('..') ||
    version.includes('/') ||
    version.includes('\\')
  ) {
    throw new Error(
      `Invalid studio version ${JSON.stringify(version)}: must match ${VERSION_RE.source} with no "..", "/", or "\\"`,
    );
  }
  return version;
}

/**
 * Resolve `path.resolve(baseDir, ...segments)` and guarantee the target sits strictly inside
 * `path.resolve(baseDir) + path.sep` (with zero symlinks on `baseDir` or any existing path
 * prefix inside `baseDir`) BEFORE any `fs.rmSync` or file write.
 */
export function assertContainedPath(baseDir, ...segments) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, ...segments);
  const prefix = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
  if (!resolvedTarget.startsWith(prefix) || resolvedTarget === resolvedBase) {
    throw new Error(
      `Refusing to touch path outside output directory: ${resolvedTarget} (root: ${resolvedBase})`,
    );
  }
  if (pathExistsStrict(resolvedBase)) {
    const baseStat = fs.lstatSync(resolvedBase);
    if (baseStat.isSymbolicLink()) {
      throw new Error(`Refusing to use symbolic link output root: ${resolvedBase}`);
    }
    const realBase = fs.realpathSync(resolvedBase);
    const realPrefix = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
    const relParts = path.relative(resolvedBase, resolvedTarget).split(path.sep).filter(Boolean);
    let cur = resolvedBase;
    for (const part of relParts) {
      cur = path.join(cur, part);
      if (!pathExistsStrict(cur)) break;
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(
          `Refusing to touch symbolic link inside output directory: ${cur} (root: ${resolvedBase})`,
        );
      }
      const realCur = fs.realpathSync(cur);
      if (realCur !== realBase && !realCur.startsWith(realPrefix)) {
        throw new Error(
          `Refusing to touch path escaping real output directory: ${realCur} (root: ${realBase})`,
        );
      }
    }
  }
  return resolvedTarget;
}

/** Return true if any key in `keyset` matches keys derived from known hardcoded dev seeds. */
export function isDerivedFromDevSeed(keyset) {
  if (!keyset || typeof keyset !== 'object' || !keyset.keys || typeof keyset.keys !== 'object') {
    return false;
  }
  for (const devSeed of HARDCODED_DEV_SEEDS) {
    for (const [keyId, kp] of Object.entries(keyset.keys)) {
      if (!kp || typeof kp !== 'object') continue;
      const derived = deriveEd25519Keypair(devSeed, keyId);
      if (
        (typeof kp.publicKeyHex === 'string' &&
          kp.publicKeyHex.toLowerCase() === derived.publicKeyHex.toLowerCase()) ||
        (typeof kp.privateKeySeedHex === 'string' &&
          kp.privateKeySeedHex.toLowerCase() === derived.privateKeySeedHex.toLowerCase())
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validate that a keyset (and optional CLI `--keys-dir`) is safe for production `--upload`.
 * Refuses missing `--keys-dir`, missing `keyset.private.json`, deterministic test keysets,
 * and keysets derived from hardcoded dev seeds.
 */
export function assertProductionUploadKeyset(keyset, { keysDir } = {}) {
  if (keysDir !== undefined) {
    if (!keysDir || typeof keysDir !== 'string') {
      throw new Error(
        'Refusing --upload: explicit --keys-dir pointing to a non-deterministic production keyset is required',
      );
    }
    const resolvedDir = path.resolve(keysDir);
    const privPath = path.join(resolvedDir, 'keyset.private.json');
    if (!pathExistsStrict(resolvedDir)) {
      throw new Error(`Refusing --upload: --keys-dir does not exist: ${resolvedDir}`);
    }
    const dirStat = fs.lstatSync(resolvedDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(
        `Refusing --upload: --keys-dir must be a real directory (not a symlink): ${resolvedDir}`,
      );
    }
    if (!pathExistsStrict(privPath)) {
      throw new Error(`Refusing --upload: keyset.private.json not found in ${resolvedDir}`);
    }
    const privStat = fs.lstatSync(privPath);
    if (privStat.isSymbolicLink() || !privStat.isFile()) {
      throw new Error(
        `Refusing --upload: keyset.private.json must be a regular file (not a symlink): ${privPath}`,
      );
    }
    if (process.platform !== 'win32' && (privStat.mode & 0o077) !== 0) {
      throw new Error(
        `Refusing --upload: keyset.private.json has insecure permissions 0${(privStat.mode & 0o777).toString(8)} (must be 0600 / owner-only)`,
      );
    }
  }
  if (!keyset || typeof keyset !== 'object' || !keyset.keys || !keyset.roles) {
    throw new Error('Refusing --upload: invalid or missing TUF keyset');
  }
  if (keyset.deterministic === true) {
    throw new Error(
      'Refusing --upload: deterministic test keyset (deterministic: true) cannot be used for production uploads',
    );
  }
  if (isDerivedFromDevSeed(keyset)) {
    throw new Error(
      'Refusing --upload: keyset derived from hardcoded dev seed cannot be used for production uploads',
    );
  }
}

export function generateBundleKeyset({ seed = null, outDir = null, force = false } = {}) {
  const masterSeed = seed ?? crypto.randomBytes(32).toString('hex');
  const keyIds = [
    'osi-root-1',
    'osi-root-2',
    'osi-root-3',
    'osi-targets-1',
    'osi-targets-2',
    'osi-targets-3',
    'osi-snapshot-1',
    'osi-timestamp-1',
  ];
  const keys = {};
  const publicKeys = {};
  for (const keyId of keyIds) {
    const kp = deriveEd25519Keypair(masterSeed, keyId);
    keys[keyId] = kp;
    publicKeys[keyId] = kp.publicKeyHex;
  }
  const keyset = {
    schemaVersion: 'osi-tuf-keyset.v1',
    deterministic: seed !== null,
    roles: {
      root: { keyIds: ['osi-root-1', 'osi-root-2', 'osi-root-3'], threshold: 2 },
      targets: { keyIds: ['osi-targets-1', 'osi-targets-2', 'osi-targets-3'], threshold: 2 },
      snapshot: { keyIds: ['osi-snapshot-1'], threshold: 1 },
      timestamp: { keyIds: ['osi-timestamp-1'], threshold: 1 },
    },
    keys,
  };

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    const privPath = path.join(outDir, 'keyset.private.json');
    if (!force && pathExistsStrict(privPath)) {
      throw new Error(
        `Refusing to overwrite existing keyset at ${privPath}; pass --force to overwrite`,
      );
    }
    writeFileAtomic(privPath, JSON.stringify(keyset, null, 2) + '\n', {
      mode: 0o600,
      force,
    });
    writeFileAtomic(
      path.join(outDir, 'keyset.public.json'),
      JSON.stringify(
        { schemaVersion: 'osi-tuf-public-keys.v1', roles: keyset.roles, keys: publicKeys },
        null,
        2,
      ) + '\n',
      { force: true },
    );
    const trustedKeysMap = {};
    for (const keyId of keyset.roles.targets.keyIds) {
      trustedKeysMap[keyId] = Array.from(Buffer.from(keyset.keys[keyId].publicKeyHex, 'hex'));
    }
    writeFileAtomic(
      path.join(outDir, 'trusted_keys.json'),
      JSON.stringify(trustedKeysMap, null, 2) + '\n',
      { force: true },
    );
  }

  return keyset;
}

export function signEd25519Hex(privateKeySeedHex, data) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return crypto.sign(null, payload, privateKeyFromSeedHex(privateKeySeedHex)).toString('hex');
}

export function verifyEd25519Hex(publicKeyHex, data, sigHex) {
  if (!/^[0-9a-f]{64}$/i.test(publicKeyHex) || !/^[0-9a-f]{128}$/i.test(sigHex)) return false;
  try {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
    return crypto.verify(null, payload, publicKeyFromHex(publicKeyHex), Buffer.from(sigHex, 'hex'));
  } catch {
    return false;
  }
}

function signTufMetadata(signedPayload, signers) {
  const bytes = Buffer.from(canonicalJson(signedPayload), 'utf8');
  return {
    signed: signedPayload,
    signatures: signers.map((k) => ({
      keyId: k.keyId,
      sigHex: signEd25519Hex(k.privateKeySeedHex, bytes),
    })),
  };
}

function verifyThreshold(payloadBytes, signatures, keysMap, roleSpec) {
  const authorized = new Set(roleSpec.keyIds);
  const seenIds = new Set();
  const seenPubs = new Set();
  for (const sig of signatures ?? []) {
    if (!authorized.has(sig.keyId) || seenIds.has(sig.keyId)) continue;
    const pub = keysMap[sig.keyId];
    if (!pub || seenPubs.has(pub.toLowerCase())) continue;
    if (verifyEd25519Hex(pub, payloadBytes, sig.sigHex)) {
      seenIds.add(sig.keyId);
      seenPubs.add(pub.toLowerCase());
    }
  }
  if (seenPubs.size < roleSpec.threshold) {
    throw new Error(`TUF threshold check failed (${seenPubs.size}/${roleSpec.threshold})`);
  }
}

function addSecondsIso(baseIso, seconds) {
  const ms = Date.parse(baseIso);
  if (Number.isNaN(ms)) throw new Error(`Invalid ISO timestamp: ${baseIso}`);
  return new Date(ms + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function contentTypeForFile(filePath) {
  const ext = path.extname(filePath).toLowerCase().slice(1);
  switch (ext) {
    case 'html':
    case 'htm':
      return 'text/html; charset=utf-8';
    case 'js':
    case 'mjs':
      return 'text/javascript; charset=utf-8';
    case 'css':
      return 'text/css; charset=utf-8';
    case 'json':
    case 'map':
      return 'application/json';
    case 'webmanifest':
      return 'application/manifest+json';
    case 'wasm':
      return 'application/wasm';
    case 'svg':
      return 'image/svg+xml';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'ico':
      return 'image/x-icon';
    case 'woff2':
      return 'font/woff2';
    case 'woff':
      return 'font/woff';
    case 'ttf':
      return 'font/ttf';
    case 'txt':
    case 'md':
      return 'text/plain; charset=utf-8';
    case 'gz':
      return 'application/gzip';
    default:
      return 'application/octet-stream';
  }
}

// -------------------------------------------------------------------------------------------------
// 1:1 Parity Verification with public/registry.json & sync-studios.mjs --r2-decoupled
// -------------------------------------------------------------------------------------------------

/**
 * Verify 1:1 metadata and local bundle parity across `apps/hub/public/registry.json` (`web-wasm` studios),
 * `studios.lock.json`, and (when present on disk) `apps/hub/src/generated/studios.json` &
 * `apps/hub/public/studios/<slug>/`.
 * Reads ONLY files inside `repoRoot` (never touches sibling repos).
 */
export function verifyR2Parity({ repoRoot = REPO_ROOT, checkLocalBundles = true } = {}) {
  const publicRegistryPath = path.join(repoRoot, 'apps', 'hub', 'public', 'registry.json');
  const lockPath = path.join(repoRoot, 'studios.lock.json');
  const generatedPath = path.join(repoRoot, 'apps', 'hub', 'src', 'generated', 'studios.json');
  const publicStudiosDir = path.join(repoRoot, 'apps', 'hub', 'public', 'studios');

  const publicRegistry = JSON.parse(fs.readFileSync(publicRegistryPath, 'utf8'));
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const generated =
    checkLocalBundles && fs.existsSync(generatedPath)
      ? JSON.parse(fs.readFileSync(generatedPath, 'utf8'))
      : null;

  const SHA256_RE = /^[0-9a-f]{64}$/i;
  const ALLOWED_ARTIFACT_ORIGINS = new Set([
    R2_BUNDLES_ORIGIN,
    'https://jameshyojaelee.github.io',
  ]);
  const allApps = Array.isArray(publicRegistry.apps) ? publicRegistry.apps : [];
  const allSeenIds = new Set();
  const mismatches = [];

  // Validate EVERY app in publicRegistry.apps (including native-sidecar / uv-python / cli) BEFORE 2-of-3 signing
  for (const app of allApps) {
    if (!app || typeof app !== 'object') {
      throw new Error('Registry contains non-object app entry');
    }
    validateStudioSlugStrict(app.id);
    validateStudioVersion(app.version);
    if (allSeenIds.has(app.id)) {
      throw new Error(`Duplicate app id in registry.json: ${app.id}`);
    }
    allSeenIds.add(app.id);
    if (!SHA256_RE.test(String(app.manifestSha256 ?? ''))) {
      mismatches.push(`${app.id}: invalid manifestSha256`);
    }
    if (app.toolManifestSha256 !== undefined && !SHA256_RE.test(String(app.toolManifestSha256))) {
      mismatches.push(`${app.id}: invalid toolManifestSha256`);
    }
    const platformEntries = app.platforms && typeof app.platforms === 'object' ? Object.entries(app.platforms) : [];
    if (platformEntries.length === 0) {
      mismatches.push(`${app.id}: platforms must not be empty`);
    }
    for (const [platKey, plat] of platformEntries) {
      if (!plat || typeof plat !== 'object') {
        mismatches.push(`${app.id}.platforms.${platKey}: malformed platform artifact`);
        continue;
      }
      let parsedUrl = null;
      try {
        parsedUrl = new URL(String(plat.url ?? ''));
      } catch {
        parsedUrl = null;
      }
      if (
        !parsedUrl ||
        parsedUrl.protocol !== 'https:' ||
        parsedUrl.username ||
        parsedUrl.password ||
        !ALLOWED_ARTIFACT_ORIGINS.has(parsedUrl.origin)
      ) {
        mismatches.push(`${app.id}.platforms.${platKey}: untrusted or non-HTTPS url ${JSON.stringify(plat.url)}`);
      }
      if (!SHA256_RE.test(String(plat.sha256 ?? ''))) {
        mismatches.push(`${app.id}.platforms.${platKey}: invalid 64-hex sha256`);
      }
      if (plat.entrySha256 !== undefined && !SHA256_RE.test(String(plat.entrySha256))) {
        mismatches.push(`${app.id}.platforms.${platKey}: invalid 64-hex entrySha256`);
      }
    }
  }

  const webApps = allApps.filter((a) => a.runtime === 'web-wasm');
  const registrySlugs = webApps.map((a) => a.id).sort();
  const lockSlugs = (lock.studios ?? []).map((s) => s.slug).sort();

  if (JSON.stringify(lockSlugs) !== JSON.stringify(registrySlugs)) {
    throw new Error(
      `Tier-0 studio list mismatch: studios.lock.json=${JSON.stringify(lockSlugs)} vs public/registry.json=${JSON.stringify(registrySlugs)}`,
    );
  }

  const seenSlugs = new Set();
  const studios = [];
  for (const app of webApps) {
    validateStudioSlugStrict(app.id);
    validateStudioVersion(app.version);
    if (seenSlugs.has(app.id)) {
      throw new Error(`Duplicate studio slug in registry.json: ${app.id}`);
    }
    seenSlugs.add(app.id);

    const pinned = lock.studios.find((s) => s.slug === app.id);
    validateStudioSlugStrict(pinned.slug);
    validateStudioVersion(pinned.version);

    const entryFile = pinned.entry ?? 'index.html';
    if (
      typeof entryFile !== 'string' ||
      entryFile.length === 0 ||
      entryFile.startsWith('/') ||
      entryFile.includes('..') ||
      entryFile.includes('\\')
    ) {
      throw new Error(`Unsafe entry file ${JSON.stringify(entryFile)} for studio ${app.id}`);
    }

    const expectedR2EntryUrl = buildR2StudioEntryUrl(pinned.slug, pinned.version, entryFile);
    const expectedGithubFallbackUrl = deriveGithubPagesFallbackUrl(pinned);

    if (pinned.version !== app.version) {
      mismatches.push(`${app.id}: lock version ${pinned.version} != registry ${app.version}`);
    }
    if (expectedR2EntryUrl !== app.platforms?.['web-r2']?.url) {
      mismatches.push(
        `${app.id}: expected r2EntryUrl ${expectedR2EntryUrl} != registry ${app.platforms?.['web-r2']?.url}`,
      );
    }
    if (expectedGithubFallbackUrl !== app.platforms?.['web-github-pages']?.url) {
      mismatches.push(
        `${app.id}: expected githubFallbackUrl ${expectedGithubFallbackUrl} != registry ${app.platforms?.['web-github-pages']?.url}`,
      );
    }
    if (!SHA256_RE.test(String(pinned.bundleSha256 ?? ''))) {
      mismatches.push(`${app.id}: lock bundleSha256 is not a valid 64-hex SHA-256`);
    }
    if (pinned.sourceBundleSha256 !== undefined && !SHA256_RE.test(String(pinned.sourceBundleSha256))) {
      mismatches.push(`${app.id}: lock sourceBundleSha256 is not a valid 64-hex SHA-256`);
    }
    if (pinned.bundleSha256 !== app.platforms?.['web-r2']?.sha256) {
      mismatches.push(`${app.id}: lock bundleSha256 != registry web-r2 sha256`);
    }
    if (pinned.bundleSha256 !== app.platforms?.['web-github-pages']?.sha256) {
      mismatches.push(`${app.id}: lock bundleSha256 != registry web-github-pages sha256`);
    }
    if (pinned.bundleSha256 !== app.manifestSha256) {
      mismatches.push(`${app.id}: lock bundleSha256 != registry manifestSha256`);
    }
    const r2EntrySha = app.platforms?.['web-r2']?.entrySha256;
    const ghEntrySha = app.platforms?.['web-github-pages']?.entrySha256;
    if (r2EntrySha !== undefined && !SHA256_RE.test(String(r2EntrySha))) {
      mismatches.push(`${app.id}: invalid registry web-r2 entrySha256`);
    }
    if (ghEntrySha !== undefined && !SHA256_RE.test(String(ghEntrySha))) {
      mismatches.push(`${app.id}: invalid registry web-github-pages entrySha256`);
    }
    if (r2EntrySha && ghEntrySha && r2EntrySha !== ghEntrySha) {
      mismatches.push(`${app.id}: registry web-r2 entrySha256 != web-github-pages entrySha256`);
    }
    if (pinned.gitCommit !== app.provenance?.commit) {
      mismatches.push(`${app.id}: lock gitCommit ${pinned.gitCommit} != registry commit ${app.provenance?.commit}`);
    }

    if (generated) {
      const genEntry = (generated.studios ?? []).find((s) => s.slug === app.id);
      if (!genEntry) {
        mismatches.push(`${app.id}: missing from apps/hub/src/generated/studios.json`);
      } else {
        if (genEntry.version !== pinned.version) {
          mismatches.push(
            `${app.id}: generated/studios.json version ${genEntry.version} != lock ${pinned.version}`,
          );
        }
        if (genEntry.bundleSha256 !== pinned.bundleSha256) {
          mismatches.push(
            `${app.id}: generated/studios.json bundleSha256 ${String(genEntry.bundleSha256).slice(0, 12)} != lock ${String(pinned.bundleSha256).slice(0, 12)}`,
          );
        }
      }
      if (generated.deliveryMode !== 'r2-lazy') {
        const pubStudioDir = path.join(publicStudiosDir, app.id);
        if (fs.existsSync(pubStudioDir)) {
          const diskSha = computeDirectorySha256(pubStudioDir);
          if (diskSha !== pinned.bundleSha256) {
            mismatches.push(
              `${app.id}: apps/hub/public/studios/${app.id} disk sha256 ${diskSha.slice(0, 12)} != lock ${String(pinned.bundleSha256).slice(0, 12)}`,
            );
          }
        }
      }
    }

    studios.push({
      slug: app.id,
      version: app.version,
      tier: app.tier,
      r2EntryUrl: expectedR2EntryUrl,
      githubFallbackUrl: expectedGithubFallbackUrl,
      bundleSha256: pinned.bundleSha256,
      sourceBundleSha256: pinned.sourceBundleSha256 ?? null,
      gitCommit: pinned.gitCommit,
      distIosPath: path.resolve(repoRoot, pinned.distIosPath),
      staticWeb: Boolean(pinned.staticWeb),
      entryFile,
    });
  }

  if (mismatches.length > 0) {
    throw new Error(`1:1 R2 parity verification failed:\n  - ${mismatches.join('\n  - ')}`);
  }

  return {
    ok: true,
    studioCount: studios.length,
    studios,
    publicRegistry,
    lock,
  };
}

// -------------------------------------------------------------------------------------------------
// Tier-0 Studio Bundle Staging + Signed Registry + TUF Packaging
// -------------------------------------------------------------------------------------------------

function assertSafeBundleEntryName(name, relPath) {
  if (name.startsWith('.')) {
    throw new Error(
      `Refusing to stage dotfile or hidden entry in studio bundle (fail-closed secret guard): ${relPath}`,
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
      `Refusing to stage private key or secret file in studio bundle: ${relPath}`,
    );
  }
}

function stageStudioDirectory(srcDir, destDir, skipRootFiles = null, { containmentRoot = null } = {}) {
  const srcStat = fs.lstatSync(srcDir);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error(`Refusing to stage non-directory or symlink source: ${srcDir}`);
  }

  const resolvedDest = containmentRoot
    ? assertContainedPath(containmentRoot, path.relative(path.resolve(containmentRoot), path.resolve(destDir)))
    : path.resolve(destDir);

  fs.rmSync(resolvedDest, { recursive: true, force: true });
  fs.mkdirSync(resolvedDest, { recursive: true });
  const stagedFiles = [];

  try {
    const walk = (currentSrc, currentDest, isRoot) => {
      for (const entry of fs.readdirSync(currentSrc, { withFileTypes: true })) {
        const srcPath = path.join(currentSrc, entry.name);
        const relPath = path.relative(srcDir, srcPath).split(path.sep).join('/');

        // Reject symlinks unconditionally (never follow symlinks during staging)
        const entryStat = fs.lstatSync(srcPath);
        if (entry.isSymbolicLink() || entryStat.isSymbolicLink()) {
          throw new Error(`Refusing to stage symlink in studio bundle: ${relPath}`);
        }

        // Fail closed on dotfiles (.env, .git, .DS_Store, etc.) and private key files (*private*, *.pem, *.key, *keyset*)
        assertSafeBundleEntryName(entry.name, relPath);

        if (isRoot && skipRootFiles && skipRootFiles.has(entry.name)) continue;

        const destPath = containmentRoot
          ? assertContainedPath(containmentRoot, path.relative(path.resolve(containmentRoot), path.join(currentDest, entry.name)))
          : path.join(currentDest, entry.name);

        if (entryStat.isDirectory()) {
          fs.mkdirSync(destPath, { recursive: true });
          walk(srcPath, destPath, false);
        } else if (entryStat.isFile()) {
          fs.copyFileSync(srcPath, destPath);
          stagedFiles.push(path.relative(resolvedDest, destPath).split(path.sep).join('/'));
        } else {
          throw new Error(`Refusing to stage non-regular file in studio bundle: ${relPath}`);
        }
      }
    };

    walk(srcDir, resolvedDest, true);
  } catch (err) {
    fs.rmSync(resolvedDest, { recursive: true, force: true });
    throw err;
  }

  stagedFiles.sort();
  return stagedFiles;
}

/**
 * Package Tier-0 studio bundles + signed `registry.json` + detached `registry.json.sig` +
 * TUF metadata (`tuf/root.json`, `tuf/targets.json`, `tuf/snapshot.json`, `tuf/timestamp.json`)
 * and emit `r2-bundles-upload-manifest.json` (dry-run safe by default).
 */
export function buildR2BundlesPackage({
  repoRoot = REPO_ROOT,
  outDir,
  keyset = null,
  seed = 'osi-r2-bundles-dev',
  nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  rootVersion = 1,
  targetsVersion = null,
  timestampTtlHours = 24,
  bucket = DEFAULT_R2_BUNDLES_BUCKET,
  origin = R2_BUNDLES_ORIGIN,
  stageBundles = true,
  allowMissingBundles = false,
  strictParity = false,
  studioSourceOverrides = null,
  revoked = [],
} = {}) {
  if (!outDir) throw new Error('outDir is required');
  if (!Number.isSafeInteger(rootVersion) || rootVersion < 1) {
    throw new Error(`rootVersion must be a positive integer, got ${rootVersion}`);
  }

  // 1. Enforce 1:1 metadata parity with public/registry.json & studios.lock.json (validates slugs & versions)
  const parity = verifyR2Parity({ repoRoot });
  const activeKeyset = keyset ?? generateBundleKeyset({ seed });
  const version = targetsVersion ?? parity.publicRegistry.signing.targetsVersion;
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error(`targetsVersion must be a positive integer, got ${version}`);
  }
  const cleanOrigin = origin.replace(/\/+$/, '');
  const resolvedOutDir = path.resolve(outDir);

  fs.mkdirSync(resolvedOutDir, { recursive: true });
  const bundlesOutDir = assertContainedPath(resolvedOutDir, 'bundles');
  const tufOutDir = assertContainedPath(resolvedOutDir, 'tuf');
  fs.mkdirSync(bundlesOutDir, { recursive: true });
  fs.mkdirSync(tufOutDir, { recursive: true });

  const uploadObjects = [];
  const studioSummaries = [];
  const tufTargets = {};
  const parityMismatches = [];

  // 2. Stage each Tier-0 studio bundle under `<outDir>/bundles/<slug>/<version>/...`
  for (const studio of parity.studios) {
    validateStudioSlugStrict(studio.slug);
    validateStudioVersion(studio.version);

    // Strictly assert staging target path is contained inside `path.resolve(outDir) + path.sep`
    // BEFORE any `fs.rmSync` or file write.
    const studioDest = assertContainedPath(resolvedOutDir, 'bundles', studio.slug, studio.version);
    assertContainedPath(bundlesOutDir, studio.slug, studio.version);

    const srcDir = studioSourceOverrides?.[studio.slug] ?? studio.distIosPath;
    const exists = fs.existsSync(srcDir);

    if (!exists && stageBundles && !allowMissingBundles) {
      throw new Error(`Missing built studio bundle for ${studio.slug}: ${srcDir}`);
    }

    let fileCount = 0;
    let totalBytes = 0;
    let stagedDirectorySha256 = null;
    let stagedEntrySha256 = null;

    if (stageBundles && exists) {
      const relFiles = stageStudioDirectory(
        srcDir,
        studioDest,
        studio.staticWeb ? STATIC_STUDIO_SKIP_ROOT_FILES : null,
        { containmentRoot: resolvedOutDir },
      );
      stagedDirectorySha256 = computeDirectorySha256(studioDest);

      for (const rel of relFiles) {
        const absPath = assertContainedPath(studioDest, rel);
        const bytes = fs.readFileSync(absPath);
        const key = `${studio.slug}/${studio.version}/${rel}`;
        const digest = sha256Hex(bytes);
        if (rel === studio.entryFile) {
          stagedEntrySha256 = digest;
        }
        fileCount += 1;
        totalBytes += bytes.length;

        uploadObjects.push({
          key,
          localPath: absPath,
          url: `${cleanOrigin}/${key}`,
          contentType: contentTypeForFile(absPath),
          cacheControl: 'public, max-age=31536000, immutable',
          immutable: true,
          sha256: digest,
          sizeBytes: bytes.length,
        });

        // Sign EVERY staged file in TUF targets.json (HTML, assets/*.js, CSS, WASM, manifests, etc.)
        tufTargets[key] = {
          length: bytes.length,
          sha256: digest,
          appId: studio.slug,
          appVersion: studio.version,
          tier: studio.tier,
        };
      }
    }

    // NOTE: In metadata-only mode (or when a bundle was not staged), we NEVER fabricate a
    // `<slug>/<version>/index.html` TUF target using the directory hash `bundleSha256`.
    // Only files whose exact bytes were hashed are signed in TUF `targets.json`.

    // Match raw staged directory hash against `sourceBundleSha256` (computed by `sync-studios.mjs`
    // BEFORE PWA shim injection & chunking) or legacy `bundleSha256`.
    const expectedStageSha = studio.sourceBundleSha256 ?? studio.bundleSha256;
    const digestMatchesLock = Boolean(
      stagedDirectorySha256 &&
        expectedStageSha &&
        stagedDirectorySha256 === expectedStageSha,
    );
    if (!digestMatchesLock) {
      parityMismatches.push(
        `${studio.slug}@${studio.version}: lock=${expectedStageSha} vs staged=${stagedDirectorySha256 ?? 'unstaged'}`,
      );
    }

    studioSummaries.push({
      slug: studio.slug,
      version: studio.version,
      r2EntryUrl: studio.r2EntryUrl,
      githubFallbackUrl: studio.githubFallbackUrl,
      lockBundleSha256: studio.bundleSha256,
      lockSourceBundleSha256: studio.sourceBundleSha256,
      stagedDirectorySha256,
      stagedEntrySha256,
      digestMatchesLock,
      stagedFiles: fileCount,
      totalBytes,
    });
  }

  const parityVerified =
    studioSummaries.length > 0 && studioSummaries.every((s) => s.digestMatchesLock === true);

  if (strictParity && !parityVerified) {
    throw new Error(
      `Studio bundle digest parity check failed against studios.lock.json:\n  - ${parityMismatches.join('\n  - ')}`,
    );
  }

  // 3. Sign `registry.json` (preserving 1:1 app entries from public/registry.json with real Ed25519 2-of-3 signatures)
  const targetsExpiresIso = addSecondsIso(nowIso, 90 * 86_400);
  const rootExpiresIso = addSecondsIso(nowIso, 365 * 86_400);
  const snapshotExpiresIso = addSecondsIso(nowIso, 7 * 86_400);
  const timestampExpiresIso = addSecondsIso(nowIso, timestampTtlHours * 3_600);

  const rootSigners = activeKeyset.roles.root.keyIds
    .slice(0, activeKeyset.roles.root.threshold)
    .map((id) => activeKeyset.keys[id]);
  const targetsSigners = activeKeyset.roles.targets.keyIds
    .slice(0, activeKeyset.roles.targets.threshold)
    .map((id) => activeKeyset.keys[id]);
  const snapshotSigners = activeKeyset.roles.snapshot.keyIds
    .slice(0, activeKeyset.roles.snapshot.threshold)
    .map((id) => activeKeyset.keys[id]);
  const timestampSigners = activeKeyset.roles.timestamp.keyIds
    .slice(0, activeKeyset.roles.timestamp.threshold)
    .map((id) => activeKeyset.keys[id]);

  const revokedList = revoked.map((r) =>
    typeof r === 'string'
      ? (() => {
          const [appId, appVersion] = r.split('@');
          return appVersion ? { appId, appVersion } : { appId };
        })()
      : r,
  );
  const isRevoked = (id, ver) =>
    revokedList.some((r) => r.appId === id && (!r.appVersion || r.appVersion === '*' || r.appVersion === ver));

  const entryShaBySlug = new Map(
    studioSummaries.filter((s) => s.stagedEntrySha256).map((s) => [s.slug, s.stagedEntrySha256]),
  );
  const apps = parity.publicRegistry.apps.map((app) => {
    const entrySha256 = entryShaBySlug.get(app.id);
    const platforms = entrySha256
      ? {
          ...app.platforms,
          ...(app.platforms?.['web-r2']
            ? { 'web-r2': { ...app.platforms['web-r2'], entrySha256 } }
            : {}),
          ...(app.platforms?.['web-github-pages']
            ? { 'web-github-pages': { ...app.platforms['web-github-pages'], entrySha256 } }
            : {}),
        }
      : app.platforms;
    return {
      ...app,
      platforms,
      revoked: Boolean(app.revoked) || isRevoked(app.id, app.version),
    };
  });

  const registryTargetsBytes = Buffer.from(
    canonicalJson({ targetsVersion: version, expiresIso: targetsExpiresIso, apps }),
    'utf8',
  );
  const signedRegistry = {
    schemaVersion: 'registry.v2',
    generatedAtIso: nowIso,
    signing: {
      targetsVersion: version,
      expiresIso: targetsExpiresIso,
      signatures: targetsSigners.map((k) => ({
        keyId: k.keyId,
        sigHex: signEd25519Hex(k.privateKeySeedHex, registryTargetsBytes),
      })),
    },
    apps,
  };
  const registryBytes = Buffer.from(canonicalJson(signedRegistry), 'utf8');
  const registrySha256 = sha256Hex(registryBytes);

  // 4. Detached signature `registry.json.sig`
  const detachedSig = {
    schemaVersion: OSI_DETACHED_SIG_SCHEMA,
    file: 'registry.json',
    sha256: registrySha256,
    length: registryBytes.length,
    signatures: targetsSigners.map((k) => ({
      keyId: k.keyId,
      sigHex: signEd25519Hex(k.privateKeySeedHex, registryBytes),
    })),
  };
  const detachedSigBytes = Buffer.from(canonicalJson(detachedSig), 'utf8');

  // 5. Full TUF metadata (`root.json`, `targets.json`, `snapshot.json`, `timestamp.json`)
  const publicKeysMap = {};
  for (const [id, kp] of Object.entries(activeKeyset.keys)) {
    publicKeysMap[id] = kp.publicKeyHex;
  }

  const rootSigned = {
    specVersion: OSI_TUF_SPEC_VERSION,
    role: 'root',
    version: rootVersion,
    expires: rootExpiresIso,
    consistentSnapshot: true,
    keys: publicKeysMap,
    roles: activeKeyset.roles,
  };
  const rootEnvelope = signTufMetadata(rootSigned, rootSigners);
  const rootBytes = Buffer.from(canonicalJson(rootEnvelope), 'utf8');
  const rootFingerprint = sha256Hex(Buffer.from(canonicalJson(rootSigned), 'utf8'));

  tufTargets['registry.json'] = {
    length: registryBytes.length,
    sha256: registrySha256,
    appId: 'osi-registry',
    appVersion: `${version}.0.0`,
    tier: 'A',
  };

  const targetsSigned = {
    specVersion: OSI_TUF_SPEC_VERSION,
    role: 'targets',
    version,
    expires: targetsExpiresIso,
    targets: tufTargets,
    revoked: revokedList,
  };
  const targetsEnvelope = signTufMetadata(targetsSigned, targetsSigners);
  const targetsBytes = Buffer.from(canonicalJson(targetsEnvelope), 'utf8');
  const targetsSha256 = sha256Hex(targetsBytes);

  const snapshotSigned = {
    specVersion: OSI_TUF_SPEC_VERSION,
    role: 'snapshot',
    version,
    expires: snapshotExpiresIso,
    meta: {
      'targets.json': {
        version,
        sha256: targetsSha256,
        length: targetsBytes.length,
      },
    },
  };
  const snapshotEnvelope = signTufMetadata(snapshotSigned, snapshotSigners);
  const snapshotBytes = Buffer.from(canonicalJson(snapshotEnvelope), 'utf8');
  const snapshotSha256 = sha256Hex(snapshotBytes);

  const timestampSigned = {
    specVersion: OSI_TUF_SPEC_VERSION,
    role: 'timestamp',
    version,
    expires: timestampExpiresIso,
    snapshot: {
      version,
      sha256: snapshotSha256,
      length: snapshotBytes.length,
    },
  };
  const timestampEnvelope = signTufMetadata(timestampSigned, timestampSigners);
  const timestampBytes = Buffer.from(canonicalJson(timestampEnvelope), 'utf8');

  // 6. Self-verify TUF chain + registry.json + detached signature
  verifyThreshold(Buffer.from(canonicalJson(rootSigned), 'utf8'), rootEnvelope.signatures, publicKeysMap, activeKeyset.roles.root);
  verifyThreshold(Buffer.from(canonicalJson(timestampSigned), 'utf8'), timestampEnvelope.signatures, publicKeysMap, activeKeyset.roles.timestamp);
  verifyThreshold(Buffer.from(canonicalJson(snapshotSigned), 'utf8'), snapshotEnvelope.signatures, publicKeysMap, activeKeyset.roles.snapshot);
  verifyThreshold(Buffer.from(canonicalJson(targetsSigned), 'utf8'), targetsEnvelope.signatures, publicKeysMap, activeKeyset.roles.targets);
  verifyThreshold(registryTargetsBytes, signedRegistry.signing.signatures, publicKeysMap, activeKeyset.roles.targets);
  verifyThreshold(registryBytes, detachedSig.signatures, publicKeysMap, activeKeyset.roles.targets);

  // 7. Write metadata files and append to upload manifest in strict TUF consistent-snapshot order:
  //    (a) immutable versioned snapshots first (`<N>.root.json`, `<N>.targets.json`, `<N>.snapshot.json`),
  //    (b) detached signature BEFORE mutable `registry.json`,
  //    (c) mutable TUF pointers (`root.json` -> `targets.json` -> `snapshot.json`),
  //    (d) `tuf/timestamp.json` strictly LAST.
  const metaFiles = [
    { key: `tuf/${rootVersion}.root.json`, bytes: rootBytes, cacheControl: 'public, max-age=31536000, immutable', immutable: true },
    { key: `tuf/${version}.targets.json`, bytes: targetsBytes, cacheControl: 'public, max-age=31536000, immutable', immutable: true },
    { key: `tuf/${version}.snapshot.json`, bytes: snapshotBytes, cacheControl: 'public, max-age=31536000, immutable', immutable: true },
    { key: 'registry.json.sig', bytes: detachedSigBytes, cacheControl: 'public, max-age=60, must-revalidate', immutable: false },
    { key: 'registry.json', bytes: registryBytes, cacheControl: 'public, max-age=60, must-revalidate', immutable: false },
    { key: 'tuf/root.json', bytes: rootBytes, cacheControl: 'public, max-age=300, must-revalidate', immutable: false },
    { key: 'tuf/targets.json', bytes: targetsBytes, cacheControl: 'public, max-age=300, must-revalidate', immutable: false },
    { key: 'tuf/snapshot.json', bytes: snapshotBytes, cacheControl: 'public, max-age=300, must-revalidate', immutable: false },
    { key: 'tuf/timestamp.json', bytes: timestampBytes, cacheControl: 'no-cache, max-age=0, must-revalidate', immutable: false },
  ];

  for (const mf of metaFiles) {
    const absPath = assertContainedPath(resolvedOutDir, mf.key);
    writeFileAtomic(absPath, mf.bytes, { force: true });
    uploadObjects.push({
      key: mf.key,
      localPath: absPath,
      url: `${cleanOrigin}/${mf.key}`,
      contentType: 'application/json',
      cacheControl: mf.cacheControl,
      immutable: mf.immutable,
      sha256: sha256Hex(mf.bytes),
      sizeBytes: mf.bytes.length,
    });
  }

  const trustedKeysMap = {};
  for (const keyId of activeKeyset.roles.targets.keyIds) {
    trustedKeysMap[keyId] = Array.from(Buffer.from(activeKeyset.keys[keyId].publicKeyHex, 'hex'));
  }
  writeFileAtomic(
    assertContainedPath(resolvedOutDir, 'trusted_keys.json'),
    JSON.stringify(trustedKeysMap, null, 2) + '\n',
    { force: true },
  );
  writeFileAtomic(
    assertContainedPath(resolvedOutDir, 'root.fingerprint.txt'),
    rootFingerprint + '\n',
    { force: true },
  );

  const keysetDeterministic =
    Boolean(activeKeyset.deterministic) || isDerivedFromDevSeed(activeKeyset);
  const uploadPlan = {
    schemaVersion: OSI_R2_BUNDLES_PLAN_SCHEMA,
    generatedAtIso: nowIso,
    bucket,
    origin: cleanOrigin,
    dryRun: true,
    keysetDeterministic,
    metadataParityVerified: true,
    parityVerified,
    parityMismatches,
    rootVersion,
    rootFingerprint,
    targetsVersion: version,
    studioCount: studioSummaries.length,
    studios: studioSummaries,
    objects: uploadObjects,
  };
  const uploadPlanPath = assertContainedPath(resolvedOutDir, 'r2-bundles-upload-manifest.json');
  writeFileAtomic(uploadPlanPath, JSON.stringify(uploadPlan, null, 2) + '\n', { force: true });

  return {
    outDir: resolvedOutDir,
    uploadPlanPath,
    uploadPlan,
    parity,
    rootFingerprint,
    trustedKeysMap,
  };
}

/**
 * Execute R2 bundle uploads using `wrangler r2 object put` (dry-run by default).
 */
export function publishR2Bundles(
  uploadPlan,
  { upload = false, env = process.env, execFileFn = execFileSync } = {},
) {
  const buildArgs = (obj) => [
    'r2',
    'object',
    'put',
    `${uploadPlan.bucket}/${obj.key}`,
    '--file',
    obj.localPath,
    '--content-type',
    obj.contentType,
    '--cache-control',
    obj.cacheControl,
    '--remote',
  ];

  if (!upload) {
    return {
      dryRun: true,
      uploadedCount: 0,
      plannedCount: uploadPlan.objects.length,
      commands: uploadPlan.objects.map((obj) => ['wrangler', ...buildArgs(obj)]),
    };
  }

  if (uploadPlan.keysetDeterministic === true) {
    throw new Error(
      'Cannot run --upload with a deterministic or dev-seed keyset; supply a real keyset via --keys-dir',
    );
  }

  if (
    uploadPlan.parityVerified !== true ||
    (Array.isArray(uploadPlan.parityMismatches) && uploadPlan.parityMismatches.length > 0)
  ) {
    throw new Error(
      `Refusing --upload: bundle digest parity is not verified (parityVerified=${uploadPlan.parityVerified}, mismatches=${uploadPlan.parityMismatches?.length ?? 0})`,
    );
  }

  if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) {
    throw new Error(
      'Cannot run --upload without CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID environment variables',
    );
  }

  const commands = [];
  for (const obj of uploadPlan.objects) {
    const args = buildArgs(obj);
    execFileFn('wrangler', args, { stdio: 'inherit', env });
    commands.push(['wrangler', ...args]);
  }
  return {
    dryRun: false,
    uploadedCount: commands.length,
    plannedCount: uploadPlan.objects.length,
    commands,
  };
}

// -------------------------------------------------------------------------------------------------
// CLI Entrypoint
// -------------------------------------------------------------------------------------------------

const BOOLEAN_CLI_FLAGS = new Set([
  'upload',
  'keygen',
  'force',
  'strict-parity',
  'metadata-only',
  'allow-missing-bundles',
]);

function parseArgs(argv) {
  const opts = {};
  const revoked = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    if (BOOLEAN_CLI_FLAGS.has(key)) {
      opts[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      if (key === 'revoked') {
        for (const item of next.split(',').map((s) => s.trim()).filter(Boolean)) {
          revoked.push(item);
        }
      } else {
        opts[key] = next;
      }
      i += 1;
    } else {
      opts[key] = true;
    }
  }
  if (revoked.length > 0) {
    opts.revoked = revoked;
  }
  return opts;
}

function resolveCliKeyset(opts) {
  const upload = Boolean(opts.upload);
  const keysDirOpt = typeof opts['keys-dir'] === 'string' ? opts['keys-dir'] : null;

  if (upload) {
    if (opts['metadata-only'] || opts['allow-missing-bundles']) {
      throw new Error(
        'Refusing --upload: --metadata-only and --allow-missing-bundles cannot be combined with production --upload',
      );
    }
    if (opts.seed !== undefined) {
      throw new Error('Refusing --upload: --seed cannot be used with production --upload');
    }
    if (!keysDirOpt) {
      throw new Error(
        'Refusing --upload: --keys-dir is required and must contain a non-deterministic keyset.private.json',
      );
    }
    const resolvedDir = path.resolve(keysDirOpt);
    const privPath = path.join(resolvedDir, 'keyset.private.json');
    if (!pathExistsStrict(resolvedDir)) {
      throw new Error(
        `Refusing --upload: keyset.private.json not found (--keys-dir does not exist: ${resolvedDir})`,
      );
    }
    if (fs.lstatSync(resolvedDir).isSymbolicLink()) {
      throw new Error(
        `Refusing --upload: --keys-dir must not be a symlink: ${resolvedDir}`,
      );
    }
    if (!pathExistsStrict(privPath)) {
      throw new Error(`Refusing --upload: keyset.private.json not found in ${resolvedDir}`);
    }
    if (fs.lstatSync(privPath).isSymbolicLink()) {
      throw new Error(
        `Refusing --upload: keyset.private.json must not be a symlink: ${privPath}`,
      );
    }
    const loaded = JSON.parse(fs.readFileSync(privPath, 'utf8'));
    assertProductionUploadKeyset(loaded, { keysDir: resolvedDir });
    return loaded;
  }

  if (keysDirOpt) {
    const resolvedDir = path.resolve(keysDirOpt);
    const privPath = path.join(resolvedDir, 'keyset.private.json');
    if (fs.existsSync(privPath)) {
      return JSON.parse(fs.readFileSync(privPath, 'utf8'));
    }
  }

  return null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));

    if (opts.keygen) {
      const keysDir = path.resolve(String(opts['keys-dir'] || path.join(REPO_ROOT, '.osi-keys')));
      const seed = typeof opts.seed === 'string' ? opts.seed : null;
      const keyset = generateBundleKeyset({ seed, outDir: keysDir, force: Boolean(opts.force) });
      console.log(
        `[publish-r2-bundles] Generated ${Object.keys(keyset.keys).length} Ed25519 keys (${seed ? 'deterministic' : 'random'}) in ${keysDir}`,
      );
      process.exit(0);
    }

    const outDir = path.resolve(String(opts['out-dir'] || path.join(REPO_ROOT, 'dist', 'r2-bundles')));
    const repoRoot = typeof opts['repo-root'] === 'string' ? path.resolve(opts['repo-root']) : REPO_ROOT;
    const keyset = resolveCliKeyset(opts);

    const res = buildR2BundlesPackage({
      repoRoot,
      outDir,
      keyset,
      seed: typeof opts.seed === 'string' ? opts.seed : 'osi-r2-bundles-dev',
      bucket: typeof opts.bucket === 'string' ? opts.bucket : DEFAULT_R2_BUNDLES_BUCKET,
      stageBundles: !opts['metadata-only'],
      allowMissingBundles: Boolean(opts['allow-missing-bundles']),
      strictParity: Boolean(opts['strict-parity'] || opts.upload),
      nowIso: typeof opts['now-iso'] === 'string' ? opts['now-iso'] : undefined,
      targetsVersion: opts.version ? Number(opts.version) : null,
      revoked: Array.isArray(opts.revoked) ? opts.revoked : [],
    });

    const pub = publishR2Bundles(res.uploadPlan, { upload: Boolean(opts.upload) });
    console.log(
      `[publish-r2-bundles] Packaged ${res.uploadPlan.studioCount} Tier-0 studios + TUF metadata (${pub.plannedCount} R2 objects, parityVerified=${res.uploadPlan.parityVerified}, rootFp=${res.rootFingerprint.slice(0, 12)}, dryRun=${pub.dryRun}) -> ${outDir}`,
    );
  } catch (err) {
    console.error(`[publish-r2-bundles] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
