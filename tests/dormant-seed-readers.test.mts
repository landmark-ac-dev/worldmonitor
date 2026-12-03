import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, mock } from 'node:test';
import { listSecurityAdvisories } from '../server/worldmonitor/intelligence/v1/list-security-advisories';
import { listCrossSourceSignals } from '../server/worldmonitor/intelligence/v1/list-cross-source-signals';
import { listUnrestEvents } from '../server/worldmonitor/unrest/v1/list-unrest-events';
import { listInternetOutages } from '../server/worldmonitor/infrastructure/v1/list-internet-outages';
import { drainResponseHeaders } from '../server/_shared/response-headers';
import { fetchSeededRpc } from '../src/services/seeded-rpc-fetch';
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';

const env = { ...process.env };
beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.fixture';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'synthetic';
  delete process.env.LOCAL_API_MODE;
  mock.method(console, 'warn', () => {});
  mock.method(console, 'error', () => {});
});
afterEach(() => { mock.restoreAll(); process.env = { ...env }; });
const context = () => ({ request: new Request('https://app.fixture/api/fixture') }) as never;
const filter = { country: '', start: 0, end: 0, pageSize: 0, cursor: '' };
const cases = [
  { name: 'advisories', key: 'intelligence:advisories:v1', call: (ctx: never) => listSecurityAdvisories(ctx, {}), empty: { advisories: [], byCountry: {}, registerLevels: [], fetchedAt: 0 }, seed: { advisories: [], byCountry: {} } },
  { name: 'signals', key: 'intelligence:cross-source-signals:v1', call: (ctx: never) => listCrossSourceSignals(ctx, {}), empty: { signals: [], evaluatedAt: 0, compositeCount: 0 }, seed: { signals: [] } },
  { name: 'unrest', key: 'unrest:events:v1', call: (ctx: never) => listUnrestEvents(ctx, { ...filter, minSeverity: 'SEVERITY_LEVEL_UNSPECIFIED', neLat: 0, neLon: 0, swLat: 0, swLon: 0 }), empty: { events: [], clusters: [], pagination: undefined }, seed: { events: [] } },
  { name: 'outages', key: 'infra:outages:v1', call: (ctx: never) => listInternetOutages(ctx, filter), empty: { outages: [], pagination: undefined, fetchedAt: 0 }, seed: { outages: [] } },
];

for (const fixture of cases) {
  test(`${fixture.name}: missing/malformed/error are typed empty and explicitly unavailable; confirmed empty is distinct`, async () => {
    for (const payload of [undefined, {}, 'broken', { ...fixture.seed, error: 'unavailable' }, { ...fixture.seed, fallback: true }, { ...fixture.seed, dataAvailable: false }]) {
      mock.method(globalThis, 'fetch', createRedisFetch(payload === undefined ? {} : { [fixture.key]: payload }).fetchImpl);
      const ctx = context();
      assert.deepEqual(await fixture.call(ctx), fixture.empty);
      assert.deepEqual(drainResponseHeaders((ctx as { request: Request }).request), { 'X-No-Cache': '1', 'X-Data-Status': 'unavailable' });
      mock.restoreAll();
    }
    mock.method(globalThis, 'fetch', async () => { throw new TypeError('fixture offline'); });
    const failed = context();
    assert.deepEqual(await fixture.call(failed), fixture.empty);
    assert.equal(drainResponseHeaders((failed as { request: Request }).request)?.['X-Data-Status'], 'unavailable');
    mock.restoreAll();
    mock.method(globalThis, 'fetch', createRedisFetch({ [fixture.key]: fixture.seed }).fetchImpl);
    const quiet = context();
    assert.deepEqual(await fixture.call(quiet), fixture.empty);
    assert.equal(drainResponseHeaders((quiet as { request: Request }).request), undefined);
  });
}

test('thin advisory register is unavailable without relaxing publisher coverage', async () => {
  mock.method(globalThis, 'fetch', createRedisFetch({ 'intelligence:advisories:v1': {
    advisories: [{ title: 'Travel advisory', link: 'https://example.invalid/advisory', pubDate: '2026-12-03T12:00:00Z', source: 'State', sourceCountry: 'US' }],
    byCountry: { IR: 'do-not-travel' }, fetchedAt: Date.now(),
  } }).fetchImpl);
  const ctx = context();
  const response = await listSecurityAdvisories(ctx, {});
  assert.equal(response.advisories.length, 0);
  assert.equal(response.fetchedAt, 0);
  assert.equal(drainResponseHeaders((ctx as { request: Request }).request)?.['X-Data-Status'], 'unavailable');
});

test('outage rows are filtered before country access and retained source time never advances', async () => {
  const observedAt = Date.parse('2026-12-02T12:00:00Z');
  mock.method(globalThis, 'fetch', createRedisFetch({ 'infra:outages:v1': { outages: [null, {}, { id: 'fixture', country: 'Iran', detectedAt: observedAt }] }, 'seed-meta:infra:outages': { fetchedAt: observedAt } }).fetchImpl);
  const ctx = context();
  const response = await listInternetOutages(ctx, { ...filter, country: 'Iran' });
  assert.equal(response.outages.length, 1);
  assert.equal(response.fetchedAt, observedAt);
  assert.equal(drainResponseHeaders((ctx as { request: Request }).request), undefined);
});

test('missing outage payload cannot inherit a fresh metadata timestamp', async () => {
  mock.method(globalThis, 'fetch', createRedisFetch({ 'seed-meta:infra:outages': { fetchedAt: Date.now() } }).fetchImpl);
  const ctx = context();
  assert.equal((await listInternetOutages(ctx, filter)).fetchedAt, 0);
});

test('browser fetch rejects explicitly unavailable success so last-good breakers are preserved', async () => {
  mock.method(globalThis, 'fetch', async () => Response.json({ events: [] }, { headers: { 'X-Data-Status': 'unavailable' } }));
  await assert.rejects(fetchSeededRpc('https://app.fixture/api/fixture'), /Seeded data unavailable/);
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async () => Response.json({ events: [] }));
  assert.equal((await fetchSeededRpc('https://app.fixture/api/fixture')).status, 200);
});
