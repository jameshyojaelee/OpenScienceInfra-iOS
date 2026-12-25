import { describe, expect, it, vi } from 'vitest';
import publicRegistry from '../../public/registry.json';
import {
  DEFAULT_R2_REGISTRY,
  SIG_PLACEHOLDER_128,
  buildDesktopDeepLink,
  computeSha256Hex,
  diffAppPermissions,
  getAppAccentHex,
  getAppRuntimeLane,
  loadVerifiedRegistry,
  probeAndResolveStudioBundleUrl,
  resolveStudioBundleUrl,
  verifyBundleSha256,
  verifyPlatformEntrySha256,
  verifyRegistryCatalog,
  verifySignedRegistry,
  type RegistryV2,
} from './registryLoader';
import { canonicalJson } from './runs';

describe('registryLoader (Web PWA R2 Decoupling & Registry v2 Verifier)', () => {
  it('ships DEFAULT_R2_REGISTRY covering all 7 Tier-0 Web/WASM apps, Tier-1 sidecar, and Tier-2 Auto-UI packs', () => {
    const ids = DEFAULT_R2_REGISTRY.apps.map((a) => a.id);
    for (const requiredId of [
      'sigcurve',
      'pstash',
      'flowcyto',
      'pixelogy',
      'bondsmith',
      'figsmith',
      'cytocount',
      'lab-skills',
    ]) {
      expect(ids).toContain(requiredId);
    }

    const sigcurve = DEFAULT_R2_REGISTRY.apps.find((a) => a.id === 'sigcurve')!;
    expect(sigcurve.runtime).toBe('web-wasm');
    expect(sigcurve.tags).toContain('zero-rust');
    expect(getAppRuntimeLane(sigcurve)).toBe('tier-0');

    const cyto = DEFAULT_R2_REGISTRY.apps.find((a) => a.id === 'cytocount')!;
    expect(cyto.tags).toContain('external-reference');
    expect(resolveStudioBundleUrl(cyto).externalReference).toBe(true);
    expect(getAppAccentHex(cyto)).toBe('#34d399');
    expect(DEFAULT_R2_REGISTRY).toEqual(publicRegistry);

    const labSkills = DEFAULT_R2_REGISTRY.apps.find((a) => a.id === 'lab-skills')!;
    expect(labSkills.version).toBe('0.1.0');
    expect(labSkills.runtime).toBe('uv-python');
    expect(getAppRuntimeLane(labSkills)).toBe('tier-2');
  });

  it('resolves lazy Tier-0 R2 CDN URLs with automatic GitHub Pages fallback and desktop deep link', async () => {
    const primary = resolveStudioBundleUrl('sigcurve', {
      filePath: '~/OSI-Vault/Stats/dose.csv',
      runId: 'run-42',
    });
    expect(primary.source).toBe('r2');
    expect(primary.url).toBe('https://bundles.openscienceinfra.com/sigcurve/0.3.2/index.html');
    expect(primary.githubFallbackUrl).toBe('https://jameshyojaelee.github.io/SigCurve/');
    expect(primary.desktopDeepLink).toBe(
      'openscienceinfra://open?studio=sigcurve&filePath=%7E%2FOSI-Vault%2FStats%2Fdose.csv&runId=run-42',
    );

    const fallback = resolveStudioBundleUrl('sigcurve', { r2Reachable: false });
    expect(fallback.source).toBe('github-pages');
    expect(fallback.url).toBe('https://jameshyojaelee.github.io/SigCurve/');

    const unconfigured = resolveStudioBundleUrl('pstash', { r2Configured: false });
    expect(unconfigured.source).toBe('github-pages');
    expect(unconfigured.url).toBe('https://jameshyojaelee.github.io/pStash/');

    const failingFetch = vi.fn(async () => new Response(null, { status: 503 }));
    const probed = await probeAndResolveStudioBundleUrl('figsmith', { fetchFn: failingFetch });
    expect(probed.source).toBe('github-pages');
    expect(probed.url).toBe('https://jameshyojaelee.github.io/FigSmith/');

    const okFetch = vi.fn(async () => new Response(null, { status: 200 }));
    expect((await probeAndResolveStudioBundleUrl('figsmith', { fetchFn: okFetch })).source).toBe('r2');

    // A probe that never answers must not block the launch.
    const hangingFetch = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    ) as unknown as typeof fetch;
    const timedOut = await probeAndResolveStudioBundleUrl('figsmith', { fetchFn: hangingFetch, timeoutMs: 5 });
    expect(timedOut.source).toBe('github-pages');
  });

  it('builds valid openscienceinfra://open desktop deep links and rejects invalid slugs', () => {
    expect(
      buildDesktopDeepLink('pixelogy', {
        filePath: '~/OSI-Vault/Imaging/blot.tif',
        handoffId: 'hoff-9',
        runId: 'run-1',
      }),
    ).toBe(
      'openscienceinfra://open?studio=pixelogy&filePath=%7E%2FOSI-Vault%2FImaging%2Fblot.tif&handoffId=hoff-9&runId=run-1',
    );
    expect(() => buildDesktopDeepLink('../bad')).toThrow(/Invalid studio slug/);
  });

  it('verifies valid registry.v2 catalogs and rejects expired, rollback, invalid schema, and revoked apps', () => {
    const valid = verifyRegistryCatalog(DEFAULT_R2_REGISTRY, {
      nowIso: '2026-12-23T12:00:00Z',
      storedTargetsVersion: 2,
    });
    expect(valid.ok).toBe(true);
    expect(valid.targetsVersion).toBe(2);

    const wrongSchema = verifyRegistryCatalog({ ...DEFAULT_R2_REGISTRY, schemaVersion: 'registry.v1' });
    expect(wrongSchema.ok).toBe(false);
    expect(wrongSchema.code).toBe('INVALID_SCHEMA');

    const expired = verifyRegistryCatalog(DEFAULT_R2_REGISTRY, {
      nowIso: '2028-01-01T00:00:00Z',
    });
    expect(expired.ok).toBe(false);
    expect(expired.code).toBe('REGISTRY_EXPIRED');

    const rollback = verifyRegistryCatalog(DEFAULT_R2_REGISTRY, {
      nowIso: '2026-12-23T12:00:00Z',
      storedTargetsVersion: 5,
    });
    expect(rollback.ok).toBe(false);
    expect(rollback.code).toBe('ROLLBACK_REJECTED');

    const revokedCatalog: RegistryV2 = {
      ...DEFAULT_R2_REGISTRY,
      apps: DEFAULT_R2_REGISTRY.apps.map((a) =>
        a.id === 'pstash' ? { ...a, revoked: true } : a,
      ),
    };
    const revokedCheck = verifyRegistryCatalog(revokedCatalog, {
      nowIso: '2026-12-23T12:00:00Z',
    });
    expect(revokedCheck.ok).toBe(false);
    expect(revokedCheck.code).toBe('APP_REVOKED');
    expect(revokedCheck.revokedAppIds).toEqual(['pstash']);
  });

  it('verifies bundle SHA-256 digests and rejects tampered bytes with HASH_MISMATCH', async () => {
    // Known NIST SHA-256 vector for "abc"
    const expectedAbc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    const digest = await computeSha256Hex('abc');
    expect(digest).toBe(expectedAbc);

    const ok = await verifyBundleSha256('abc', expectedAbc);
    expect(ok.ok).toBe(true);
    expect(ok.computedSha256).toBe(expectedAbc);

    const bad = await verifyBundleSha256('tampered-bundle-bytes', expectedAbc);
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe('HASH_MISMATCH');
  });

  it('detects every permission escalation and privacy floor relaxation in diffAppPermissions', () => {
    const installed = {
      vaultRead: ['Stats/**'],
      vaultWrite: ['Figures/**'],
      networkAllowlist: [],
      subprocess: false,
      privacyFloor: 'strict_offline' as const,
    };

    // No escalation
    const clean = diffAppPermissions(installed, { ...installed });
    expect(clean.escalated).toBe(false);
    expect(clean.requiresReconsent).toBe(false);
    expect(clean.reasons).toEqual([]);

    // Full escalation across all 5 dimensions
    const escalated = diffAppPermissions(installed, {
      vaultRead: ['Stats/**', 'Raw/**'],
      vaultWrite: ['Figures/**', 'Handoff/**'],
      networkAllowlist: ['api.example.org'],
      subprocess: true,
      privacyFloor: 'summary_only',
    });
    expect(escalated.escalated).toBe(true);
    expect(escalated.requiresReconsent).toBe(true);
    expect(escalated.addedVaultRead).toEqual(['Raw/**']);
    expect(escalated.addedVaultWrite).toEqual(['Handoff/**']);
    expect(escalated.addedNetworkAllowlist).toEqual(['api.example.org']);
    expect(escalated.subprocessEscalated).toBe(true);
    expect(escalated.privacyFloorRelaxed).toBe(true);
    expect(escalated.reasons.length).toBe(5);
  });
});

