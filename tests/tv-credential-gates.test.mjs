import test from 'node:test';
import assert from 'node:assert/strict';
import gates from '../scripts/lib/tv-credential-gates.cjs';

const { resolveTvSourceGate, isLocalLlmUrl, tvSourceSkipMessage } = gates;
const local = { WM_TV_SELFHOSTED: '1' };
const credentials = {
  AISSTREAM_API_KEY: 'fixture-ais-secret',
  TELEGRAM_API_ID: '1234', TELEGRAM_API_HASH: 'fixture-hash-secret', TELEGRAM_SESSION: 'fixture-session-secret',
  OPENROUTER_API_KEY: 'fixture-openrouter-secret',
};

test('hosted mode retains existing source admission without requiring TV flags', () => {
  for (const source of ['ais', 'telegram', 'forecasts']) {
    assert.deepEqual(resolveTvSourceGate(source, {}), { local: false, enabled: true, reason: 'hosted-default' });
  }
});

test('every credentialed TV source stays off even when credentials are inherited', () => {
  for (const source of ['ais', 'telegram', 'forecasts']) {
    const gate = resolveTvSourceGate(source, { ...local, ...credentials });
    assert.equal(gate.enabled, false);
    assert.equal(gate.reason, 'opt-in-disabled');
    assert.ok(!tvSourceSkipMessage(source, gate).includes('secret'));
  }
});

test('strict opt-in plus missing or blank credentials skips without values', () => {
  for (const [source, flag] of [['ais', 'WM_TV_AIS_ENABLED'], ['telegram', 'WM_TV_TELEGRAM_ENABLED'], ['forecasts', 'WM_TV_FORECASTS_ENABLED']]) {
    assert.equal(resolveTvSourceGate(source, { ...local, ...credentials, [flag]: 'true' }).enabled, false);
    const gate = resolveTvSourceGate(source, { ...local, [flag]: '1' });
    assert.equal(gate.enabled, false);
    assert.equal(gate.reason, 'credentials-missing');
    assert.ok(tvSourceSkipMessage(source, gate).includes('skipped'));
  }
  assert.equal(resolveTvSourceGate('ais', { ...local, WM_TV_AIS_ENABLED: '1', VITE_AISSTREAM_API_KEY: 'fixture-secret' }).enabled, false);
  assert.equal(resolveTvSourceGate('ais', { ...local, WM_TV_AIS_ENABLED: '1', AISSTREAM_API_KEY: '  ' }).enabled, false);
});

test('AIS and Telegram admit only complete, explicitly selected local credentials', () => {
  assert.equal(resolveTvSourceGate('ais', { ...local, ...credentials, WM_TV_AIS_ENABLED: '1' }).enabled, true);
  const env = { ...local, ...credentials, WM_TV_TELEGRAM_ENABLED: '1' };
  assert.equal(resolveTvSourceGate('telegram', env).enabled, true);
  for (const key of ['TELEGRAM_API_ID', 'TELEGRAM_API_HASH', 'TELEGRAM_SESSION']) {
    assert.equal(resolveTvSourceGate('telegram', { ...env, [key]: '' }).enabled, false);
  }
  assert.equal(resolveTvSourceGate('telegram', { ...env, TELEGRAM_API_ID: 'not-a-number' }).reason, 'telegram-api-id-invalid');
});

test('forecasts admit a free-only key path or a complete local endpoint, never arbitrary paid URLs', () => {
  const env = { ...local, WM_TV_FORECASTS_ENABLED: '1' };
  assert.equal(resolveTvSourceGate('forecasts', { ...env, OPENROUTER_API_KEY: 'fixture-key' }).provider, 'openrouter-free');
  const generic = { ...env, LLM_API_URL: 'http://host.docker.internal:11434/v1/chat/completions', LLM_API_KEY: 'fixture-local-key', LLM_MODEL: 'fixture-local-model' };
  assert.equal(resolveTvSourceGate('forecasts', generic).provider, 'generic-local');
  for (const key of ['LLM_API_URL', 'LLM_API_KEY', 'LLM_MODEL']) {
    assert.equal(resolveTvSourceGate('forecasts', { ...generic, [key]: '' }).enabled, false);
  }
  for (const url of ['https://api.openai.com/v1/chat/completions', 'https://openrouter.ai/api/v1/chat/completions', 'http://user:secret@ollama/v1/chat/completions', 'http://ollama/v1/chat/completions?key=secret', 'http://ollama.evil.test/v1/chat/completions']) {
    assert.equal(isLocalLlmUrl(url), false);
    assert.equal(resolveTvSourceGate('forecasts', { ...generic, LLM_API_URL: url }).enabled, false);
  }
});
