import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// This public RPC owns CII computation and its history in this install's Redis.
// Never warm api.worldmonitor.app: that would update somebody else's cache.
export async function warmLocalRiskScores({ fetchFn = globalThis.fetch, now = Date.now, env = process.env } = {}) {
  const key = env.WORLDMONITOR_RELAY_KEY?.trim();
  if (!key) throw new Error('Local CII warm credential is not configured');
  const response = await fetchFn(`http://worldmonitor:8080/api/intelligence/v1/get-risk-scores?_wm_warm_ping=${now()}`, {
    headers: { 'User-Agent': 'WorldMonitor-Selfhost/1.0', Accept: 'application/json', 'X-WorldMonitor-Key': key },
    signal: AbortSignal.timeout(60_000), redirect: 'error',
  });
  if (!response.ok) throw new Error(`Local CII RPC HTTP ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data.ciiScores) || !data.ciiScores.length) throw new Error('Local CII has no scores yet');
  return { count: data.ciiScores.length };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  warmLocalRiskScores().then(result => console.log(`[tv-seeds] local CII: ${result.count} scores`))
    .catch(error => { console.error(`[tv-seeds] ${error.message}`); process.exitCode = 1; });
}
