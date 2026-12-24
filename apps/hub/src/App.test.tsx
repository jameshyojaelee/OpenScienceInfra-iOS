import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App, { runFromAutoUiResult } from './App';
import type { AutoUiRunResult } from './components/AutoUiRenderer';
import { acceptBlocker, buildReviewRecordV1, metricText } from './lib/runs';
import { STUDIOS } from './lib/studios';
import { FIXTURE_HANDOFF, SEVENTH_STUDIO, fakePlatform, fixtureStudios } from './test/fixtures';

const cardSlugs = () => screen.getAllByTestId('studio-card').map((el) => el.getAttribute('data-slug'));

describe('<App /> studio grid', () => {
  it('renders one card per entry in the generated studios.json', async () => {
    render(<App platform={fakePlatform()} navigate={vi.fn()} />);
    expect(cardSlugs()).toEqual(STUDIOS.map((s) => s.slug));
    for (const s of STUDIOS) {
      const card = screen.getAllByTestId('studio-card').find((el) => el.dataset.slug === s.slug)!;
      expect(within(card).getByText(s.name)).toBeTruthy();
      expect(within(card).getByText(s.tagline)).toBeTruthy();
      if (s.replaces) expect(within(card).getByText(s.replaces)).toBeTruthy();
      expect(within(card).getByText(s.bundled ? 'Bundled' : 'Pending build')).toBeTruthy();
    }
    await screen.findAllByTestId('handoff-item');
  });

  it('renders a 7th studio from data alone, with capability pills', async () => {
    render(<App studios={fixtureStudios()} platform={fakePlatform()} navigate={vi.fn()} />);
    expect(cardSlugs()).toContain(SEVENTH_STUDIO.slug);
    const card = screen.getAllByTestId('studio-card').find((el) => el.dataset.slug === SEVENTH_STUDIO.slug)!;
    expect(within(card).getByText('Camera')).toBeTruthy();
    expect(within(card).queryByText('Apple Pencil')).toBeNull();
    await screen.findAllByTestId('handoff-item');
  });

  it('filters by discipline tab', async () => {
    const studios = fixtureStudios();
    render(<App studios={studios} platform={fakePlatform()} navigate={vi.fn()} />);
    fireEvent.click(screen.getByRole('tab', { name: /Chemistry/ }));
    expect(screen.getByRole('tab', { name: /Chemistry/ }).getAttribute('aria-selected')).toBe('true');
    expect(cardSlugs()).toEqual(studios.filter((s) => s.discipline === 'chemistry').map((s) => s.slug));
    fireEvent.click(screen.getByRole('tab', { name: /Analysis/ }));
    expect(cardSlugs()).toEqual(studios.filter((s) => s.discipline === 'analysis').map((s) => s.slug));
    fireEvent.click(screen.getByRole('tab', { name: /All/ }));
    expect(cardSlugs()).toHaveLength(studios.length);
    await screen.findAllByTestId('handoff-item');
  });

  it('1-tap launch navigates a bundled studio and only shows a notice for a pending one', async () => {
    const navigate = vi.fn();
    const studios = fixtureStudios().map((s) => (s.slug === 'figsmith' ? { ...s, bundled: false } : s));
    render(<App studios={studios} platform={fakePlatform()} navigate={navigate} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open pStash' }));
    expect(navigate).toHaveBeenLastCalledWith('./studios/pstash/index.html');
    fireEvent.click(screen.getByRole('button', { name: 'Open FigSmith' }));
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/FigSmith isn’t bundled/)).toBeTruthy();
  });
});