const NOW = '2026-12-23T12:00:00Z';
const hex = (bytes: ArrayBuffer | Uint8Array) =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');

const withSignature = (keyId: string, sigHex: string, base: RegistryV2 = DEFAULT_R2_REGISTRY): RegistryV2 => ({
  ...base,
  signing: { ...base.signing, signatures: [{ keyId, sigHex }] },
});

/** Sign a catalog with a fresh key, the way the release tooling has to. */
async function signed(base: RegistryV2 = DEFAULT_R2_REGISTRY, keyId = 'test-key') {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const { targetsVersion, expiresIso } = base.signing;
  const bytes = new TextEncoder().encode(canonicalJson({ targetsVersion, expiresIso, apps: base.apps }));
  const signature = await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, bytes);
  return {
    registry: withSignature(keyId, hex(signature), base),
    trustedKeys: { [keyId]: hex(await crypto.subtle.exportKey('raw', pair.publicKey)) },
  };
}

/** Signed and serialized by the Rust host code (`osi-core`), with its `trusted_keys.json`. */
const RUST_REGISTRY = '{"apps":[{"description":"SigCurve","discipline":"analysis","engineOwner":"sigcurve","id":"sigcurve","manifestSha256":"afeabc1e394b7adf61aa285aac0afd90f81240bcaf84e05891fea477a792ad11","minHostVersion":"0.1.0","platforms":{"linux-x86_64":{"sha256":"fd6de320fe3623a76dbaefcc2213c05ce47fe5ac6308ea9ba3bc6ba98085e97b","sizeBytes":9216,"url":"https://example.invalid/bundle.tar"}},"runtime":"mcp-stdio","tags":[],"tier":"A","toolManifestSha256":"9f5c3abc42d71bf5f52d9edf663132f61e4565089d05e1b9f1c8115637e2dac4","version":"0.4.0"}],"generatedAtIso":"2026-12-23T00:00:00Z","schemaVersion":"registry.v2","signing":{"expiresIso":"2099-01-01T00:00:00Z","signatures":[{"keyId":"lab","sigHex":"3dffa09a3ec4c12e7b05da3ed49c825358f436377e80488e7ab60393f5e59a790d60c38ff2020caca0ffc9b23b89ee465edec2dfc8408e5eb199bb7701621f03"}],"targetsVersion":2}}';
const RUST_TRUSTED_KEYS = {"lab": [234, 74, 108, 99, 226, 156, 82, 10, 190, 245, 80, 123, 19, 46, 197, 249, 149, 71, 118, 174, 190, 190, 123, 146, 66, 30, 234, 105, 20, 70, 210, 44]};

