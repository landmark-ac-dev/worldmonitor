import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { main, readMilitaryFlights } from '../scripts/seed-military-cii.mjs';
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';

const initialEnv = { ...process.env };
const NOW = Date.parse('2026-12-03T18:00:00Z');
const KEY = 'intelligence:military-cii:v1';
const META = 'seed-meta:intelligence:military-cii';
const flight = { operatorCountry: 'USA', lat: 31.5, lon: 35 };
beforeEach(() => {
  process.env.WM_TV_SELFHOSTED = '1';
  process.env.UPSTASH_REDIS_REST_URL = 'http://redis-rest:80';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture-only';
  process.env.UPSTASH_ALLOW_INSECURE_HTTP = 'true';
  process.env.WS_RELAY_URL = 'http://ais-relay:3004';
  process.env.RELAY_SHARED_SECRET = 'fixture-relay';
  delete process.env.WM_TV_AIS_ENABLED;
  mock.method(Date, 'now', () => NOW);
  mock.method(console, 'log', () => {});
  mock.method(console, 'warn', () => {});
});
afterEach(() => { mock.restoreAll(); process.env = { ...initialEnv }; });

function fixture(fixtures: Record<string, unknown>, relay?: unknown) {
  const state = createRedisFetch(fixtures);
  const writes: unknown[][] = [];
  let relayCalls = 0;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('http://ais-relay:3004/')) {
      relayCalls++;
      assert.ok(relay !== undefined, 'unexpected relay request');
      assert.equal(new Headers(init?.headers).get('x-relay-key'), 'fixture-relay');
      return Response.json(relay);
    }
    assert.ok(url.startsWith('http://redis-rest'), 'fixture must never contact an external provider');
    if (typeof init?.body === 'string') {
      const command = JSON.parse(init.body);
      if (Array.isArray(command) && ['SET', 'EXPIRE'].includes(command[0]) && [KEY, META].includes(command[1])) writes.push(command);
    }
    return state.fetchImpl(input, init);
  });
  return { state, writes, relayCalls: () => relayCalls };
}

test('TV flights require a finite, nonfuture source timestamp no older than fifteen minutes; hosted behavior stays unchanged', async () => {
  for (const fetchedAt of [undefined, null, NaN, '2026-12-03', 0, NOW + 1, NOW - 15 * 60_000 - 1]) {
    const result = await readMilitaryFlights(async () => ({ flights: [flight], fetchedAt }));
    assert.equal(result.ok, false, String(fetchedAt));
  }
  assert.equal((await readMilitaryFlights(async () => ({ flights: [flight], fetchedAt: NOW - 15 * 60_000 }))).ok, true);
  delete process.env.WM_TV_SELFHOSTED;
  assert.deepEqual(await readMilitaryFlights(async () => ({ flights: [flight] })), { ok: true, flights: [flight] });
});

test('AIS-off TV publishes fresh flights only, explicitly marks unavailable maritime inputs, and never contacts the relay', async () => {
  const f = fixture({ 'military:flights:v1': { flights: [flight], fetchedAt: NOW - 1_000 } });
  await main();
  const published = JSON.parse(f.state.redis.get(KEY)!);
  assert.equal(published.byCountry.IL.foreignFlights, 1);
  assert.equal(published.stats.relayOk, false);
  assert.equal(published.stats.vesselsAvailable, false);
  assert.equal(published.stats.flightsFetchedAt, NOW - 1_000);
  assert.equal(JSON.parse(f.state.redis.get(META)!).sourceVersion, 'military-cii-flights-only');
  assert.equal(f.relayCalls(), 0);
  f.state.redis.set('military:flights:v1', JSON.stringify({ flights: [flight, flight], fetchedAt: NOW }));
  await main();
  assert.equal(JSON.parse(f.state.redis.get(KEY)!).byCountry.IL.foreignFlights, 2, 'fresh flights replace the prior aggregate each tick');
});