describe('<App /> handoffs, vault and import', () => {
  it('opens a handoff in its target studio with the handoff id in the URL', async () => {
    const navigate = vi.fn();
    render(<App studios={fixtureStudios()} platform={fakePlatform()} navigate={navigate} />);
    const item = await screen.findByTestId('handoff-item');
    expect(within(item).getByText(FIXTURE_HANDOFF.label)).toBeTruthy();
    fireEvent.click(within(item).getByRole('button', { name: /Open in SigCurve/ }));
    expect(navigate).toHaveBeenCalledWith('./studios/sigcurve/index.html?handoff=h_42');
  });

  it('routes a vault file into its owning studio', async () => {
    const navigate = vi.fn();
    render(<App studios={fixtureStudios()} platform={fakePlatform()} navigate={navigate} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open cells.ome.tif in Pixelogy' }));
    expect(navigate).toHaveBeenCalledWith('./studios/pixelogy/index.html?file=OSI-Vault%2FImaging%2Fcells.ome.tif');
  });

  it('auto-routes a single imported file and lists several for 1-tap opening', async () => {
    const navigate = vi.fn();
    const pickFiles = vi
      .fn()
      .mockResolvedValueOnce([{ path: '/Vault/Chemistry/x.chemz', name: 'x.chemz', extension: 'chemz', sizeBytes: 1 }])
      .mockResolvedValueOnce([
        { path: '/Vault/a.fcs', name: 'a.fcs', extension: 'fcs', sizeBytes: 1 },
        { path: '/Vault/b.weird', name: 'b.weird', extension: 'weird', sizeBytes: 1 },
      ]);
    render(<App studios={fixtureStudios()} platform={fakePlatform({ pickFiles })} navigate={navigate} />);
    await screen.findAllByTestId('handoff-item');

    const importOnce = async () => {
      fireEvent.click(screen.getByRole('button', { name: /Import/ }));
      await act(async () => {
        fireEvent.click(screen.getByRole('menuitem', { name: /Files/ }));
      });
    };

    await importOnce();
    expect(navigate).toHaveBeenLastCalledWith('./studios/bondsmith/index.html?file=%2FVault%2FChemistry%2Fx.chemz');

    await importOnce();
    const items = await screen.findAllByTestId('import-item');
    expect(items).toHaveLength(2);
    expect(within(items[1]!).getByText(/No studio claims this type/)).toBeTruthy();
    fireEvent.click(within(items[0]!).getByRole('button', { name: /Open in FlowCyto/ }));
    expect(navigate).toHaveBeenLastCalledWith('./studios/flowcyto/index.html?file=%2FVault%2Fa.fcs');
  });

  it('wires Strict Offline Mode to setStrictOffline and rolls back on failure', async () => {
    const setStrictOffline = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('denied'));
    render(<App platform={fakePlatform({ setStrictOffline })} navigate={vi.fn()} />);
    const toggle = screen.getByRole('switch', { name: 'Strict Offline Mode' });
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(setStrictOffline).toHaveBeenLastCalledWith(true);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(setStrictOffline).toHaveBeenLastCalledWith(false);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(await screen.findByText(/Couldn’t change Strict Offline Mode/)).toBeTruthy();
  });

  it('falls back to browser-preview sample data when no Tauri bridge exists', async () => {
    render(<App navigate={vi.fn()} />);
    expect(await screen.findByText(/Browser preview · sample vault/)).toBeTruthy();
    expect((await screen.findAllByTestId('handoff-item')).length).toBeGreaterThan(0);
    expect((await screen.findAllByTestId('vault-file')).length).toBeGreaterThan(0);
  });

  it('shows an error state (not mock data) when a native call fails', async () => {
    const vaultList = vi.fn().mockRejectedValue(new Error('io'));
    render(<App platform={fakePlatform({ vaultList })} navigate={vi.fn()} />);
    expect(await screen.findByText('Couldn’t list the shared vault.')).toBeTruthy();
    expect(screen.queryAllByTestId('vault-file')).toHaveLength(0);
  });

  it('launches multi-file same-studio batch via osi-refs.json Run ID instead of collapsing to 1 file', async () => {
    const navigate = vi.fn();
    const vaultWriteBytes = vi.fn().mockResolvedValue({
      path: 'OSI-Vault/Handoff/Runs/run_test/osi-refs.json',
      name: 'osi-refs.json',
      extension: 'json',
      sizeBytes: 256,
    });
    const pickFiles = vi.fn().mockResolvedValue([
      { path: 'OSI-Vault/Cytometry/A/Tube_001.fcs', name: 'Tube_001.fcs', extension: 'fcs', sizeBytes: 10 },
      { path: 'OSI-Vault/Cytometry/B/Tube_001.fcs', name: 'Tube_001.fcs', extension: 'fcs', sizeBytes: 20 },
    ]);
    render(
      <App
        studios={fixtureStudios()}
        platform={fakePlatform({ pickFiles, vaultWriteBytes })}
        navigate={navigate}
      />,
    );
    await screen.findAllByTestId('handoff-item');

    fireEvent.click(screen.getByRole('button', { name: /Import/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: /Files/ }));
    });

    const batchBtn = await screen.findByTestId('open-batch-btn');
    expect(batchBtn.textContent).toContain('Open all 2 files as batch in FlowCyto');
    await act(async () => {
      fireEvent.click(batchBtn);
    });

    expect(vaultWriteBytes).toHaveBeenCalledTimes(1);
    const [studioArg, relNameArg, b64Arg] = vaultWriteBytes.mock.calls[0]!;
    expect(studioArg).toBe('handoff');
    expect(relNameArg).toMatch(/^Runs\/run_[0-9]+_[a-z0-9]+\/osi-refs\.json$/);
    const parsed = JSON.parse(atob(b64Arg));
    expect(parsed.schema).toBe('osi.refs/1');
    expect(parsed.files).toHaveLength(2);
    expect(navigate).toHaveBeenLastCalledWith(expect.stringMatching(/^\.\/studios\/flowcyto\/index\.html\?run=run_/));
  });
});

