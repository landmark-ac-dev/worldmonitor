#!/usr/bin/env node
// Container-only scheduling for existing seeders. Each seeder remains the owner
// of its data, last-good retention, record counts and seed-meta writes.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import tvCredentialGates from '../scripts/lib/tv-credential-gates.cjs';
const { resolveTvSourceGate } = tvCredentialGates;

export const LOCAL_REDIS_URL = 'http://redis-rest:80';
export const TV_SEED_JOBS = Object.freeze([
  Object.freeze({ name: 'aviation', script: 'seed-aviation.mjs', intervalMs: 10 * 60_000, timeoutMs: 5 * 60_000, lane: 'legacy' }),
  Object.freeze({ name: 'cyber', script: 'seed-cyber-threats.mjs', intervalMs: 60 * 60_000, timeoutMs: 5 * 60_000, lane: 'legacy' }),
  // The bulk materializer owns gdelt-intel too. Never run its retired DOC-API
  // predecessor beside it against the same canonical keys.
  Object.freeze({ name: 'gdelt', script: 'seed-gdelt-bulk-materializer.mjs', intervalMs: 15 * 60_000, timeoutMs: 4 * 60_000, lane: 'feeds', jitter: 0.1 }),
  Object.freeze({ name: 'security-advisories', script: 'seed-security-advisories.mjs', intervalMs: 45 * 60_000, timeoutMs: 90_000, lane: 'feeds', jitter: 0.1 }),
  Object.freeze({ name: 'gpsjam', script: 'fetch-gpsjam.mjs', args: ['--output', '/tmp/gpsjam-latest.json'], intervalMs: 6 * 60 * 60_000, timeoutMs: 90_000, lane: 'feeds', jitter: 0.1 }),
  Object.freeze({ name: 'unrest', script: 'seed-unrest-events.mjs', after: ['gdelt'], intervalMs: 15 * 60_000, timeoutMs: 90_000, lane: 'feeds', jitter: 0.1 }),
  Object.freeze({ name: 'prediction-markets', script: 'seed-prediction-markets.mjs', intervalMs: 30 * 60_000, timeoutMs: 3 * 60_000, lane: 'feeds', jitter: 0.1 }),
  // Anonymous adsb.lol currently permits 500/day. Four minutes is <=360/day,
  // before positive jitter/backoff; one global request, no paid supplements.
  Object.freeze({ name: 'military', script: 'seed-military-flights.mjs', intervalMs: 4 * 60_000, timeoutMs: 90_000, lane: 'signals', jitter: 0.1 }),
  Object.freeze({ name: 'military-cii', script: 'seed-military-cii.mjs', after: ['military'], intervalMs: 5 * 60_000, timeoutMs: 150_000, lane: 'signals', jitter: 0.1 }),
  Object.freeze({ name: 'cross-source-signals', script: 'seed-cross-source-signals.mjs', after: ['gdelt', 'security-advisories', 'unrest', 'military'], intervalMs: 5 * 60_000, timeoutMs: 90_000, lane: 'signals', jitter: 0.1 }),
  Object.freeze({ name: 'cii', module: 'docker/tv-warm-risk-scores.mjs', after: ['cross-source-signals', 'military-cii'], intervalMs: 8 * 60_000, timeoutMs: 75_000, lane: 'signals', jitter: 0.1 }),
  Object.freeze({ name: 'ucdp', script: 'seed-ucdp-events.mjs', credentials: ['UCDP_ACCESS_TOKEN'], intervalMs: 60 * 60_000, timeoutMs: 5 * 60_000, lane: 'feeds', jitter: 0.1 }),
  Object.freeze({ name: 'internet-outages', script: 'seed-internet-outages.mjs', credentials: ['CLOUDFLARE_API_TOKEN'], intervalMs: 15 * 60_000, timeoutMs: 3 * 60_000, lane: 'feeds', jitter: 0.1 }),
  // FIRMS has 27 paced regions and an existing 40-minute bounded fetch budget.
  // Its dedicated lane never holds aviation, cyber or the keyless collectors.
  Object.freeze({ name: 'fires', script: 'seed-fire-detections.mjs', credentials: ['NASA_FIRMS_API_KEY'], intervalMs: 30 * 60_000, timeoutMs: 44 * 60_000, lane: 'fires', jitter: 0.1 }),
  Object.freeze({ name: 'forecasts', script: 'seed-forecasts.mjs', optInFlag: 'WM_TV_FORECASTS_ENABLED', after: ['cross-source-signals'], intervalMs: 60 * 60_000, timeoutMs: 5 * 60_000, lane: 'feeds', jitter: 0.1 }),
]);
const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** Do not inherit production credentials, provider keys or an alternate env file. */
export function localSeedEnvironment(env) {
  let url;
  try { url = new URL(env.UPSTASH_REDIS_REST_URL); } catch { /* rejected below */ }
  if (!url || url.protocol !== 'http:' || url.hostname !== 'redis-rest' || (url.port && url.port !== '80')
    || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('TV seed runner requires the Compose Redis REST service at http://redis-rest:80');
  }
  if (!env.UPSTASH_REDIS_REST_TOKEN?.trim()) throw new Error('TV seed runner requires the local Redis REST token');
  return {
    PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    NODE_ENV: 'production',
    NODE_OPTIONS: '--max-old-space-size=384 --dns-result-order=ipv4first',
    UPSTASH_REDIS_REST_URL: LOCAL_REDIS_URL,
    UPSTASH_REDIS_REST_TOKEN: env.UPSTASH_REDIS_REST_TOKEN,
    UPSTASH_ALLOW_INSECURE_HTTP: 'true',
    // Existing seeders use loadEnvFile(). Its supported explicit file override
    // reads this empty Linux file and stops; no checkout .env.local is loaded.
    WM_SEED_ENV_FILE: '/dev/null',
    WM_TV_SELFHOSTED: '1',
  };
}

