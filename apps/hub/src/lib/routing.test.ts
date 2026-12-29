import { describe, expect, it, vi } from 'vitest';
import {
  batchManifestRelativeName,
  buildBatchRefsManifest,
  buildStudioLaunchUrl,
  createBatchRunId,
  extensionCandidates,
  LAUNCH_PARAM_FILE,
  LAUNCH_PARAM_HANDOFF,
  LAUNCH_PARAM_RUN,
  normalizeNavigationUrlForRuntime,
  openStudio,
  routeFileToStudio,
} from './routing';
import { STUDIOS } from './studios';
import { SEVENTH_STUDIO, fixtureStudios } from '../test/fixtures';

describe('extension -> studio routing (generated studios.json)', () => {
  it.each([
    ['pUC19-EGFP.dna', 'pstash'],
    ['PBMC_stim.fcs', 'flowcyto'],
    ['HeLa_confocal.ome.tif', 'pixelogy'],
    ['hemocytometer_slide.HEIC', 'pixelogy'],
    ['slide_photo.heif', 'pixelogy'],
    ['scaffold.chemz', 'bondsmith'],
    ['IC50_curve.pzfx', 'sigcurve'],
    ['assay_results.csv', 'sigcurve'],
    ['Fig2_mechanism.figsmith', 'figsmith'],
  ])('%s -> %s', (fileName, slug) => {
    expect(routeFileToStudio(fileName, STUDIOS)?.slug).toBe(slug);
  });

  it('is case-insensitive and accepts full vault paths and folders', () => {
    expect(routeFileToStudio('/var/mobile/OSI-Vault/Imaging/Z_STACK.OME.TIF', STUDIOS)?.slug).toBe('pixelogy');
    expect(routeFileToStudio('OSI-Vault/Cytometry/run1.FCS', STUDIOS)?.slug).toBe('flowcyto');
    expect(routeFileToStudio('OSI-Vault/Chemistry/compound.fid/', STUDIOS)?.slug).toBe('bondsmith');
  });

  it.each([
    ['Run #3.csv', 'sigcurve'],
    ['Ready?.csv', 'sigcurve'],
    ['Series.csv?2.tif', 'pixelogy'],
    ['Series.csv#2.tif', 'pixelogy'],
    ['OSI-Vault/Imaging/Day #3/plot.ome.tif', 'pixelogy'],
    ['https://example.org/series.csv#2.tif', 'sigcurve'],
    ['file:///var/mobile/plot.tif?preview=1#table.csv', 'pixelogy'],
    ['//example.org/series.csv#plot.tif', 'sigcurve'],
    ['https://example.org/series.csv?preview=plot.tif', 'sigcurve'],
  ])('uses the local suffix or URL path for %s', (name, slug) => {
    expect(routeFileToStudio(name, STUDIOS)?.slug).toBe(slug);
  });

  it('returns null for unknown, extension-less, or empty names', () => {
    expect(routeFileToStudio('notes.unknownext', STUDIOS)).toBeNull();
    expect(routeFileToStudio('README', STUDIOS)).toBeNull();
    expect(routeFileToStudio('', STUDIOS)).toBeNull();
  });

  it('tries the longest compound suffix first', () => {
    expect(extensionCandidates('a/b/Cells.OME.TIF')).toEqual(['ome.tif', 'tif']);
    expect(extensionCandidates('plasmid.dna')).toEqual(['dna']);
    // App #7 claims the compound `ome.zarr`; the single `zarr` suffix is unclaimed.
    const studios = fixtureStudios();
    expect(routeFileToStudio('plate.ome.zarr', studios)?.slug).toBe(SEVENTH_STUDIO.slug);
    expect(routeFileToStudio('plate.ome.tif', studios)?.slug).toBe('pixelogy');
  });

  it('routes extensions declared only by a newly added studio (App #7)', () => {
    expect(routeFileToStudio('sample.spc', fixtureStudios())?.slug).toBe('spectrolab');
    expect(routeFileToStudio('sample.spc', STUDIOS)).toBeNull();
  });

  it('first studio in registry order wins an extension conflict', () => {
    const studios = fixtureStudios();
    const greedy = { ...SEVENTH_STUDIO, slug: 'greedy', entry: './studios/greedy/index.html', supportedExtensions: ['dna'] };
    expect(routeFileToStudio('x.dna', [...studios, greedy])?.slug).toBe('pstash');
    expect(routeFileToStudio('x.dna', [greedy, ...studios])?.slug).toBe('greedy');
  });
});