describe('<App /> r2-lazy studio launching', () => {
  const R2 = 'https://bundles.openscienceinfra.com';
  /** What `sync-studios.mjs --r2-decoupled` writes. */
  const lazyStudios = () =>
    fixtureStudios().map((s) =>
      s.slug === SEVENTH_STUDIO.slug
        ? s
        : { ...s, deliveryMode: 'r2-lazy' as const, entry: `${R2}/${s.slug}/${s.version}/index.html` },
    );
  const answerWith = (status: number) => {
    const fetchFn = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status }));
    vi.stubGlobal('fetch', fetchFn);
    return fetchFn;
  };
  afterEach(() => vi.unstubAllGlobals());

  it('opens the R2 bundle when R2 answers, and never puts local handoff/file params in the remote URL', async () => {
    const fetchFn = answerWith(200);
    const navigate = vi.fn();
    render(<App studios={lazyStudios()} platform={fakePlatform()} navigate={navigate} />);
    const item = await screen.findByTestId('handoff-item');
    fireEvent.click(within(item).getByRole('button', { name: /Open in SigCurve/ }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(`${R2}/sigcurve/0.3.2/index.html`));
    expect(navigate.mock.calls[0]?.[0]).not.toContain('handoff=');
    expect(fetchFn).toHaveBeenCalledWith(`${R2}/sigcurve/0.3.2/index.html`, expect.objectContaining({ method: 'HEAD' }));
  });

  it('blocks remote r2-lazy launches and makes zero network requests when Strict Offline Mode is enabled', async () => {
    const fetchFn = answerWith(200);
    const navigate = vi.fn();
    const pickFiles = vi.fn().mockResolvedValueOnce([
      {
        path: 'OSI-Vault/Imaging/JaneDoe_MRN0012345.svs',
        name: 'JaneDoe_MRN0012345.svs',
        extension: 'svs',
        sizeBytes: 4096,
      },
    ]);
    const getSystemInfo = vi.fn(async () => ({
      deviceClass: 'desktop' as const,
      osVersion: 'linux',
      memoryTierMb: 8192,
      safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      vaultRoot: 'OSI-Vault',
      strictOffline: true,
      applePencilSupported: false,
    }));
    render(
      <App
        studios={lazyStudios()}
        platform={fakePlatform({ getSystemInfo, pickFiles })}
        navigate={navigate}
      />,
    );
    const toggle = screen.getByRole('switch', { name: 'Strict Offline Mode' });
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));

    fireEvent.click(screen.getByRole('button', { name: /Import/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: /Files/ }));
    });

    expect(await screen.findByText(/Strict Offline Mode blocked loading Pixelogy/i)).toBeTruthy();
    expect(navigate).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    ['answers 503', () => answerWith(503)],
    ['is unreachable', () => vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))))],
  ])('opens the GitHub Pages copy when R2 %s', async (_name, stub) => {
    stub();
    const navigate = vi.fn();
    render(<App studios={lazyStudios()} platform={fakePlatform()} navigate={navigate} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open pStash' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith('https://jameshyojaelee.github.io/pStash/'));
  });

  it('probes nothing for a studio that is bundled locally', async () => {
    const fetchFn = answerWith(200);
    const navigate = vi.fn();
    render(<App studios={lazyStudios()} platform={fakePlatform()} navigate={navigate} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open SpectroLab' }));
    expect(navigate).toHaveBeenCalledExactlyOnceWith('./studios/spectrolab/index.html');
    expect(fetchFn).not.toHaveBeenCalled();
    await screen.findAllByTestId('handoff-item');
  });

  it('launches from the Store with the same fallback, also for a studio the Hub does not list', async () => {
    answerWith(503);
    const navigate = vi.fn();
    const studios = lazyStudios().filter((s) => s.slug !== 'figsmith');
    render(<App studios={studios} platform={fakePlatform()} navigate={navigate} />);
    fireEvent.click(screen.getByTestId('nav-store'));
    for (const [slug, url] of [
      ['sigcurve', 'https://jameshyojaelee.github.io/SigCurve/'],
      ['figsmith', 'https://jameshyojaelee.github.io/FigSmith/'],
    ]) {
      fireEvent.click(await screen.findByTestId(`store-launch-web-${slug}`));
      await waitFor(() => expect(navigate).toHaveBeenLastCalledWith(url));
    }
  });
});

