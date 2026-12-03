import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { skipUnconfiguredTvSource } from '../scripts/_tv-selfhosted-source-config.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SOURCES = [
  { script: 'seed-ucdp-events.mjs', credentials: ['UCDP_ACCESS_TOKEN', 'UC_DP_KEY'] },
  { script: 'seed-fire-detections.mjs', credentials: ['NASA_FIRMS_API_KEY', 'FIRMS_API_KEY'] },
  { script: 'seed-internet-outages.mjs', credentials: ['CLOUDFLARE_API_TOKEN'] },
];

test('optional credential policy is scoped to explicit TV self-hosting and never prints values', () => {
  for (const source of SOURCES) {
    const logs = [];
    const logger = { log: line => logs.push(line) };
    for (const mode of [undefined, '', '0', 'true']) {
      assert.equal(skipUnconfiguredTvSource(source.script, source.credentials, { WM_TV_SELFHOSTED: mode }, logger), false);
    }
    assert.deepEqual(logs, []);
    assert.equal(skipUnconfiguredTvSource(source.script, source.credentials, { WM_TV_SELFHOSTED: '1' }, logger), true);
    for (const key of source.credentials) {
      assert.equal(skipUnconfiguredTvSource(source.script, source.credentials, {
        WM_TV_SELFHOSTED: '1', [key]: '  fixture-private-value  ',
      }, logger), false);
    }
    assert.equal(logs.length, 1);
    assert.match(logs[0], /SKIPPED/);
    assert.doesNotMatch(logs[0], /fixture-private-value/);
  }
});

function runEntrypoint(source, { configuredKey, missingValue, redisConfigured = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'wm-tv-source-gate-'));
  const preload = join(directory, 'deny-network.mjs');
  writeFileSync(preload, `
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      throw Object.assign(new Error('fixture_network_intercept'), { nonRetryable: true });
    };
    process.on('exit', () => console.log('TV_GATE_NETWORK_CALLS=' + calls));
  `);
  // Do not inherit service credentials. The existing test-runtime guard also
  // prevents loadEnvFile() from reaching a developer's checkout env file.
  const env = {
    NODE_ENV: 'test', NODE_TEST_CONTEXT: 'child-v8', WM_SEED_RETRY_DELAY_MS: '0',
    WM_TV_SELFHOSTED: '1',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(redisConfigured ? {
      UPSTASH_REDIS_REST_URL: 'https://redis.tv-fixture.invalid',
      UPSTASH_REDIS_REST_TOKEN: 'tv-fixture-redis-only',
    } : {}),
  };
  for (const key of source.credentials) if (missingValue !== undefined) env[key] = missingValue;
  if (configuredKey) env[configuredKey] = 'fixture-source-only';
  try {
    const result = spawnSync(process.execPath, [
      '--import', pathToFileURL(preload).href, join(ROOT, 'scripts', source.script),
    ], { cwd: ROOT, env, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;
    const calls = /TV_GATE_NETWORK_CALLS=(\d+)/.exec(output);
    assert.ok(calls, output);
    return { code: result.status, output, calls: Number(calls[1]) };
  } finally {
    rmSync(preload);
    rmdirSync(directory);
  }
}

for (const source of SOURCES) {
  for (const redisConfigured of [false, true]) {
    test(`${source.script} missing credentials skips before Redis/provider work (${redisConfigured ? 'Redis configured' : 'no Redis'})`, () => {
      const run = runEntrypoint(source, { redisConfigured });
      assert.equal(run.code, 0, run.output);
      assert.equal(run.calls, 0, run.output);
      assert.match(run.output, /SKIPPED: configure/);
      assert.doesNotMatch(run.output, /Missing UPSTASH|FATAL/);
    });
  }
  test(`${source.script} whitespace-only credentials also skip without network`, () => {
    const run = runEntrypoint(source, { missingValue: '  \t  ' });
    assert.equal(run.code, 0, run.output);
    assert.equal(run.calls, 0, run.output);
    assert.match(run.output, /SKIPPED: configure/);
  });
  for (const configuredKey of source.credentials) {
    test(`${source.script} accepts existing ${configuredKey} configuration`, () => {
      const run = runEntrypoint(source, { configuredKey });
      assert.ok(run.calls > 0, run.output);
      assert.doesNotMatch(run.output, /SKIPPED: configure/);
    });
  }
}