describe('studio launch URL generation', () => {
  const flowcyto = { slug: 'flowcyto', entry: './studios/flowcyto/index.html' };

  it('uses the host-recognised query parameter names', () => {
    expect(LAUNCH_PARAM_FILE).toBe('file');
    expect(LAUNCH_PARAM_HANDOFF).toBe('handoff');
  });

  it('builds a bare relative entry URL with no pending payload', () => {
    expect(buildStudioLaunchUrl(flowcyto)).toBe('./studios/flowcyto/index.html');
  });

  it('encodes a pending file path', () => {
    expect(buildStudioLaunchUrl(flowcyto, { filePath: 'OSI-Vault/Cytometry/run 1&2.fcs' })).toBe(
      './studios/flowcyto/index.html?file=OSI-Vault%2FCytometry%2Frun+1%262.fcs',
    );
  });

  it('encodes a handoff id (and both, handoff first like the host)', () => {
    expect(buildStudioLaunchUrl(flowcyto, { handoffId: 'h_42' })).toBe('./studios/flowcyto/index.html?handoff=h_42');
    const url = buildStudioLaunchUrl(flowcyto, { handoffId: 'h/42', filePath: '/Vault/a.fcs' });
    expect(url).toBe('./studios/flowcyto/index.html?handoff=h%2F42&file=%2FVault%2Fa.fcs');
    const params = new URL(url, 'https://tauri.localhost/index.html').searchParams;
    expect(params.get('handoff')).toBe('h/42');
    expect(params.get('file')).toBe('/Vault/a.fcs');
  });

  it('honours a manifest entry other than index.html', () => {
    expect(buildStudioLaunchUrl({ slug: 'x', entry: './studios/x/app.html' }, { handoffId: 'h1' })).toBe(
      './studios/x/app.html?handoff=h1',
    );
  });

  it('every generated studio resolves to ./studios/<slug>/... or its R2 bundle URL', () => {
    for (const s of STUDIOS) {
      expect(buildStudioLaunchUrl(s)).toMatch(
        new RegExp(`^(?:\\./studios/|https://bundles\\.openscienceinfra\\.com/)${s.slug}/`),
      );
    }
  });

  it('openStudio navigates bundled studios with the handoff URL', () => {
    const navigate = vi.fn();
    const result = openStudio('sigcurve', fixtureStudios(), { handoffId: 'h_42' }, navigate);
    expect(result.status).toBe('launched');
    expect(navigate).toHaveBeenCalledWith('./studios/sigcurve/index.html?handoff=h_42');
  });

  it('openStudio never navigates to a pending (unbundled) studio or an unknown slug', () => {
    const navigate = vi.fn();
    const pending = fixtureStudios().map((s) => (s.slug === 'pstash' ? { ...s, bundled: false } : s));
    expect(openStudio('pstash', pending, { filePath: 'a.dna' }, navigate).status).toBe('pending');
    expect(openStudio('nope', pending, {}, navigate)).toEqual({ status: 'unknown', slug: 'nope' });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('strips /index.html in PWA mode to avoid Cloudflare Pages 308 redirects, while keeping it for native Tauri', () => {
    expect(normalizeNavigationUrlForRuntime('./studios/sigcurve/index.html', false)).toBe('./studios/sigcurve/');
    expect(normalizeNavigationUrlForRuntime('./studios/sigcurve/index.html?handoff=h_1', false)).toBe(
      './studios/sigcurve/?handoff=h_1',
    );
    expect(normalizeNavigationUrlForRuntime('./studios/sigcurve/index.html', true)).toBe(
      './studios/sigcurve/index.html',
    );
    // R2 has no directory index, so a remote bundle URL keeps its file name.
    const remote = 'https://bundles.openscienceinfra.com/sigcurve/0.3.2/index.html?handoff=h_1';
    expect(normalizeNavigationUrlForRuntime(remote, false)).toBe(remote);
  });

  it('builds dot-free multi-file batch run URLs and osi.refs/1 manifests', () => {
    expect(LAUNCH_PARAM_RUN).toBe('run');
    const runId = createBatchRunId();
    expect(runId).toMatch(/^run_[0-9]+_[a-z0-9]+$/);
    expect(runId).not.toContain('.');
    expect(batchManifestRelativeName(runId)).toBe(`Runs/${runId}/osi-refs.json`);

    const url = buildStudioLaunchUrl(flowcyto, { runId });
    expect(url).toBe(`./studios/flowcyto/index.html?run=${runId}`);

    const manifest = buildBatchRefsManifest(runId, 'flowcyto', [
      { path: 'OSI-Vault/Cytometry/FolderA/Tube_001.fcs', name: 'Tube_001.fcs', extension: 'fcs', sizeBytes: 100, sha256: 'a'.repeat(64) },
      { path: 'OSI-Vault/Cytometry/FolderB/Tube_001.fcs', name: 'Tube_001.fcs', extension: 'fcs', sizeBytes: 120, sha256: 'b'.repeat(64) },
    ]);
    expect(manifest.schema).toBe('osi.refs/1');
    expect(manifest.files).toHaveLength(2);
    expect(manifest.files[0]?.path).not.toBe(manifest.files[1]?.path);
  });

  it('never appends local file, handoff, or run query parameters to remote HTTP(S) studio URLs', () => {
    const remoteStudio = {
      slug: 'pixelogy',
      entry: 'https://bundles.openscienceinfra.com/pixelogy/0.2.0/index.html',
    };
    const url = buildStudioLaunchUrl(remoteStudio, {
      filePath: 'OSI-Vault/Imaging/JaneDoe_MRN0012345.svs',
      handoffId: 'h_99',
      runId: 'run_secret',
    });
    expect(url).toBe('https://bundles.openscienceinfra.com/pixelogy/0.2.0/index.html');
    expect(url).not.toContain('JaneDoe');
    expect(url).not.toContain('handoff');
    expect(url).not.toContain('run_secret');
  });
});