describe('runFromAutoUiResult', () => {
  const result = (items: AutoUiRunResult['contactSheetItems'], over: Partial<AutoUiRunResult> = {}): AutoUiRunResult => ({
    packId: 'lab-skills',
    capabilityId: 'gel-quant',
    status: 'ok',
    privacyMode: 'summary_only',
    summary: '',
    table: { columns: [], rows: [] },
    figure: { title: '', palette: 'okabe-ito', series: [] },
    contactSheetItems: items,
    ...over,
  });
  const base = { status: 'pass' as const, color: '#0072B2' };

  it('uses explicit numbers only, and keeps text without inventing a value', () => {
    const run = runFromAutoUiResult(
      result([
        { ...base, id: 'a', label: 'Slope', metric: 'from 5 points', numericValue: -3.32, unit: 'Cq' },
        { ...base, id: 'b', label: 'Zero', metric: '', numericValue: 0 },
        { ...base, id: 'c', label: 'Melt', metric: '1 of 24 wells has two peaks' },
        { ...base, id: 'd', label: 'Bad', metric: 'n/a', numericValue: Number.NaN },
      ]),
    );
    expect(run.items.map((i) => i.metrics[0]!.value)).toEqual([-3.32, 0, null, null]);
    expect(run.items.map((i) => metricText(i, i.metrics[0]!))).toEqual(['-3.32 Cq', '0', '1 of 24 wells has two peaks', 'n/a']);
    expect(run.items.every((i) => i.sizeBytes === 0 && i.sha256 === null)).toBe(true);
  });

  it('withholds lengths without a scale, and does not call a tool flag a low event count', () => {
    const run = runFromAutoUiResult(
      result(
        [
          { ...base, id: 'lane.1', label: 'Lane', metric: '', numericValue: 12, unit: 'µm', status: 'refused' },
          { ...base, id: 'lane.2', label: 'Lane', metric: 'smeared', status: 'flag' },
        ],
        { calibration: { status: 'refused', um_per_px: null } },
      ),
    );
    expect(metricText(run.items[0]!, run.items[0]!.metrics[0]!)).toBe('Withheld (no scale)');
    expect(run.items.map((i) => i.flags[0]!.code)).toEqual(['uncalibrated_scale', 'flagged_by_tool']);
    // The tool's IDs have dots. A review must still be possible.
    for (const { artifactId } of run.items) {
      expect(() => buildReviewRecordV1({ artifactId, decision: 'approved', blindedAtReview: true })).not.toThrow();
    }
    expect(acceptBlocker(run, run.items[1]!)).toBeNull();
  });
});

