#!/usr/bin/env node
/**
 * Runs the root `scripts/sync-studios.mjs` only when `src/generated/studios.json`
 * is missing (it is gitignored), so typecheck/test/dev work on a fresh clone.
 * Run `npm run sync:studios` at the repo root to force a refresh.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HUB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GENERATED = path.join(HUB_ROOT, 'src', 'generated', 'studios.json');
const SYNC = path.resolve(HUB_ROOT, '..', '..', 'scripts', 'sync-studios.mjs');

if (!fs.existsSync(GENERATED)) {
  const result = spawnSync(process.execPath, [SYNC], { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
