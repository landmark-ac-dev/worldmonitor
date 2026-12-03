// TEST ONLY: structural corpus tests inspect the committed capture at its real
// capture date. They must not expire as wall time passes, or pretend that an
// old capture is deployable. Production imports the generators directly and
// keeps the ten-day freshness fuse. No snapshot values or dates are rewritten.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as corpus from '../../scripts/build-crawlable-corpus.mjs';
import * as llms from '../../scripts/build-llms-full.mjs';
import * as welcome from '../../scripts/build-welcome-teasers.mjs';

export * from '../../scripts/build-crawlable-corpus.mjs';
export * from '../../scripts/build-llms-full.mjs';
export * from '../../scripts/build-welcome-teasers.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export function historicalPulsePath(rootDir = REPO_ROOT) {
  return corpus.resolveRecordedLivePulseSnapshotPath(rootDir);
}

function historicalOptions(options = {}) {
  const rootDir = options.rootDir ?? REPO_ROOT;
  // Custom roots and explicit injected snapshots are deliberate test inputs.
  // Preserve their clocks and normal production validation unaltered.
  if (resolve(rootDir) !== REPO_ROOT || options.livePulseSnapshotPath !== undefined) return options;
  const livePulseSnapshotPath = historicalPulsePath(rootDir);
  const { capturedAt } = JSON.parse(readFileSync(join(rootDir, livePulseSnapshotPath), 'utf8'));
  return { now: Date.parse(`${capturedAt}T12:00:00Z`), ...options, livePulseSnapshotPath };
}

export function loadCorpusData(options) {
  return corpus.loadCorpusData(historicalOptions(options));
}

export function buildCorpus(options) {
  return corpus.buildCorpus(historicalOptions(options));
}

export function buildLlmsFullText(options) {
  return llms.buildLlmsFullText(historicalOptions(options));
}

export function renderWelcomeTeasers(options) {
  return welcome.renderWelcomeTeasers(historicalOptions(options));
}