describe('registry signatures', () => {
  it('accepts a real Ed25519 signature by a trusted key, and nothing that was changed after signing', async () => {
    const { registry, trustedKeys } = await signed();
    expect(await verifySignedRegistry(registry, { nowIso: NOW, trustedKeys })).toEqual({
      ok: true,
      targetsVersion: 2,
      signatureStatus: 'verified',
    });

    const tampered: RegistryV2[] = [
      { ...registry, apps: registry.apps.map((a, i) => (i === 0 ? { ...a, version: '9.9.9' } : a)) },
      { ...registry, signing: { ...registry.signing, targetsVersion: 3 } },
      { ...registry, signing: { ...registry.signing, expiresIso: '2099-01-01T00:00:00Z' } },
    ];
    for (const catalog of tampered) {
      expect(await verifySignedRegistry(catalog, { nowIso: NOW, trustedKeys })).toMatchObject({
        ok: false,
        code: 'INVALID_SIGNATURE',
        signatureStatus: 'invalid',
      });
    }
  });

  it('verifies a registry that the Rust host signed, with the key format the host stores', async () => {
    const registry = JSON.parse(RUST_REGISTRY) as RegistryV2;
    const options = {
      nowIso: NOW,
      trustedKeys: RUST_TRUSTED_KEYS,
      allowedOrigins: ['https://example.invalid'],
    };
    expect(await verifySignedRegistry(registry, options)).toMatchObject({ ok: true, signatureStatus: 'verified' });
    registry.apps[0]!.minHostVersion = '0.0.1';
    expect(await verifySignedRegistry(registry, options)).toMatchObject({ ok: false, code: 'INVALID_SIGNATURE' });
  });

  it('Loop 11 P0-5: enforces 2-of-3 Ed25519 signature threshold (distinct keyId & key bytes), allowlisted HTTPS origins, hostVersion, and entrySha256 verification', async () => {
    // Generate 3 distinct Ed25519 keypairs
    const makePair = async () =>
      (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const [k1, k2, k3] = await Promise.all([makePair(), makePair(), makePair()]);
    const [pub1, pub2, pub3] = await Promise.all(
      [k1, k2, k3].map(async (k) => hex(await crypto.subtle.exportKey('raw', k.publicKey))),
    );
    const trustedKeys = { 'key-1': pub1, 'key-2': pub2, 'key-3': pub3 };
    const { targetsVersion, expiresIso } = DEFAULT_R2_REGISTRY.signing;
    const signedBytes = new TextEncoder().encode(
      canonicalJson({ targetsVersion, expiresIso, apps: DEFAULT_R2_REGISTRY.apps }),
    );
    const sig1 = hex(await crypto.subtle.sign({ name: 'Ed25519' }, k1.privateKey, signedBytes));
    const sig2 = hex(await crypto.subtle.sign({ name: 'Ed25519' }, k2.privateKey, signedBytes));
    const forgedSig = 'a'.repeat(128);

    // 1 valid + 1 forged signature MUST fail 2-of-3 threshold!
    const oneValidOneForged: RegistryV2 = {
      ...DEFAULT_R2_REGISTRY,
      signing: {
        ...DEFAULT_R2_REGISTRY.signing,
        signatures: [
          { keyId: 'key-1', sigHex: sig1 },
          { keyId: 'key-2', sigHex: forgedSig },
        ],
      },
    };
    expect(await verifySignedRegistry(oneValidOneForged, { nowIso: NOW, trustedKeys })).toMatchObject({
      ok: false,
      code: 'INVALID_SIGNATURE',
      signatureStatus: 'invalid',
    });

    // Replaying the same keyId twice MUST fail 2-of-3 threshold!
    const replaySameKey: RegistryV2 = {
      ...DEFAULT_R2_REGISTRY,
      signing: {
        ...DEFAULT_R2_REGISTRY.signing,
        signatures: [
          { keyId: 'key-1', sigHex: sig1 },
          { keyId: 'key-1', sigHex: sig1 },
        ],
      },
    };
    expect(await verifySignedRegistry(replaySameKey, { nowIso: NOW, trustedKeys })).toMatchObject({
      ok: false,
      code: 'INVALID_SIGNATURE',
    });

    // Two aliases pointing to identical public key bytes MUST NOT satisfy threshold=2!
    const aliasedTrustedKeys = { 'alias-a': pub1, 'alias-b': pub1 };
    const aliasedCatalog: RegistryV2 = {
      ...DEFAULT_R2_REGISTRY,
      signing: {
        ...DEFAULT_R2_REGISTRY.signing,
        signatures: [
          { keyId: 'alias-a', sigHex: sig1 },
          { keyId: 'alias-b', sigHex: sig1 },
        ],
      },
    };
    expect(
      await verifySignedRegistry(aliasedCatalog, { nowIso: NOW, trustedKeys: aliasedTrustedKeys, threshold: 2 }),
    ).toMatchObject({
      ok: false,
      code: 'INVALID_SIGNATURE',
    });

    // 2 distinct valid trusted signatures PASS 2-of-3 threshold!
    const twoValid: RegistryV2 = {
      ...DEFAULT_R2_REGISTRY,
      signing: {
        ...DEFAULT_R2_REGISTRY.signing,
        signatures: [
          { keyId: 'key-1', sigHex: sig1 },
          { keyId: 'key-2', sigHex: sig2 },
        ],
      },
    };
    expect(await verifySignedRegistry(twoValid, { nowIso: NOW, trustedKeys })).toMatchObject({
      ok: true,
      signatureStatus: 'verified',
    });

    // verifyRegistryCatalog rejects untrusted attacker.invalid URL by default
    const attackerCatalog: RegistryV2 = {
      ...DEFAULT_R2_REGISTRY,
      apps: DEFAULT_R2_REGISTRY.apps.map((a, idx) =>
        idx === 0
          ? {
              ...a,
              platforms: {
                'web-r2': {
                  url: 'https://attacker.invalid/sigcurve/index.html',
                  sizeBytes: 123,
                  sha256: 'b'.repeat(64),
                },
              },
            }
          : a,
      ),
    };
    expect(verifyRegistryCatalog(attackerCatalog, { nowIso: NOW })).toMatchObject({
      ok: false,
      code: 'INVALID_SCHEMA',
      signatureStatus: 'invalid',
    });

    // hostVersion enforcement: public/registry.json passes on 0.1.0, future minHostVersion is refused
    expect(verifyRegistryCatalog(DEFAULT_R2_REGISTRY, { nowIso: NOW, hostVersion: '0.1.0' }).ok).toBe(true);
    const futureHostCatalog: RegistryV2 = {
      ...DEFAULT_R2_REGISTRY,
      apps: DEFAULT_R2_REGISTRY.apps.map((a, idx) => (idx === 0 ? { ...a, minHostVersion: '0.9.0' } : a)),
    };
    expect(verifyRegistryCatalog(futureHostCatalog, { nowIso: NOW, hostVersion: '0.1.0' })).toMatchObject({
      ok: false,
      code: 'HOST_VERSION_UNSUPPORTED',
    });

    // verifyPlatformEntrySha256 separates HTML entry digest from directory digest
    const htmlBytes = '<!doctype html><title>sigcurve</title>';
    const htmlSha = await computeSha256Hex(htmlBytes);
    const dirSha = 'c'.repeat(64);
    expect(
      (
        await verifyPlatformEntrySha256(htmlBytes, {
          url: 'https://bundles.openscienceinfra.com/sigcurve/0.3.2/index.html',
          sha256: dirSha,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await verifyPlatformEntrySha256(htmlBytes, {
          url: 'https://bundles.openscienceinfra.com/sigcurve/0.3.2/index.html',
          sha256: dirSha,
          entrySha256: htmlSha,
        })
      ).ok,
    ).toBe(true);
  });

  it('rejects placeholder, all-zero and unknown-key signatures under requireSignature, and marks them unverified_preview otherwise', async () => {
    const real = await signed();
    const known = Object.keys(real.trustedKeys)[0]!;
    const cases: Array<[string, RegistryV2]> = [
      ['placeholder in the bundled default', DEFAULT_R2_REGISTRY],
      ['placeholder under a trusted key ID', withSignature(known, SIG_PLACEHOLDER_128)],
      ['all zero', withSignature(known, '0'.repeat(128))],
      ['unknown key', withSignature('someone-else', real.registry.signing.signatures[0]!.sigHex)],
      ['prototype name as key ID', withSignature('__proto__', 'ab'.repeat(64))],
    ];
    for (const [name, catalog] of cases) {
      for (const options of [
        { requireSignature: true },
        { requireSignature: true, trustedKeys: real.trustedKeys },
        { trustedKeys: real.trustedKeys },
      ]) {
        const strict = await verifySignedRegistry(catalog, { nowIso: NOW, ...options });
        expect(strict, name).toMatchObject({ ok: false, code: 'INVALID_SIGNATURE', signatureStatus: 'invalid' });
      }
      expect(await verifySignedRegistry(catalog, { nowIso: NOW }), name).toMatchObject({
        ok: true,
        signatureStatus: 'unverified_preview',
      });
      expect(verifyRegistryCatalog(catalog, { nowIso: NOW }).signatureStatus, name).toBe('unverified_preview');
    }
  });

  it('fails closed when a required signature cannot be checked at all', async () => {
    const { registry, trustedKeys } = await signed();
    // No trusted keys configured: even a well-signed catalog has nobody to vouch for it.
    expect(await verifySignedRegistry(registry, { nowIso: NOW, requireSignature: true })).toMatchObject({
      ok: false,
      code: 'INVALID_SIGNATURE',
    });
    // Unusable key material.
    expect(
      await verifySignedRegistry(registry, { nowIso: NOW, trustedKeys: { 'test-key': 'not-hex' } }),
    ).toMatchObject({ ok: false, code: 'INVALID_SIGNATURE' });
    // No WebCrypto, as on a plain http:// page.
    vi.stubGlobal('crypto', {});
    try {
      expect(await verifySignedRegistry(registry, { nowIso: NOW, trustedKeys })).toMatchObject({
        ok: false,
        code: 'INVALID_SIGNATURE',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('still refuses expired, rolled-back and revoked catalogs that are properly signed', async () => {
    const { registry, trustedKeys } = await signed({
      ...DEFAULT_R2_REGISTRY,
      apps: DEFAULT_R2_REGISTRY.apps.map((a) => (a.id === 'pstash' ? { ...a, revoked: true } : a)),
    });
    const check = (over: object) => verifySignedRegistry(registry, { nowIso: NOW, trustedKeys, ...over });
    expect(await check({ nowIso: '2030-01-01T00:00:00Z' })).toMatchObject({ ok: false, code: 'REGISTRY_EXPIRED' });
    expect(await check({ storedTargetsVersion: 9 })).toMatchObject({ ok: false, code: 'ROLLBACK_REJECTED' });
    expect(await check({})).toMatchObject({ ok: false, code: 'APP_REVOKED' });
    expect(await check({ targetAppId: 'sigcurve' })).toMatchObject({ ok: true, signatureStatus: 'verified' });
  });
});

describe('loadVerifiedRegistry', () => {
  const respond = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));

  it('loads the shipped registry.json as an unverified preview', async () => {
    const fetchFn = respond(publicRegistry);
    const loaded = await loadVerifiedRegistry('/registry.json', { nowIso: NOW, fetchFn });
    expect(fetchFn).toHaveBeenCalledWith('/registry.json', { cache: 'no-cache' });
    expect(loaded.source).toBe('remote');
    expect(loaded.verification).toMatchObject({ ok: true, signatureStatus: 'unverified_preview' });
  });

  it.each([
    ['offline', vi.fn(async () => Promise.reject(new TypeError('offline')))],
    ['missing', vi.fn(async () => new Response(null, { status: 404 }))],
    ['an HTML fallback page', vi.fn(async () => new Response('<!doctype html>', { status: 200 }))],
  ])('falls back to the bundled catalog when it is %s', async (_name, fetchFn) => {
    const loaded = await loadVerifiedRegistry('/registry.json', { nowIso: NOW, fetchFn });
    expect(loaded).toMatchObject({ source: 'default', verification: { ok: true, signatureStatus: 'unverified_preview' } });
    expect(loaded.registry).toBe(DEFAULT_R2_REGISTRY);
  });

  it('never hands back a catalog that failed, and says why it failed', async () => {
    const bad = [
      [{ ...DEFAULT_R2_REGISTRY, apps: [{ id: 'x' }] }, 'INVALID_SCHEMA'],
      [
        {
          ...DEFAULT_R2_REGISTRY,
          apps: [{ ...DEFAULT_R2_REGISTRY.apps[0], platforms: { 'web-r2': { url: 'javascript:alert(1)', sha256: 'a'.repeat(64) } } }],
        },
        'INVALID_SCHEMA',
      ],
      [null, 'INVALID_SCHEMA'],
    ] as const;
    for (const [body, code] of bad) {
      const loaded = await loadVerifiedRegistry('/registry.json', { nowIso: NOW, fetchFn: respond(body) });
      expect(loaded.registry).toBe(DEFAULT_R2_REGISTRY);
      expect(loaded).toMatchObject({ source: 'default', verification: { ok: false, code, signatureStatus: 'invalid' } });
    }
    const strict = await loadVerifiedRegistry('/registry.json', {
      nowIso: NOW,
      requireSignature: true,
      fetchFn: respond(publicRegistry),
    });
    expect(strict).toMatchObject({ source: 'default', verification: { ok: false, code: 'INVALID_SIGNATURE' } });
  });

  it('bundles a default catalog with the same versions, URLs and hashes as registry.json', () => {
    const essentials = (apps: ReadonlyArray<{ id: string; version: string; platforms: object }>) =>
      apps.map(({ id, version, platforms }) => ({ id, version, platforms }));
    expect(essentials(DEFAULT_R2_REGISTRY.apps)).toEqual(essentials(publicRegistry.apps));
  });

  it('rejects duplicate app IDs, NaN storedTargetsVersion, invalid manifestSha256, and untrusted web bundle origins', async () => {
    const dup = {
      ...DEFAULT_R2_REGISTRY,
      apps: [DEFAULT_R2_REGISTRY.apps[0]!, DEFAULT_R2_REGISTRY.apps[0]!],
    };
    expect(verifyRegistryCatalog(dup, { nowIso: NOW })).toMatchObject({
      ok: false,
      code: 'INVALID_SCHEMA',
    });

    expect(verifyRegistryCatalog(DEFAULT_R2_REGISTRY, { nowIso: NOW, storedTargetsVersion: Number.NaN })).toMatchObject({
      ok: false,
      code: 'ROLLBACK_REJECTED',
    });

    const badManifestSha = {
      ...DEFAULT_R2_REGISTRY,
      apps: [{ ...DEFAULT_R2_REGISTRY.apps[0]!, manifestSha256: 'not-64-hex' }],
    };
    expect(verifyRegistryCatalog(badManifestSha, { nowIso: NOW })).toMatchObject({
      ok: false,
      code: 'INVALID_SCHEMA',
    });

    const evilApp = {
      ...DEFAULT_R2_REGISTRY.apps[0]!,
      platforms: {
        'web-r2': {
          url: 'https://evil.example/sigcurve/index.html',
          sizeBytes: 100,
          sha256: 'a'.repeat(64),
        },
      },
    };
    expect(() => resolveStudioBundleUrl(evilApp)).toThrow(/Untrusted studio bundle origin/);

    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    const offlineLoaded = await loadVerifiedRegistry('/registry.json', {
      nowIso: NOW,
      fetchFn: fetchSpy,
      strictOffline: true,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(offlineLoaded.source).toBe('default');
  });
});
