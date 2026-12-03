import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { LOCAL_REDIS_URL, TV_SEED_JOBS, localSeedEnvironment, environmentForJob, jobSkipReason, dryRunPlan, runSeedChild, runTvSeedLoop } from '../docker/tv-seed-runner.mjs';

const env = { UPSTASH_REDIS_REST_URL: LOCAL_REDIS_URL, UPSTASH_REDIS_REST_TOKEN: 'fake-local-test-token' };

test('only the local Compose Redis target and its explicit token reach existing seeders', () => {
  for (const url of ['https://hosted.upstash.io', 'http://localhost:8079', 'http://redis-rest:81',
    'http://redis-rest/path', 'http://user:secret@redis-rest', 'http://redis-rest?token=secret', 'http://redis-rest#fragment']) {
    assert.throws(() => localSeedEnvironment({ ...env, UPSTASH_REDIS_REST_URL: url }), /Compose Redis REST/);
  }
  assert.throws(() => localSeedEnvironment({ ...env, UPSTASH_REDIS_REST_TOKEN: '' }), /local Redis REST token/);
  const result = localSeedEnvironment({ ...env,
    AVIATIONSTACK_API: 'fake-paid-key', OTX_API_KEY: 'fake-provider-key',
    WM_SEED_ENV_FILE: '/other/.env.local', AXIOM_API_TOKEN: 'fake-telemetry-key',
    NODE_OPTIONS: '--import=unexpected-module',
  });
  assert.equal(result.UPSTASH_REDIS_REST_URL, LOCAL_REDIS_URL);
  assert.equal(result.UPSTASH_REDIS_REST_TOKEN, env.UPSTASH_REDIS_REST_TOKEN);
  assert.equal(result.WM_SEED_ENV_FILE, '/dev/null');
  assert.equal(result.AVIATIONSTACK_API, undefined);
  assert.equal(result.OTX_API_KEY, undefined);
  assert.equal(result.AXIOM_API_TOKEN, undefined);
  assert.doesNotMatch(result.NODE_OPTIONS, /unexpected/);
});

test('scheduler serializes immediate boot jobs, continues after failure and respects separate cadences', async () => {
  const controller = new AbortController();
  let now = 0;
  let running = 0;
  const starts = [];
  const logs = [];
  const legacy = TV_SEED_JOBS.filter(job => job.lane === 'legacy');
  await runTvSeedLoop({ env, jobs: legacy, signal: controller.signal, now: () => now,
    logger: { log: line => logs.push(line) },
    runChild: async (job, options) => {
      assert.equal(running, 0, 'a previous child must have completed');
      assert.equal(options.env.UPSTASH_REDIS_REST_URL, LOCAL_REDIS_URL);
      running += 1;
      starts.push({ name: job.name, at: now });
      await Promise.resolve();
      now += 5;
      running -= 1;
      return { code: job.name === 'aviation' ? 1 : 0 };
    },
    wait: async ms => {
      assert.equal(running, 0);
      assert.ok(ms > 0);
      now += ms;
      if (now > 61 * 60_000) controller.abort();
    },
  });
  assert.deepEqual(starts.slice(0, 2).map(entry => entry.name), ['aviation', 'cyber']);
  for (const job of legacy) {
    const executions = starts.filter(entry => entry.name === job.name);
    assert.ok(executions.length >= 2, `${job.name} must recur`);
    for (let i = 1; i < executions.length; i += 1) {
      assert.ok(executions[i].at - executions[i - 1].at >= job.intervalMs);
    }
  }
  assert.ok(logs.some(line => line.includes('aviation exited 1')));
  assert.ok(logs.some(line => line.includes('cyber completed')));
});

function childHarness() {
  const child = new EventEmitter();
  const killed = [];
  const timers = new Map();
  let id = 0;
  child.kill = signal => { killed.push(signal); return true; };
  return { child, killed, timers, clock: {
    setTimeout: (callback, delay) => { timers.set(++id, { callback, delay }); return id; },
    clearTimeout: timerId => timers.delete(timerId),
  } };
}

