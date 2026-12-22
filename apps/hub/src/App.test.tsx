import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from './App';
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
});