describe('<App /> desktop isolated studio window launcher', () => {
  afterEach(() => {
    delete window.__OSI_HOST__;
    delete window.__TAURI_INTERNALS__;
  });

  function stubDesktopHost() {
    const invoke = vi.fn(async () => ({
      appId: 'pstash',
      version: 'bundled',
      label: 'studio-pstash',
      url: 'tauri://localhost/studios/pstash/index.html',
      profileDir: '/tmp/.osi/profiles/pstash',
      withGlobalTauri: false,
      strictOffline: false,
      reused: false,
    }));
    window.__OSI_HOST__ = {
      schemaVersion: 2,
      hostVersion: '0.1.0',
      platform: 'macos',
      studioSlug: 'hub',
      vaultRoot: 'OSI-Vault',
      safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      applePencilConnected: false,
      capabilities: {
        isolatedWindow: true,
        nativeSidecars: true,
        uvPython: true,
        r2LazyBundles: false,
        strictOfflineEnforced: false,
        customProtocol: 'osiapp',
      },
      returnToHub: () => {},
      openStudio: async () => {},
    };
    window.__TAURI_INTERNALS__ = {
      invoke: invoke as unknown as <T = unknown>(
        cmd: string,
        args?: Record<string, unknown>,
      ) => Promise<T>,
    };
    return invoke;
  }

  it('calls osi_host_open_studio_window instead of navigating main to /studios/<slug>/', async () => {
    const invoke = stubDesktopHost();
    const navigate = vi.fn();
    render(<App studios={fixtureStudios()} platform={fakePlatform()} navigate={navigate} />);

    // 1. Clicking a bundled studio card opens an isolated window instead of navigating `main`.
    fireEvent.click(screen.getByRole('button', { name: 'Open pStash' }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('osi_host_open_studio_window', {
        slug: 'pstash',
        appId: 'pstash',
      }),
    );
    expect(navigate).not.toHaveBeenCalled();

    // 2. Opening a handoff forwards handoffId to `osi_host_open_studio_window`, never `navigate`.
    const item = await screen.findByTestId('handoff-item');
    fireEvent.click(within(item).getByRole('button', { name: /Open in SigCurve/ }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('osi_host_open_studio_window', {
        slug: 'sigcurve',
        appId: 'sigcurve',
        handoffId: 'h_42',
      }),
    );
    expect(navigate).not.toHaveBeenCalled();

    // 3. Opening a vault file forwards filePath to `osi_host_open_studio_window`, never `navigate`.
    fireEvent.click(await screen.findByRole('button', { name: 'Open cells.ome.tif in Pixelogy' }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('osi_host_open_studio_window', {
        slug: 'pixelogy',
        appId: 'pixelogy',
        filePath: 'OSI-Vault/Imaging/cells.ome.tif',
      }),
    );
    expect(navigate).not.toHaveBeenCalled();
  });
});