test('timeout escalates TERM to KILL and waits for close before the next seed can start', async () => {
  const h = childHarness();
  const controller = new AbortController();
  let closed = false;
  const result = runSeedChild({ script: 'seed-aviation.mjs', timeoutMs: 100 }, {
    env: localSeedEnvironment(env), signal: controller.signal, timers: h.clock, killGraceMs: 5,
    spawnChild: (command, args, options) => {
      assert.equal(command, process.execPath);
      assert.match(args[0], /scripts[/\\]seed-aviation\.mjs$/);
      assert.equal(options.shell, false);
      return h.child;
    },
  }).then(value => { closed = true; return value; });
  [...h.timers.values()].find(timer => timer.delay === 100).callback();
  assert.deepEqual(h.killed, ['SIGTERM']);
  [...h.timers.values()].find(timer => timer.delay === 5).callback();
  assert.deepEqual(h.killed, ['SIGTERM', 'SIGKILL']);
  await Promise.resolve();
  assert.equal(closed, false);
  h.child.emit('close', null, 'SIGKILL');
  assert.deepEqual(await result, { code: null, signal: 'SIGKILL', aborted: false, timedOut: true, spawnError: false });
  assert.equal(h.timers.size, 0);
  controller.abort();
  assert.equal(h.killed.length, 2);
});

test('shutdown terminates the running seed and never starts another scheduled job', async () => {
  const h = childHarness();
  const controller = new AbortController();
  const pending = runSeedChild({ script: 'seed-cyber-threats.mjs', timeoutMs: 100 }, {
    env: localSeedEnvironment(env), signal: controller.signal, timers: h.clock, spawnChild: () => h.child,
  });
  controller.abort();
  assert.deepEqual(h.killed, ['SIGTERM']);
  h.child.emit('close', null, 'SIGTERM');
  assert.equal((await pending).aborted, true);

  const loopController = new AbortController();
  const starts = [];
  await runTvSeedLoop({ env, jobs: TV_SEED_JOBS.filter(job => job.lane === 'legacy'), signal: loopController.signal, logger: { log() {} },
    runChild: async job => { starts.push(job.name); loopController.abort(); return { code: 0, aborted: true }; },
    wait: async () => assert.fail('shutdown must not wait for another job'),
  });
  assert.deepEqual(starts, ['aviation']);
});

test('a child spawn failure is reported only after close', async () => {
  const h = childHarness();
  const controller = new AbortController();
  const pending = runSeedChild({ script: 'seed-cyber-threats.mjs', timeoutMs: 100 }, {
    env: localSeedEnvironment(env), signal: controller.signal, timers: h.clock, spawnChild: () => h.child,
  });
  h.child.emit('error', new Error('fixture spawn failure'));
  h.child.emit('close', -2, null);
  assert.equal((await pending).spawnError, true);
  assert.equal(h.timers.size, 0);
});

