import assert from 'node:assert/strict';
import test from 'node:test';
import { advisorySources, fetchFeed } from '../scripts/seed-security-advisories.mjs';
import { fetchAcledProtests, unrestSourceVersion } from '../scripts/seed-unrest-events.mjs';
import { kalshiCollectionAllowed } from '../scripts/_prediction-upstream.mjs';
import { warmLocalRiskScores } from '../docker/tv-warm-risk-scores.mjs';

test('TV advisory fetches use only direct public US/Australia registers', async () => {
  const feeds = advisorySources({ WM_TV_SELFHOSTED: '1' });
  assert.deepEqual(feeds.map(feed => feed.levelParser), ['us', 'au']);
  const urls = [];
  for (const feed of feeds) await fetchFeed(feed, async (url, options) => {
    urls.push(url); assert.ok(options.headers['User-Agent']); assert.ok(options.signal);
    return new Response('<rss><channel></channel></rss>');
  }, { direct: true });
  assert.deepEqual(urls, feeds.map(feed => feed.url));
  assert.ok(urls.every(url => !url.includes('proxy.worldmonitor')));
});

test('both ACLED paths are inert even with inherited credentials in TV mode', async () => {
  const previous = process.env.WM_TV_SELFHOSTED; const fetch = globalThis.fetch;
  process.env.WM_TV_SELFHOSTED = '1'; globalThis.fetch = () => assert.fail('ACLED must not make a request');
  try {
    assert.deepEqual((await fetchAcledProtests()).events, []);
    assert.deepEqual((await fetchAcledProtests({ paginated: true })).events, []);
    assert.equal(unrestSourceVersion({ WM_TV_SELFHOSTED: '1', ACLED_ACCESS_TOKEN: 'fixture' }), 'gdelt');
  } finally {
    globalThis.fetch = fetch; if (previous === undefined) delete process.env.WM_TV_SELFHOSTED; else process.env.WM_TV_SELFHOSTED = previous;
  }
});

test('Kalshi dashboard collection remains held unless rights are explicitly configured', () => {
  assert.equal(kalshiCollectionAllowed({}), true, 'hosted policy unchanged');
  assert.equal(kalshiCollectionAllowed({ WM_TV_SELFHOSTED: '1' }), false);
  assert.equal(kalshiCollectionAllowed({ WM_TV_SELFHOSTED: '1', WM_TV_KALSHI_AUTHORIZED: 'true' }), false);
  assert.equal(kalshiCollectionAllowed({ WM_TV_SELFHOSTED: '1', WM_TV_KALSHI_AUTHORIZED: '1' }), true);
});

test('CII warmer authenticates only to this Compose app and rejects redirects/unseeded replies', async () => {
  let calls = 0;
  const result = await warmLocalRiskScores({ env: { WORLDMONITOR_RELAY_KEY: 'fixture-warm-only' }, now: () => 123,
    fetchFn: async (url, options) => {
      calls++; assert.equal(url, 'http://worldmonitor:8080/api/intelligence/v1/get-risk-scores?_wm_warm_ping=123');
      assert.equal(options.redirect, 'error'); assert.equal(options.headers['X-WorldMonitor-Key'], 'fixture-warm-only');
      return Response.json({ ciiScores: [{ country: 'US' }] });
    },
  });
  assert.equal(result.count, 1); assert.equal(calls, 1);
  await assert.rejects(warmLocalRiskScores({ env: {}, fetchFn: () => assert.fail('missing key must not fetch') }), /not configured/);
  await assert.rejects(warmLocalRiskScores({ env: { WORLDMONITOR_RELAY_KEY: 'fixture' }, fetchFn: async () => Response.json({ ciiScores: [] }) }), /no scores/);
});
