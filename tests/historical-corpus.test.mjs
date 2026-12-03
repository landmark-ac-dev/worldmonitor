import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { it } from 'node:test';
import * as production from '../scripts/build-crawlable-corpus.mjs';
import { buildLlmsFullText as productionLlms } from '../scripts/build-llms-full.mjs';
import { renderWelcomeTeasers as productionWelcome } from '../scripts/build-welcome-teasers.mjs';
import { historicalPulsePath, loadCorpusData, renderWelcomeTeasers } from './helpers/historical-corpus.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

it('historical structural data keeps the original capture bytes and date', async () => {
  const path = historicalPulsePath();
  const before = readFileSync(join(ROOT, path));
  const snapshot = JSON.parse(before);
  const data = await loadCorpusData();
  assert.equal(data.sources.livePulseSnapshot, path);
  assert.equal(data.livePulse.capturedAt, snapshot.capturedAt);
  assert.equal(data.ciiRanking.ageDays, 0.5);
  assert.deepEqual(readFileSync(join(ROOT, path)), before);
  const teasers = JSON.parse(await renderWelcomeTeasers());
  assert.equal(teasers.capturedAt, snapshot.capturedAt);
  assert.ok(teasers._comment.includes(path));
  const later = await loadCorpusData({ now: Date.parse(`${snapshot.capturedAt}T00:00:00Z`) + 20 * 86_400_000 });
  assert.equal(later.ciiRanking.ageDays, 20, 'an explicit test clock must override the historical default');
});

it('production resolver and dependent renderers still refuse an expired capture', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wm-stale-production-'));
  try {
    const dir = join(root, 'docs/snapshots');
    mkdirSync(dir, { recursive: true });
    const date = new Date(Date.now() - (production.MAX_LIVE_PULSE_SNAPSHOT_AGE_DAYS + 2) * 86_400_000)
      .toISOString().slice(0, 10);
    writeFileSync(join(dir, `crawlable-live-pulse-${date}.json`), JSON.stringify({
      capturedAt: date, countries: {}, chokepoints: {}, crises: {}, signalConvergence: {},
    }));
    assert.throws(() => production.resolveLatestLivePulseSnapshotPath(root), /days old/);
    assert.equal(production.resolveRecordedLivePulseSnapshotPath(root), `docs/snapshots/crawlable-live-pulse-${date}.json`);
    await assert.rejects(productionWelcome({ rootDir: root }), /days old/);
    // llms reads other source files before its pulse. Keep the real root's
    // complete sources and advance only this test's wall clock beyond expiry.
    const path = historicalPulsePath();
    const snapshot = JSON.parse(readFileSync(join(ROOT, path)));
    const expiredAt = Date.parse(`${snapshot.capturedAt}T00:00:00Z`)
      + (production.MAX_LIVE_PULSE_SNAPSHOT_AGE_DAYS + 2) * 86_400_000;
    t.mock.method(Date, 'now', () => expiredAt);
    assert.throws(() => productionLlms({ rootDir: ROOT }), /days old/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