test('Compose keeps the recurrent seeds private, local and free of provider credentials', () => {
  const root = new URL('../', import.meta.url);
  const compose = parse(readFileSync(new URL('docker-compose.yml', root), 'utf8'));
  const seeds = compose.services['tv-seeds'];
  assert.equal(seeds.build.dockerfile, 'docker/Dockerfile.tv-seeds');
  assert.equal(seeds.environment.UPSTASH_REDIS_REST_URL, LOCAL_REDIS_URL);
  assert.match(seeds.environment.UPSTASH_REDIS_REST_TOKEN, /^\$\{REDIS_TOKEN:\?/);
  assert.equal(seeds.environment.WM_TV_KALSHI_AUTHORIZED, '${WM_TV_KALSHI_AUTHORIZED:-0}');
  assert.match(seeds.environment.WORLDMONITOR_RELAY_KEY, /RELAY_SHARED_SECRET/);
  assert.equal(seeds.env_file, undefined, 'never load all operator/provider credentials');
  assert.equal(seeds.ports, undefined);
  assert.equal(seeds.env_file, undefined);
  assert.equal(seeds.volumes, undefined);
  assert.equal(seeds.restart, 'unless-stopped');
  assert.equal(seeds.init, true);
  const image = readFileSync(new URL('docker/Dockerfile.tv-seeds', root), 'utf8');
  assert.match(image, /npm ci --prefix scripts/);
  assert.match(image, /COPY scripts\/ \.\/scripts\//);
  assert.match(image, /COPY src\/config\/airports\.ts/);
  assert.match(image, /USER node/);
});

test('all keyless schedules execute with fixtures in producer order; dry-run has no environment values', async () => {
  const controller = new AbortController(); const starts = []; let clock = 0;
  const jobs = TV_SEED_JOBS.filter(job => !job.credentials && !job.optInFlag).map(job => ({ ...job, lane: 'fixture' }));
  await runTvSeedLoop({ env, jobs, signal: controller.signal, now: () => clock, random: () => 0,
    logger: { log() {} }, runChild: async job => { starts.push(job.name); return { code: 0 }; },
    wait: async ms => { clock += ms; controller.abort(); },
  });
  assert.deepEqual(starts, jobs.map(job => job.name));
  for (const name of ['unrest', 'cross-source-signals', 'cii']) {
    const job = jobs.find(j => j.name === name);
    for (const upstream of job.after) assert.ok(starts.indexOf(upstream) < starts.indexOf(name));
  }
  const plan = dryRunPlan();
  assert.equal(plan.length, TV_SEED_JOBS.length);
  assert.ok(!plan.some(job => job.entry.endsWith('/seed-gdelt-intel.mjs')), 'one GDELT owner');
  assert.deepEqual(plan.find(job => job.name === 'gpsjam').args, ['--output', '/tmp/gpsjam-latest.json']);
  assert.doesNotMatch(JSON.stringify(plan), /fake-local-test-token/);
});

test('optional free-key schedules skip before spawning and pass only their own credentials', async () => {
  const optional = TV_SEED_JOBS.filter(job => job.credentials);
  const controller = new AbortController(); const logs = [];
  await runTvSeedLoop({ env, jobs: optional.map(job => ({ ...job, lane: 'fixture' })), signal: controller.signal,
    logger: { log: line => logs.push(line) }, runChild: async () => assert.fail('missing keys must not spawn'),
    wait: async () => controller.abort(),
  });
  assert.equal(logs.filter(line => line.includes('SKIPPED')).length, optional.length);
  const allKeys = Object.fromEntries(optional.flatMap(job => job.credentials).map(name => [name, `fixture-${name}`]));
  for (const job of optional) {
    assert.equal(jobSkipReason({ ...env, ...allKeys }, job), null);
    const child = environmentForJob({ ...env, ...allKeys }, job);
    for (const name of Object.keys(allKeys)) assert.equal(child[name], job.credentials.includes(name) ? allKeys[name] : undefined);
  }
  assert.equal(optional.find(job => job.name === 'fires').lane, 'fires');
  assert.ok(optional.find(job => job.name === 'fires').timeoutMs > 40 * 60_000);
});

test('every schedule can run with fixture credentials; LLM keys remain forecast-only', async () => {
  const fake = { ...env, UCDP_ACCESS_TOKEN: 'fixture-ucdp', NASA_FIRMS_API_KEY: 'fixture-firms',
    CLOUDFLARE_API_TOKEN: 'fixture-radar', WM_TV_FORECASTS_ENABLED: '1', OPENROUTER_API_KEY: 'fixture-free-only',
    LLM_API_KEY: 'fixture-unused-generic', LLM_API_URL: 'https://paid.invalid/v1/chat/completions', LLM_MODEL: 'fixture-paid',
    AXIOM_API_TOKEN: 'fixture-never-forward', CLOUDFLARE_R2_ACCESS_KEY_ID: 'fixture-never-forward' };
  const controller = new AbortController(); const starts = [];
  const jobs = TV_SEED_JOBS.map(job => ({ ...job, lane: 'fixture' }));
  await runTvSeedLoop({ env: fake, jobs, signal: controller.signal, logger: { log() {} },
    runChild: async (job, options) => {
      starts.push(job.name);
      assert.equal(options.env.OPENROUTER_API_KEY, job.name === 'forecasts' ? fake.OPENROUTER_API_KEY : undefined);
      assert.equal(options.env.AXIOM_API_TOKEN, undefined); assert.equal(options.env.CLOUDFLARE_R2_ACCESS_KEY_ID, undefined);
      return { code: 0 };
    }, wait: async () => controller.abort(),
  });
  assert.deepEqual(starts, jobs.map(job => job.name));
  assert.equal(jobSkipReason(fake, { name: 'forecasts' }), null);
  assert.match(jobSkipReason({ ...fake, WM_TV_FORECASTS_ENABLED: '0' }, { name: 'forecasts' }), /opt-in-disabled/);
});

test('Compose credentialed sources are opt-in and never activate paid app/relay LLM paths', () => {
  const compose = parse(readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8'));
  const app = compose.services.worldmonitor.environment;
  const relay = compose.services['ais-relay'].environment;
  const seeds = compose.services['tv-seeds'].environment;
  assert.equal(relay.WM_TV_SELFHOSTED, '1');
  for (const name of ['WM_TV_AIS_ENABLED', 'WM_TV_TELEGRAM_ENABLED']) assert.equal(relay[name], `\u0024{${name}:-0}`);
  assert.equal(seeds.WM_TV_FORECASTS_ENABLED, '${WM_TV_FORECASTS_ENABLED:-0}');
  for (const name of ['OPENROUTER_API_KEY', 'LLM_API_KEY', 'LLM_API_URL', 'LLM_MODEL']) {
    assert.equal(app[name], undefined); assert.equal(relay[name], undefined); assert.ok(seeds[name]);
  }
  for (const name of ['ACLED_EMAIL', 'ACLED_PASSWORD', 'ACLED_ACCESS_TOKEN', 'AVIATIONSTACK_API']) {
    assert.equal(app[name], undefined); assert.equal(relay[name], undefined); assert.equal(seeds[name], undefined);
  }
  const dockerfile = readFileSync(new URL('../Dockerfile.relay', import.meta.url), 'utf8');
  assert.match(dockerfile, /COPY scripts\/lib\/tv-credential-gates\.cjs/);
});

test('a hung new provider cannot block the existing legacy lane', async () => {
  const controller = new AbortController(); const starts = []; let release;
  const hung = new Promise(resolve => { release = resolve; });
  await runTvSeedLoop({ env, jobs: [
    { name: 'aviation', script: 'fixture', lane: 'legacy', intervalMs: 100 },
    { name: 'cyber', script: 'fixture', lane: 'legacy', intervalMs: 100 },
    { name: 'new-provider', script: 'fixture', lane: 'feeds', intervalMs: 100 },
  ], signal: controller.signal, logger: { log() {} },
    runChild: async job => {
      starts.push(job.name);
      if (job.name === 'new-provider') return hung;
      if (job.name === 'cyber') { controller.abort(); release({ code: null, aborted: true }); }
      return { code: 0 };
    }, wait: async () => assert.fail('must finish without awaiting the hung provider'),
  });
  assert.ok(starts.includes('new-provider'));
  assert.ok(starts.includes('cyber'));
});

test('new jobs use bounded positive jitter and failure backoff while credentials remain scoped', async () => {
  const controller = new AbortController(); let clock = 0; const starts = [];
  await runTvSeedLoop({ env, jobs: [{ name: 'fixture', intervalMs: 100, jitter: 0.1 }], signal: controller.signal,
    now: () => clock, random: () => 0.5, logger: { log() {} },
    runChild: async () => { starts.push(clock); return { code: starts.length === 1 ? 1 : 0 }; },
    wait: async ms => { clock += ms; if (starts.length === 3) controller.abort(); },
  });
  assert.deepEqual(starts, [0, 205, 310]);
  const parent = { ...env, WORLDMONITOR_RELAY_KEY: 'fixture-warm-secret', RELAY_SHARED_SECRET: 'fixture-relay-secret',
    WM_TV_AIS_ENABLED: '1', WM_TV_KALSHI_AUTHORIZED: '1', ACLED_ACCESS_TOKEN: 'fixture-forbidden' };
  assert.equal(environmentForJob(parent, { name: 'cii' }).WORLDMONITOR_RELAY_KEY, 'fixture-warm-secret');
  assert.equal(environmentForJob(parent, { name: 'military' }).WORLDMONITOR_RELAY_KEY, undefined);
  assert.equal(environmentForJob(parent, { name: 'prediction-markets' }).WM_TV_KALSHI_AUTHORIZED, '1');
  assert.equal(environmentForJob(parent, { name: 'unrest' }).ACLED_ACCESS_TOKEN, undefined);
  for (const job of TV_SEED_JOBS) {
    const child = environmentForJob(parent, job);
    assert.equal(child.RELAY_SHARED_SECRET, job.name === 'military-cii' ? parent.RELAY_SHARED_SECRET : undefined);
    assert.equal(child.WS_RELAY_URL, job.name === 'military-cii' ? 'http://ais-relay:3004' : undefined);
    assert.equal(child.WM_TV_AIS_ENABLED, job.name === 'military-cii' ? '1' : undefined);
  }
});
