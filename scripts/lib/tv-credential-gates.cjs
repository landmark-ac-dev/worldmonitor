'use strict';

// Docker-TV-only admission policy. Existing hosted deployments keep their
// existing credential rules. Never return credential or endpoint values here.
const FLAGS = Object.freeze({
  ais: 'WM_TV_AIS_ENABLED',
  telegram: 'WM_TV_TELEGRAM_ENABLED',
  forecasts: 'WM_TV_FORECASTS_ENABLED',
});
const REQUIRED = Object.freeze({
  ais: ['AISSTREAM_API_KEY'],
  telegram: ['TELEGRAM_API_ID', 'TELEGRAM_API_HASH', 'TELEGRAM_SESSION'],
});
const LOCAL_LLM_HOSTS = new Set(['ollama', 'llama-cpp', 'vllm', 'host.docker.internal', 'localhost', '127.0.0.1', '[::1]']);
const isTvSelfHosted = (env = process.env) => env.WM_TV_SELFHOSTED === '1';
const present = (env, key) => typeof env[key] === 'string' && env[key].trim().length > 0;

function isLocalLlmUrl(raw) {
  try {
    const url = new URL(raw);
    return ['http:', 'https:'].includes(url.protocol) && LOCAL_LLM_HOSTS.has(url.hostname)
      && !url.username && !url.password && !url.search && !url.hash
      && url.pathname.endsWith('/chat/completions');
  } catch { return false; }
}

function resolveTvSourceGate(source, env = process.env) {
  if (!Object.hasOwn(FLAGS, source)) throw new TypeError('Unknown TV source');
  if (!isTvSelfHosted(env)) return { local: false, enabled: true, reason: 'hosted-default' };
  if (env[FLAGS[source]] !== '1') return { local: true, enabled: false, reason: 'opt-in-disabled' };
  if (source === 'forecasts') {
    if (present(env, 'OPENROUTER_API_KEY')) {
      return { local: true, enabled: true, reason: 'ready', provider: 'openrouter-free' };
    }
    const missing = ['LLM_API_URL', 'LLM_API_KEY', 'LLM_MODEL'].filter(key => !present(env, key));
    if (missing.length) return { local: true, enabled: false, reason: 'credentials-missing', missing };
    if (!isLocalLlmUrl(env.LLM_API_URL)) return { local: true, enabled: false, reason: 'self-hosted-llm-url-required' };
    return { local: true, enabled: true, reason: 'ready', provider: 'generic-local' };
  }
  const missing = REQUIRED[source].filter(key => !present(env, key));
  if (missing.length) return { local: true, enabled: false, reason: 'credentials-missing', missing };
  if (source === 'telegram' && !/^[1-9][0-9]*$/.test(env.TELEGRAM_API_ID.trim())) {
    return { local: true, enabled: false, reason: 'telegram-api-id-invalid' };
  }
  return { local: true, enabled: true, reason: 'ready' };
}

function tvSourceSkipMessage(source, gate) {
  return `[TV:${source}] skipped: ${gate.reason}${gate.missing?.length ? ` (${gate.missing.join(', ')})` : ''}`;
}

module.exports = { isTvSelfHosted, isLocalLlmUrl, resolveTvSourceGate, tvSourceSkipMessage };