export function environmentForJob(env, job) {
  const safe = localSeedEnvironment(env);
  // Internal warm credential goes only to its fixed local RPC, never to a provider.
  if (job.name === 'cii' && env.WORLDMONITOR_RELAY_KEY?.trim()) safe.WORLDMONITOR_RELAY_KEY = env.WORLDMONITOR_RELAY_KEY;
  if (job.name === 'military-cii') {
    safe.WS_RELAY_URL = 'http://ais-relay:3004';
    safe.WM_TV_AIS_ENABLED = env.WM_TV_AIS_ENABLED === '1' ? '1' : '0';
    if (env.RELAY_SHARED_SECRET?.trim()) safe.RELAY_SHARED_SECRET = env.RELAY_SHARED_SECRET;
  }
  if (job.name === 'prediction-markets' && env.WM_TV_KALSHI_AUTHORIZED === '1') safe.WM_TV_KALSHI_AUTHORIZED = '1';
  for (const name of job.credentials ?? []) if (env[name]?.trim()) safe[name] = env[name];
  if (job.name === 'forecasts') {
    for (const name of ['WM_TV_FORECASTS_ENABLED', 'OPENROUTER_API_KEY', 'LLM_API_URL', 'LLM_API_KEY', 'LLM_MODEL']) {
      if (env[name]?.trim()) safe[name] = env[name];
    }
  }
  return safe;
}

export function jobSkipReason(env, job) {
  if (job.name === 'forecasts') {
    const gate = resolveTvSourceGate('forecasts', { ...env, WM_TV_SELFHOSTED: '1' });
    if (!gate.enabled) return `${gate.reason}${gate.missing?.length ? `: ${gate.missing.join(', ')}` : ''}`;
  }
  const missing = (job.credentials ?? []).filter(name => !env[name]?.trim());
  return missing.length ? `configure ${missing.join(', ')}` : null;
}

