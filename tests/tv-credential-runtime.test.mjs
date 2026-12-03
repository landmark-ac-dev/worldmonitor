import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const nodeEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test' };
const fixtureCredentials = { AISSTREAM_API_KEY: 'fixture-ais-key', VITE_AISSTREAM_API_KEY: 'fixture-vite-key',
  TELEGRAM_API_ID: '1234', TELEGRAM_API_HASH: 'fixture-api-hash', TELEGRAM_SESSION: 'fixture-session' };

test('the local runner exclusively owns UCDP while hosted relay scheduling stays intact', async () => {
  const source = readFileSync(join(root, 'scripts/ais-relay.cjs'), 'utf8');
  const fn = source.match(/async function startUcdpSeedLoop\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(fn, 'actual relay UCDP scheduling function must exist');
  for (const local of [true, false]) {
    for (const token of ['', 'fixture-ucdp-key']) {
      const scheduled = [];
      const logs = [];
      const start = runInNewContext(`(${fn})`, {
        isTvSelfHosted: () => local,
        UPSTASH_ENABLED: true, UCDP_ACCESS_TOKEN: token, UCDP_POLL_INTERVAL_MS: 60_000,
        seedUcdpEvents: () => { throw new Error('Unexpected source request'); },
        startBootSeedLoop: (...args) => { scheduled.push(args); },
        console: { log: message => { logs.push(message); }, warn: () => {} },
      });
      await start();
      assert.equal(scheduled.length, local ? 0 : 1);
      if (local) assert.match(logs.join('\n'), /TV:ucdp.*skipped:.*runner owns/);
      assert.ok(!logs.join('\n').includes('fixture-ucdp-key'));
    }
  }
});

async function waitFor(check, timeoutMs = 10_000) {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error('Fixture relay did not become ready');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('credential-present but disabled relay cannot connect AIS or Telegram on demand', async t => {
  let upstreamRequests = 0;
  const upstream = http.createServer((_req, res) => { upstreamRequests++; res.writeHead(429); res.end(); });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const child = spawn(process.execPath, [join(root, 'scripts/ais-relay.cjs')], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...nodeEnv, ...fixtureCredentials,
      WM_TV_SELFHOSTED: '1', WM_TV_AIS_ENABLED: '0', WM_TV_TELEGRAM_ENABLED: '0',
      RELAY_TEST_MODE: 'true', RELAY_TEST_TELEGRAM_POLL: 'true', RELAY_TEST_TELEGRAM: 'true',
      AISSTREAM_URL: `ws://127.0.0.1:${upstream.address().port}/stream`,
      RELAY_SHARED_SECRET: 'fixture-relay-secret', PORT: '0', RELAY_BIND_HOST: '127.0.0.1',
    },
  });
  t.after(async () => { if (child.exitCode === null) { child.kill('SIGKILL'); await once(child, 'close'); } });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  await waitFor(() => /WebSocket relay on port \d+/.test(output));
  const port = output.match(/WebSocket relay on port (\d+)/)[1];
  const request = path => fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'x-relay-key': 'fixture-relay-secret' } });
  const snapshot = await request('/ais/snapshot');
  assert.equal(snapshot.status, 200);
  assert.equal((await snapshot.json()).status.connected, false);
  const telegram = await request('/telegram/feed');
  assert.equal(telegram.status, 200);
  assert.equal((await telegram.json()).enabled, false);
  assert.equal(upstreamRequests, 0);
  assert.match(output, /TV:ais.*skipped: opt-in-disabled/);
  assert.match(output, /TV:telegram.*skipped: opt-in-disabled/);
  assert.doesNotMatch(output, /Connecting to aisstream|Telegram client connected/);
  for (const secret of Object.values(fixtureCredentials)) assert.ok(!output.includes(secret));
});

test('direct forecast invocation skips before any Redis or provider request', () => {
  const temp = mkdtempSync(join(tmpdir(), 'wm-tv-skip-'));
  try {
    const emptyEnv = join(temp, 'empty.env');
    writeFileSync(emptyEnv, '# intentionally empty fixture\n');
    const preload = join(temp, 'deny-network.cjs');
    writeFileSync(preload, `
      const deny = () => { console.error('UNEXPECTED_NETWORK'); throw new Error('Unexpected network'); };
      globalThis.fetch = deny;
      require('node:http').request = deny;
      require('node:https').request = deny;
      require('node:net').connect = deny;
      require('node:module').syncBuiltinESMExports();
    `);
    for (const enabled of ['0', '1']) {
      const child = spawnSync(process.execPath, ['--require', preload, join(root, 'scripts/seed-forecasts.mjs')], {
        cwd: root, encoding: 'utf8', timeout: 10_000,
        env: { ...nodeEnv, WM_TV_SELFHOSTED: '1', WM_TV_FORECASTS_ENABLED: enabled,
          WM_SEED_ENV_FILE: emptyEnv, UPSTASH_REDIS_REST_URL: 'http://redis-rest:80',
          UPSTASH_REDIS_REST_TOKEN: 'fixture-local-redis-key',
          ...(enabled === '0' ? { OPENROUTER_API_KEY: 'fixture-disabled-key' } : {}),
        },
      });
      assert.equal(child.error, undefined);
      assert.equal(child.status, 0, child.stderr);
      assert.match(child.stdout, /TV:forecasts.*skipped:/);
      assert.doesNotMatch(child.stdout + child.stderr, /UNEXPECTED_NETWORK|fixture-disabled-key|fixture-local-redis-key/);
    }
  } finally {
    assert.equal(dirname(resolve(temp)), resolve(tmpdir()));
    assert.ok(resolve(temp).startsWith(join(resolve(tmpdir()), 'wm-tv-skip-')));
    rmSync(temp, { recursive: true, force: true });
  }
});