test('missing/stale flight input extends only the last-good value TTL without rewriting bytes or its freshness clock', async () => {
  for (const flights of [undefined, { flights: [] }, { flights: [flight], fetchedAt: NOW - 16 * 60_000 }]) {
    const prior = { _seed: { fetchedAt: NOW - 60_000, recordCount: 1 }, data: { assessedAt: NOW - 60_000, byCountry: { IL: { foreignFlights: 4 } } } };
    const f = fixture({ [KEY]: prior, [META]: { fetchedAt: NOW - 60_000 }, ...(flights ? { 'military:flights:v1': flights } : {}) });
    const priorBytes = f.state.redis.get(KEY);
    await main();
    assert.equal(f.state.redis.get(KEY), priorBytes);
    assert.equal(JSON.parse(f.state.redis.get(META)!).fetchedAt, NOW - 60_000);
    assert.equal(f.state.expires.get(KEY), 3600);
    assert.deepEqual(f.writes, [['EXPIRE', KEY, 3600]]);
    assert.equal(f.relayCalls(), 0);
    mock.restoreAll();
    mock.method(Date, 'now', () => NOW);
  }
});

test('AIS-on TV requires connected and current observations plus both arrays; a cold failure never publishes zero maritime data', async () => {
  process.env.WM_TV_AIS_ENABLED = '1';
  for (const relay of [
    { status: { connected: false, currentPositionReady: false }, candidateReports: [], disruptions: [] },
    { status: { connected: true, currentPositionReady: false }, candidateReports: [], disruptions: [] },
    { status: { connected: true, currentPositionReady: true }, candidateReports: [], disruptions: null },
  ]) {
    const f = fixture({ 'military:flights:v1': { flights: [flight], fetchedAt: NOW } }, relay);
    await main();
    assert.equal(f.state.redis.has(KEY), false);
    assert.equal(f.state.redis.has(META), false);
    assert.equal(f.relayCalls(), 1);
    assert.deepEqual(f.writes, []);
    mock.restoreAll();
    mock.method(Date, 'now', () => NOW);
  }
});

test('AIS-on unavailable observation preserves a prior aggregate and metadata; a valid observation can publish', async () => {
  process.env.WM_TV_AIS_ENABLED = '1';
  const prior = { assessedAt: NOW - 60_000, byCountry: { IL: { foreignFlights: 4 } } };
  const f = fixture({ 'military:flights:v1': { flights: [flight], fetchedAt: NOW }, [KEY]: prior, [META]: { fetchedAt: NOW - 60_000 } }, { status: { connected: false }, candidateReports: [], disruptions: [] });
  await main();
  assert.deepEqual(JSON.parse(f.state.redis.get(KEY)!), prior);
  assert.equal(JSON.parse(f.state.redis.get(META)!).fetchedAt, NOW - 60_000);
  assert.deepEqual(f.writes, [['EXPIRE', KEY, 3600]]);
  mock.restoreAll();
  mock.method(Date, 'now', () => NOW);
  const ready = fixture({ 'military:flights:v1': { flights: [flight], fetchedAt: NOW } }, { status: { connected: true, currentPositionReady: true }, candidateReports: [], disruptions: [] });
  await main();
  assert.equal(JSON.parse(ready.state.redis.get(KEY)!).stats.vesselsAvailable, true);
  assert.equal(JSON.parse(ready.state.redis.get(META)!).sourceVersion, 'seed-military-cii');
});

test('hosted cold start keeps its existing flights-only fallback and original payload shape', async () => {
  delete process.env.WM_TV_SELFHOSTED;
  delete process.env.WS_RELAY_URL;
  const f = fixture({ 'military:flights:v1': { flights: [flight] } });
  await main();
  const data = JSON.parse(f.state.redis.get(KEY)!);
  assert.equal(data.byCountry.IL.foreignFlights, 1);
  assert.equal(data.stats.relayOk, false);
  assert.equal(data.stats.vesselsAvailable, undefined);
  assert.equal(data.stats.flightsFetchedAt, undefined);
  assert.equal(JSON.parse(f.state.redis.get(META)!).sourceVersion, 'seed-military-cii');
});