/** Resolve only after child close, including after timeout: jobs cannot overlap. */
export function runSeedChild(job, {
  env, signal, spawnChild = spawn, timers = globalThis, killGraceMs = 5_000,
}) {
  if (signal.aborted) return Promise.resolve({ code: null, signal: null, aborted: true, timedOut: false });
  return new Promise((done) => {
    let child;
    let settled = false;
    let terminating = false;
    let timedOut = false;
    let aborted = false;
    let spawnError = false;
    let deadline;
    let killTimer;
    const cleanup = () => {
      if (deadline !== undefined) timers.clearTimeout(deadline);
      if (killTimer !== undefined) timers.clearTimeout(killTimer);
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (code, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      done({ code, signal: exitSignal, aborted, timedOut, spawnError });
    };
    const terminate = () => {
      if (settled || terminating) return;
      terminating = true;
      child.kill('SIGTERM');
      if (!settled) killTimer = timers.setTimeout(() => { if (!settled) child.kill('SIGKILL'); }, killGraceMs);
    };
    const onAbort = () => { aborted = true; terminate(); };
    try {
      child = spawnChild(process.execPath, [job.module ? resolve(ROOT, job.module) : resolve(ROOT, 'scripts', job.script), ...(job.args ?? [])], {
        cwd: ROOT, env, stdio: 'inherit', shell: false,
      });
    } catch {
      spawnError = true;
      finish(null, null);
      return;
    }
    child.once('error', () => { spawnError = true; });
    child.once('close', (code, exitSignal) => finish(code, exitSignal));
    deadline = timers.setTimeout(() => { timedOut = true; terminate(); }, job.timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

export async function runTvSeedLoop({
  env, signal, jobs = TV_SEED_JOBS, runChild = runSeedChild, now = Date.now,
  wait = (ms, abortSignal) => sleep(ms, undefined, { signal: abortSignal }), logger = console, random = Math.random,
}) {
  localSeedEnvironment(env);
  // Independent bounded lanes keep long new providers from changing the
  // existing aviation/cyber loop. One child per lane, never overlapping itself.
  const attempted = new Set();
  const lanes = [...new Set(jobs.map(job => job.lane ?? 'feeds'))];
  await Promise.all(lanes.map(async lane => {
  const laneJobs = jobs.filter(job => (job.lane ?? 'feeds') === lane);
  const nextRun = new Map(laneJobs.map(job => [job.name, 0]));
  const failures = new Map();
  while (!signal.aborted) {
    for (const job of laneJobs) {
      if (signal.aborted) break;
      if (now() < nextRun.get(job.name)) continue;
      if (job.after?.some(name => !attempted.has(name))) continue;
      const skip = jobSkipReason(env, job);
      logger.log(`[tv-seeds] ${skip ? 'SKIPPED' : 'starting'} ${job.name}${skip ? `: ${skip}` : ''}`);
      const result = skip ? { code: 0 } : await runChild(job, { env: environmentForJob(env, job), signal });
      // Schedule from completion. Failed jobs wait too: no catch-up storm or
      // tight restart loop when an upstream provider or local Redis is down.
      attempted.add(job.name);
      const failed = result.timedOut || result.spawnError || result.code !== 0;
      const count = failed ? (failures.get(job.name) ?? 0) + 1 : 0;
      failures.set(job.name, count);
      // Legacy timing stays byte-for-byte equivalent: no jitter or backoff.
      const backoff = job.jitter ? Math.min(4, 2 ** Math.min(count, 2)) : 1;
      const jitter = job.intervalMs * (job.jitter ?? 0) * Math.max(0, Math.min(1, random()));
      nextRun.set(job.name, now() + job.intervalMs * backoff + jitter);
      const outcome = result.aborted ? 'stopped' : result.timedOut ? 'timed out'
        : result.spawnError ? 'could not start' : result.code === 0 ? 'completed' : `exited ${result.code ?? result.signal}`;
      logger.log(`[tv-seeds] ${job.name} ${outcome}; freshness remains owned by seed-meta`);
    }
    if (signal.aborted) break;
    const readyTimes = laneJobs.filter(job => !job.after?.some(name => !attempted.has(name))).map(job => nextRun.get(job.name));
    const delay = readyTimes.length ? Math.max(1, Math.min(...readyTimes) - now()) : 1_000;
    try { await wait(delay, signal); } catch (error) { if (!signal.aborted) throw error; }
  }
  }));
}

export function dryRunPlan() {
  return TV_SEED_JOBS.map(job => ({ name: job.name, entry: job.module ?? `scripts/${job.script}`,
    args: job.args ?? [], intervalMs: job.intervalMs, timeoutMs: job.timeoutMs,
    lane: job.lane, jitter: job.jitter ?? 0, after: job.after ?? [], requires: job.credentials ?? [], optInFlag: job.optInFlag ?? null }));
}

async function main() {
  if (process.argv.includes('--dry-run')) {
    console.log(JSON.stringify({ dryRun: true, network: false, jobs: dryRunPlan() }, null, 2)); return;
  }
  if (process.platform !== 'linux') throw new Error('Run TV seed scheduling inside its Linux Docker service');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try { await runTvSeedLoop({ env: process.env, signal: controller.signal }); }
  finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`[tv-seeds] ${error.message}`); process.exitCode = 1; });
}
