import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');
const NOW = Date.parse('2026-12-03T18:00:00Z');
function actualFunction(name) {
  const match = source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm'));
  assert.ok(match, `actual relay function ${name} must exist`);
  return match[0];
}
function actualConst(name) {
  const match = source.match(new RegExp(`^const ${name} = [\\s\\S]*?;`, 'm'));
  assert.ok(match, `actual relay constant ${name} must exist`);
  return match[0];
}

function fixture({ cached = null, vessels = [], local = true, upstreamFlights = [] } = {}) {
  const reads = [], writes = [], providerCalls = [], logs = [];
  const constants = ['POSTURE_THEATERS', 'NAVAL_PREFIX_RE', 'THEATER_POSTURE_SOURCE_COUNT_KEYS', 'theaterPostureSourceCounts',
    'THEATER_POSTURE_LOCK_KEY', 'THEATER_POSTURE_LOCK_TTL_SECONDS', 'THEATER_POSTURE_LIVE_KEY', 'THEATER_POSTURE_STALE_KEY',
    'THEATER_POSTURE_BACKUP_KEY', 'THEATER_POSTURE_LIVE_TTL', 'THEATER_POSTURE_STALE_TTL', 'THEATER_POSTURE_BACKUP_TTL'];
  const functions = ['envelopeRead', 'isStrictMilitaryVessel', 'countMilitaryVesselsInBounds', 'calculateTheaterPostures', 'seedTheaterPosture'];
  class FixtureDate extends Date {
    constructor(...args) { super(...(args.length ? args : [NOW])); }
    static now() { return NOW; }
  }
  const forbidden = name => async () => { providerCalls.push(name); throw new Error(`Unexpected provider ${name}`); };
  const api = runInNewContext(`
    ${constants.map(actualConst).join('\n')}
    let theaterPostureEmptyRejections = 0, theaterPostureLastRun = null;
    ${functions.map(actualFunction).join('\n')}
    ({ run: seedTheaterPosture, stats: theaterPostureSourceCounts,
      last: () => theaterPostureLastRun, theaters: POSTURE_THEATERS });
  `, {
    Date: FixtureDate, isTvSelfHosted: () => local,
    candidateReports: new Map(vessels.map((vessel, index) => [String(index), vessel])),
    upstashGet: async key => { reads.push(key); return cached; },
    upstashSetNx: async () => 'new',
    upstashReleaseLockIfOwner: async () => true,
    envelopeWrite: async (key, payload, ttl, meta) => { writes.push({ key, payload, ttl, meta }); return true; },
    upstashSet: async (key, payload) => { writes.push({ key, payload }); return true; },
    fetchTheaterFlightsFromAdsbLol: local ? forbidden('adsb.lol') : async () => { providerCalls.push('adsb.lol'); return upstreamFlights; },
    fetchTheaterFlightsFromWingbits: forbidden('wingbits'), fetchTheaterFlightsFromOpenSky: forbidden('opensky'), fetch: forbidden('fetch'),
    theaterDetectAircraftType: () => 'unknown',
    crypto: { randomBytes: () => ({ toString: () => 'fixture-id' }) },
    console: { log: message => { logs.push(message); }, warn: message => { logs.push(message); } },
  });
  return { ...api, reads, writes, providerCalls, logs };
}

const flight = (extra = {}) => ({ id: 'fixture-aircraft', callsign: 'FIXTURE', lat: 30, lon: 45,
  lastSeenMs: NOW - 30_000, onGround: false, aircraftType: 'tanker', ...extra });
const vessel = (extra = {}) => ({ name: 'USS FIXTURE', shipType: 35, lat: 30, lon: 45, timestamp: NOW - 30_000, ...extra });

test('fresh local military envelope plus real AIS candidates publishes vessel-aware posture without source requests', async () => {
  const f = fixture({ cached: { _seed: { fetchedAt: NOW }, data: { fetchedAt: NOW - 60_000, flights: [flight()] } }, vessels: [vessel()] });
  await f.run();
  assert.deepEqual(f.reads, ['military:flights:v1']);
  assert.deepEqual(f.providerCalls, []);
  const live = f.writes.find(write => write.key === 'theater-posture:sebuf:v1');
  assert.ok(live);
  assert.equal(live.payload.provider, 'local-cache');
  assert.equal(live.payload.inputOrigin, 'local-cache+ais-candidates');
  assert.equal(live.payload.flightCacheFetchedAt, NOW - 60_000);
  assert.ok(live.payload.theaters.some(theater => theater.activeFlights === 1 && theater.trackedVessels === 1));
  assert.equal(f.stats.localCache, 1);
  assert.ok(Object.values(f.stats).every(Number.isFinite));
});

test('missing, stale, future or malformed flight cache never creates fake fresh posture with no vessels', async () => {
  for (const cached of [null, { fetchedAt: NOW - 15 * 60_000 - 1, flights: [flight()] },
    { fetchedAt: NOW + 1, flights: [flight()] }, { flights: [flight()] },
    { fetchedAt: NOW, flights: [null, flight({ lat: NaN }), flight({ onGround: true }), flight({ lastSeenMs: NOW - 16 * 60_000 })] },
    { fetchedAt: NOW, flights: [flight({ lat: -80, lon: -170 })] }]) {
    const f = fixture({ cached });
    await f.run();
    assert.deepEqual(f.providerCalls, []);
    assert.equal(f.writes.length, 0);
    assert.equal(f.last().published, false);
    assert.equal(f.last().reason, 'no-input-records');
  }
});

test('stale flight cache still admits actual AIS military vessels without making up aircraft', async () => {
  const f = fixture({ cached: { fetchedAt: NOW - 16 * 60_000, flights: [flight()] }, vessels: [vessel()] });
  await f.run();
  assert.deepEqual(f.providerCalls, []);
  const live = f.writes.find(write => write.key === 'theater-posture:sebuf:v1');
  assert.equal(live.payload.provider, 'vessel-only');
  assert.ok(live.payload.theaters.some(theater => theater.trackedVessels === 1));
  assert.ok(live.payload.theaters.every(theater => theater.activeFlights === 0));
  assert.equal(f.stats.vesselOnly, 1);
});

test('15-minute cache boundary is accepted, duplicates are not counted twice, hosted aircraft source stays unchanged', async () => {
  const local = fixture({ cached: { fetchedAt: NOW - 15 * 60_000, flights: [flight(), flight()] } });
  await local.run();
  assert.equal(local.last().flightCount, 1);
  const hosted = fixture({ local: false, upstreamFlights: [flight()] });
  await hosted.run();
  assert.deepEqual(hosted.reads, []);
  assert.deepEqual(hosted.providerCalls, ['adsb.lol']);
  assert.equal(hosted.last().source, 'adsb.lol');
  assert.equal(hosted.stats.adsbLol, 1);
  assert.equal(Object.hasOwn(hosted.stats, 'localCache'), false);
});
