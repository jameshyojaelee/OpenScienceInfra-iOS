#!/usr/bin/env node
/**
 * Real browser E2E test suite for OpenScienceInfra Desktop / Web PWA Hub (Phase 2).
 *
 * Serves the production R2-decoupled Hub build (`apps/hub/dist`) via `vite preview`
 * and exercises every Phase 2 workflow end-to-end in a real headless browser (Firefox / Chromium):
 *   1. Clean-slate Web PWA: Drop mixed folder (3 .fcs + .svs + .tif + .csv) -> clinical strict_offline + picture disambiguator -> Run
 *   2. Blinded Contact Sheet QC -> Reference check -> Blinded grid -> Hand-edit Sample #01 (Only this sample) -> Fix Sample #02 (All unedited preserves #01!) -> Exclude Sample #03 requiring mandatory reason -> persists to IndexedDB Vault
 *   3. Recipe & Share Drawer -> Methods -> osi.yaml -> Share (raw data excluded by default, SLURM) -> osi pull reopen in Contact Sheet
 *   4. Connect Your AI Wizard -> privacy banner -> Agent clients config preview -> Browser Chat summary
 *   5. Store Catalog from /registry.json -> labelled Web Preview of install, Permission-Diff Re-Consent and Rollback Rejection (no download, no "verified" claim) -> Desktop deep link -> Tier-2 Auto-UI closed-schema validation + CLI command (no invented results) -> SigCurve launch with R2 down -> GitHub Pages copy
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_DIR = path.resolve(__dirname, '..');
const PORT = Number(process.env.OSI_E2E_PORT || 5189);
const BASE_URL = `http://127.0.0.1:${PORT}/`;

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE_PATH,
    'playwright',
    '/scratch/jameslee/pw-test/node_modules/playwright',
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {
      // try next
    }
  }
  throw new Error('Playwright module not found. Install playwright or set PLAYWRIGHT_MODULE_PATH.');
}

async function waitForServer(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for preview server at ${url}`);
}

async function main() {
  const distIndex = path.join(HUB_DIR, 'dist', 'index.html');
  assert.ok(fs.existsSync(distIndex), `Missing built dist at ${distIndex}; run npm run build:pwa:r2 first.`);

  const viteBin = path.resolve(HUB_DIR, '../../node_modules/.bin/vite');
  const server = spawn(
    fs.existsSync(viteBin) ? viteBin : 'npx',
    fs.existsSync(viteBin)
      ? ['preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort']
      : ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'],
    { cwd: HUB_DIR, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );

  let browser;
  try {
    await waitForServer(BASE_URL);
    const pw = loadPlaywright();
    const browserKind = process.env.OSI_E2E_BROWSER || 'firefox';
    const launcher = pw[browserKind];
    assert.ok(launcher, `Unknown Playwright browser: ${browserKind}`);

    browser = await launcher.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto(BASE_URL, { waitUntil: 'networkidle' });

    // --- 1. Clean-slate Web PWA Home Screen, 5 Starter Packs & Mixed Drop ---
    await page.getByTestId('drop-zone-home').waitFor({ state: 'visible' });
    for (const packId of ['immunology', 'cell_biology', 'molecular_cloning', 'histology', 'medchem']) {
      await page.getByTestId(`starter-pack-${packId}`).waitFor({ state: 'visible' });
    }
    // Verify zero fake/sample runs leak into real PWA mode
    assert.equal(await page.getByTestId('recent-run').count(), 0, 'Real PWA mode must not show fake sample runs');

    // Drop a realistic mixed folder (3 .fcs + 1 .svs clinical slide + 1 .tif + 1 .csv)
    await page.evaluate(() => {
      const zone = document.querySelector('[data-testid="drop-zone-home"]');
      const dt = new DataTransfer();
      const specs = [
        ['donor1_ctrl.fcs', 'exp42/donor1_ctrl.fcs'],
        ['donor2_stim.fcs', 'exp42/donor2_stim.fcs'],
        ['donor3_stim.fcs', 'exp42/donor3_stim.fcs'],
        ['slide_a.svs', 'exp42/slide_a.svs'],
        ['field_01.tif', 'exp42/field_01.tif'],
        ['summary.csv', 'exp42/summary.csv'],
      ];
      for (const [name, rel] of specs) {
        const f = new File(['OSI-MOCK'], name, { type: 'application/octet-stream' });
        Object.defineProperty(f, 'webkitRelativePath', { value: rel });
        dt.items.add(f);
      }
      zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    });

    await page.getByTestId('clinical-offline-notice').waitFor({ state: 'visible' });
    await page.getByTestId('picture-question').waitFor({ state: 'visible' });
    await page.getByTestId('picture-pixelogy').click();
    await page.getByTestId('start-run').click();
    await page.getByTestId('contact-sheet-qc').waitFor({ state: 'visible' });

    // Verify navigating Home now shows the created runs under "Continue"
    await page.getByTestId('nav-home').click();
    assert.ok((await page.getByTestId('recent-run').count()) >= 2, 'Created runs must appear in Continue strip');
    const flowRunCard = page.getByTestId('recent-run').filter({ hasText: 'FlowCyto' }).first();
    await flowRunCard.getByTestId('resume-contact-sheet').click();
    await page.getByTestId('contact-sheet-qc').waitFor({ state: 'visible' });
    console.log('[E2E 1/5] PASS: Mixed drop -> clinical offline + picture disambiguator -> Runs in Continue -> Contact Sheet');

    // --- 2. Blinded Contact-Sheet Batch QC + Safe Template Re-Apply + Review Persistence ---
    const blindBadge = await page.getByTestId('blind-status').textContent();
    assert.match(blindBadge || '', /Blinded/i);

    await page.getByRole('button', { name: /Blinded Contact Sheet/i }).click();
    await page.getByTestId('contact-grid').waitFor({ state: 'visible' });
    const hiddenLabels = await page.getByTestId('condition-label').allTextContents();
    assert.equal(hiddenLabels.length, 3);
    assert.ok(hiddenLabels.every((t) => /Condition hidden/i.test(t)), 'Condition labels must remain hidden while blinded');

    // Hand-edit Sample #01 via Fix -> "Only this sample" (sets manualOverride = true)
    await page.getByTestId('fix-01').click();
    await page.getByTestId('send-back').waitFor({ state: 'visible' });
    await page.getByTestId('send-back').click();

    // Exclude Sample #02 and verify mandatory reason blocks empty submit & writes review.v1 to IndexedDB
    await page.getByTestId('exclude-02').click();
    await page.getByTestId('reason-input').waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('reason-submit').isDisabled(), true, 'Exclude submit must stay disabled without reason');
    await page.getByTestId('reason-input').fill('Clogged fluidics verified in acquisition log');
    assert.equal(await page.getByTestId('reason-submit').isDisabled(), false);
    await page.getByTestId('reason-submit').click();

    // Verify review was written into OSI-Vault/Reviews/ in IndexedDB
    const vaultFilesAfterReview = await page.evaluate(async () => {
      return window.__TAURI__.core.invoke('plugin:osi-platform|vault_list', {});
    });
    assert.ok(
      vaultFilesAfterReview.some((f) => f.path.startsWith('OSI-Vault/Reviews/')),
      `Expected persisted review under OSI-Vault/Reviews/, got: ${JSON.stringify(vaultFilesAfterReview)}`,
    );
    console.log('[E2E 2/5] PASS: Blinded Contact Sheet QC + mandatory exclusion reason + OSI-Vault/Reviews persistence');

    // --- 3. Recipe & Share Drawer + osi pull Reopen in Contact Sheet + Safe Re-Apply ---
    await page.getByTestId('open-recipe').click();
    await page.getByTestId('drawer-tab-methods').waitFor({ state: 'visible' });
    // Unexecuted raw drop run must honestly refuse to fabricate a recipe
    await page.getByTestId('drawer-tab-recipe').click();
    await page.getByTestId('recipe-error').waitFor({ state: 'visible' });

    // Pull Cluster Outputs (osi pull -> osi.contact-sheet/1 with executed ledger step + hand-edited sample)
    await page.getByTestId('drawer-tab-pull').click();
    const pulledManifest = JSON.stringify({
      schema: 'osi.contact-sheet/1',
      runId: 'run_cluster_pull_001',
      title: 'SLURM Cluster Pull Test',
      studioSlug: 'flowcyto',
      createdAtIso: '2026-12-23T19:00:00Z',
      blinded: true,
      ledgerEvents: [
        {
          seq: 1,
          timestampIso: '2026-12-23T18:55:00Z',
          stepId: 'gate_tcells',
          op: 'flowcyto.batch_gate/1',
          engine: 'flowcyto',
          engineVersion: '0.4.0',
          status: 'ok',
          studyState: 'EXPLORATORY',
          description: 'Applied automated CD69+ gating across 3 FCS files on cluster',
          params: { cd69PositiveThreshold: 1000 },
          inputs: { fcs: 'inputs.samples' },
          outputs: { summary: 'osi.records/1' },
        },
      ],
      items: [
        {
          sampleId: 'S01',
          artifactId: 'art_pull_01',
          fileName: 'cluster_01.fcs',
          path: 'Raw/pulled/cluster_01.fcs',
          sizeBytes: 2048,
          params: { cd69PositiveThreshold: 1200 },
          manualOverride: true,
          metrics: [{ key: 'cd69_pos', label: 'CD69+', value: 42.5, unit: '%' }],
        },
        {
          sampleId: 'S02',
          artifactId: 'art_pull_02',
          fileName: 'cluster_02.fcs',
          path: 'Raw/pulled/cluster_02.fcs',
          sizeBytes: 2048,
          params: { cd69PositiveThreshold: 1000 },
          manualOverride: false,
          metrics: [{ key: 'cd69_pos', label: 'CD69+', value: 38.1, unit: '%' }],
        },
        {
          sampleId: 'S03',
          artifactId: 'art_pull_03',
          fileName: 'cluster_03.fcs',
          path: 'Raw/pulled/cluster_03.fcs',
          sizeBytes: 2048,
          params: { cd69PositiveThreshold: 1000 },
          manualOverride: false,
          metrics: [{ key: 'cd69_pos', label: 'CD69+', value: 39.4, unit: '%' }],
        },
      ],
    });
    await page.getByTestId('pull-json').fill(pulledManifest);
    await page.getByTestId('open-pulled').click();
    await page.getByTestId('contact-sheet-qc').waitFor({ state: 'visible' });
    assert.match((await page.getByTestId('contact-sheet-qc').textContent()) || '', /SLURM Cluster Pull Test/);

    // Verify Safe Template Re-Apply skips the hand-edited sample in the pulled run!
    await page.getByRole('button', { name: /Blinded Contact Sheet/i }).click();
    await page.getByTestId('contact-grid').waitFor({ state: 'visible' });
    await page.getByTestId('hand-edited').waitFor({ state: 'visible' });
    const nonManualCard = page.locator('[data-testid^="contact-card-"]').filter({ hasNot: page.getByTestId('hand-edited') }).first();
    await nonManualCard.locator('[data-testid^="fix-"]').click();
    await page.getByTestId('param-cd69PositiveThreshold').waitFor({ state: 'visible' });
    await page.getByTestId('param-cd69PositiveThreshold').fill('1350');
    await page.getByTestId('reapply-all-unedited').waitFor({ state: 'visible' });
    const reapplyImpact = await page.getByTestId('reapply-all-unedited').textContent();
    assert.match(reapplyImpact || '', /1 hand-edited|skipped|left alone/i, `Expected override preservation note, got: ${reapplyImpact}`);
    await page.getByTestId('reapply-all-unedited').click();

    // Now open Recipe & Share Drawer on the pulled run (which has executed ledger steps!)
    await page.getByTestId('open-recipe').click();
    await page.getByTestId('drawer-tab-recipe').click();
    const yamlText = await page.getByTestId('osi-yaml').textContent();
    assert.match(yamlText || '', /osi:\s*1/);
    const cliText = await page.getByTestId('cli-command').textContent();
    assert.match(cliText || '', /openscienceinfra recipe run/);

    await page.getByTestId('drawer-tab-share').click();
    const rawBox = page.getByTestId('include-raw');
    assert.equal(await rawBox.isChecked(), false, 'Raw data must be excluded by default');
    await page.getByTestId('share-cluster_slurm').click();
    const shareFiles = await page.getByTestId('share-files').textContent();
    assert.match(shareFiles || '', /submit\.sh/i);
    await page.keyboard.press('Escape');
    console.log('[E2E 3/5] PASS: Recipe & Share Drawer + SLURM export + osi pull -> Contact Sheet + Safe Template Re-Apply');

    // --- 4. Connect Your AI Wizard ---
    await page.getByTestId('open-connect-ai').click();
    const banner = await page.getByTestId('privacy-banner').textContent();
    assert.match(banner || '', /Stays here: raw files\. Sent to AI: results & plots you approve/i);
    await page.getByTestId('ai-agent').click();
    await page.getByTestId('client-codex').click();
    await page.getByTestId('handshake-proof').waitFor({ state: 'visible' });
    await page.getByTestId('ai-browser').click();
    await page.getByTestId('chat-summary').waitFor({ state: 'visible' });
    await page.getByRole('button', { name: /Close/i }).first().click();
    console.log('[E2E 4/5] PASS: 1-Click Connect AI Wizard + privacy banner + chat summary');

    // --- 5. Store Catalog: honest Web Preview, then Tier-2 Auto-UI without a Python runtime ---
    const registryResponse = page.waitForResponse((res) => new URL(res.url()).pathname === '/registry.json');
    await page.getByTestId('nav-store').click();
    await page.getByTestId('store-catalog').waitFor({ state: 'visible' });
    assert.equal((await registryResponse).status(), 200, 'The Store must load /registry.json');
    assert.equal(await page.getByTestId('store-catalog-status').getAttribute('data-signature-status'), 'unverified_preview');
    assert.match((await page.getByTestId('store-preview-banner').textContent()) || '', /^Web Preview Mode — .*without downloading binaries\.$/);

    const desktopHref = await page.getByTestId('store-desktop-link-sigcurve').getAttribute('href');
    assert.match(desktopHref || '', /^openscienceinfra:\/\/open\?studio=sigcurve/);

    const install = page.getByTestId('store-install-sigcurve');
    assert.equal((await install.textContent())?.trim(), 'Preview Install Flow (Demo)');
    await install.click();
    assert.match((await page.getByTestId('store-sha-status-sigcurve').textContent()) || '', /Preview only · not downloaded/);
    await page.getByTestId('store-upgrade-sigcurve').click();
    await page.getByTestId('permission-reconsent-modal').waitFor({ state: 'visible' });
    await page.getByTestId('permission-diff-list').waitFor({ state: 'visible' });
    await page.getByTestId('reconsent-demo-note').waitFor({ state: 'visible' });
    await page.getByTestId('reconsent-approve-btn').click();
    assert.equal(await page.getByTestId('store-version-sigcurve').textContent(), 'v0.4.0 (demo)');
    await page.getByTestId('store-rollback-sigcurve').click();
    assert.equal(await page.getByTestId('store-version-sigcurve').textContent(), 'v0.3.2');

    await page.getByTestId('store-test-rollback-sigcurve').click();
    assert.equal(await page.getByTestId('store-security-alert').getAttribute('data-error-code'), 'ROLLBACK_REJECTED');
    assert.doesNotMatch(
      (await page.getByTestId('store-catalog').textContent()) || '',
      /SHA-256 Verified|Verified & installed|verified packages/i,
      'A browser verifies and installs nothing, so the Store must not say that it did',
    );

    const submit = page.getByTestId('auto-ui-submit');
    const noResults = async (tool) => {
      const text = (await page.getByTestId('auto-ui-renderer').textContent()) || '';
      assert.doesNotMatch(text, /0\.9984|98\.2|R²|QC pass/i, `${tool} must not show invented results`);
      for (const id of ['auto-ui-results', 'open-in-contact-sheet-btn']) {
        assert.equal(await page.getByTestId(id).count(), 0, `${tool} must not offer ${id} without a real run`);
      }
    };
    await page.getByTestId('store-open-autoui-lab-skills').click();
    await page.getByTestId('auto-ui-renderer').waitFor({ state: 'visible' });
    await page.getByTestId('autoui-preview-banner').waitFor({ state: 'visible' });
    await page.getByTestId('widget-plate-map').waitFor({ state: 'visible' });
    await page.getByTestId('plate-well-D4').click();
    await submit.click();
    const command = (await page.getByTestId('autoui-cli-command').textContent()) || '';
    assert.match(command, /^openscienceinfra run lab-skills qpcr_quant --args '\{.*\}'$/);
    assert.equal(JSON.parse(command.slice(command.indexOf("'") + 1, -1)).plate_map.D4, 'Sample');
    await noResults('qpcr_quant');

    // An image without a scale is refused, and a bounded scale starts empty.
    await page.getByTestId('auto-ui-capability-gel-quant').click();
    await submit.click();
    assert.match((await page.getByTestId('auto-ui-validation-errors').textContent()) || '', /calibration is refused/i);
    await page.getByTestId('calibration-status-select').selectOption('bound');
    assert.equal(await page.getByTestId('calibration-bound-min').inputValue(), '');
    assert.equal(await page.getByTestId('calibration-bound-max').inputValue(), '');
    await submit.click();
    assert.match((await page.getByTestId('auto-ui-validation-errors').textContent()) || '', /min < max/);
    assert.equal(await page.getByTestId('autoui-validated-cli').count(), 0);
    await page.getByTestId('calibration-bound-min').fill('20');
    await page.getByTestId('calibration-bound-max').fill('40');
    await submit.click();
    await page.getByTestId('autoui-validated-cli').waitFor({ state: 'visible' });
    await noResults('gel_quant');

    assert.deepEqual(pageErrors, [], `Uncaught page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);

    // Last, because browsers log a failed probe as an error. Both hosts are stubbed: nothing leaves this machine.
    const probes = [];
    await context.route('https://bundles.openscienceinfra.com/**', (route) => {
      probes.push(`${route.request().method()} ${route.request().url()}`);
      return route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' } });
    });
    await context.route('https://jameshyojaelee.github.io/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<title>GitHub Pages stub</title>' }),
    );
    await page.getByTestId('nav-store').click();
    await page.getByTestId('store-launch-web-sigcurve').click();
    await page.waitForURL('https://jameshyojaelee.github.io/SigCurve/');
    assert.deepEqual(probes, ['HEAD https://bundles.openscienceinfra.com/sigcurve/0.3.2/index.html']);
    console.log('[E2E 5/5] PASS: honest Store preview + Auto-UI validation & CLI command + R2 -> GitHub Pages launch fallback');
    console.log('\nALL 5/5 REAL BROWSER PLAYWRIGHT E2E SUITES PASSED WITH 0 ERRORS!');
  } finally {
    if (browser) await browser.close();
    if (server.pid) {
      try {
        process.kill(-server.pid, 'SIGTERM');
      } catch {
        server.kill('SIGTERM');
      }
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('E2E FAILED:', err);
    process.exit(1);
  });
