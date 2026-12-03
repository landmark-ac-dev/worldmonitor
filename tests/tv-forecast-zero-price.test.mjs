import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  callForecastLLM, getForecastLlmCallOptions, resolveForecastLlmProviders,
  __setForecastLlmTransportForTests, __setForecastLlmRunDeadlineForTests,
} from '../scripts/seed-forecasts.mjs';

const KEYS = ['WM_TV_SELFHOSTED', 'WM_TV_FORECASTS_ENABLED', 'OPENROUTER_API_KEY',
  'LLM_API_URL', 'LLM_API_KEY', 'LLM_MODEL', 'USAGE_TELEMETRY', 'AXIOM_API_TOKEN',
  'FORECAST_LLM_PROVIDER_ORDER', 'FORECAST_LLM_CRITICAL_PROVIDER_ORDER',
  'FORECAST_LLM_MODEL_OPENROUTER', 'FORECAST_LLM_CRITICAL_MODEL_OPENROUTER',
  'FORECAST_LLM_MARKET_IMPLICATIONS_PROVIDER_ORDER', 'FORECAST_LLM_MARKET_IMPLICATIONS_MODEL_OPENROUTER'];
let saved;
let savedFetch;
beforeEach(() => {
  savedFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Unexpected network: install the fixture transport'); };
  saved = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
  process.env.WM_TV_SELFHOSTED = '1';
  process.env.WM_TV_FORECASTS_ENABLED = '1';
  process.env.OPENROUTER_API_KEY = 'fixture-free-key';
  __setForecastLlmRunDeadlineForTests(null);
  __setForecastLlmTransportForTests(null);
});
afterEach(() => {
  globalThis.fetch = savedFetch;
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  __setForecastLlmRunDeadlineForTests(null);
  __setForecastLlmTransportForTests(null);
});
const response = (status = 200) => ({ ok: status === 200, status,
  headers: new Headers(), json: async () => ({ choices: [{ message: { content: '{"fixture":true,"evidence":"synthetic-only"}' } }] }) });

test('all local forecast stages ignore paid pins and overrides at the provider boundary', () => {
  process.env.FORECAST_LLM_PROVIDER_ORDER = 'openrouter';
  process.env.FORECAST_LLM_CRITICAL_PROVIDER_ORDER = 'openrouter';
  process.env.FORECAST_LLM_CRITICAL_MODEL_OPENROUTER = 'paid/fixture';
  process.env.FORECAST_LLM_MARKET_IMPLICATIONS_MODEL_OPENROUTER = 'paid/fixture';
  for (const stage of ['default', 'combined', 'critical_signals', 'impact_expansion', 'market_implications', 'simulation_round_1', 'simulation_round_2']) {
    const providers = resolveForecastLlmProviders({ ...getForecastLlmCallOptions(stage), modelOverrides: { 'openrouter-free': 'paid/fixture' } });
    assert.equal(providers.length, 2);
    for (const provider of providers) {
      assert.ok(provider.model.endsWith(':free'));
      assert.equal(provider.apiUrl, 'https://openrouter.ai/api/v1/chat/completions');
      assert.deepEqual(provider.extraBody.provider.max_price, { prompt: 0, completion: 0, request: 0, image: 0 });
      assert.equal(provider.extraBody.provider.allow_fallbacks, false);
    }
  }
});

test('actual request bodies and fallback attempts stay zero-price with redirects rejected', async () => {
  const calls = [];
  __setForecastLlmTransportForTests({ fetch: async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return response(calls.length === 1 ? 404 : 200);
  } });
  const result = await callForecastLLM('fixture system', 'fixture prompt', {
    ...getForecastLlmCallOptions('critical_signals'), stage: 'critical_signals', maxRetries: 0,
  });
  assert.ok(result);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.ok(call.body.model.endsWith(':free'));
    assert.deepEqual(call.body.provider.max_price, { prompt: 0, completion: 0, request: 0, image: 0 });
    assert.equal(call.options.redirect, 'error');
    assert.equal(call.body.models, undefined);
    assert.equal(call.body.plugins, undefined);
  }
});

test('disabled or unconfigured local forecasts never invoke completion transport', async () => {
  let calls = 0;
  __setForecastLlmTransportForTests({ fetch: async () => { calls++; throw new Error('network forbidden'); } });
  process.env.WM_TV_FORECASTS_ENABLED = '0';
  assert.deepEqual(resolveForecastLlmProviders(), []);
  await callForecastLLM('fixture', 'fixture');
  process.env.WM_TV_FORECASTS_ENABLED = '1';
  delete process.env.OPENROUTER_API_KEY;
  assert.deepEqual(resolveForecastLlmProviders(), []);
  await callForecastLLM('fixture', 'fixture');
  assert.equal(calls, 0);
});

test('free-provider exhaustion cannot fall back to paid overrides or an inherited remote generic endpoint', async () => {
  process.env.LLM_API_URL = 'https://paid.example.test/v1/chat/completions';
  process.env.LLM_API_KEY = 'fixture-inherited-paid-key';
  process.env.LLM_MODEL = 'fixture-paid-model';
  const calls = [];
  __setForecastLlmTransportForTests({ fetch: async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return response(404);
  } });
  const result = await callForecastLLM('fixture', 'fixture', {
    stage: 'market_implications', providerOrder: ['openrouter'],
    modelOverrides: { openrouter: 'paid/fixture', 'openrouter-free': 'paid/fixture' }, maxRetries: 0,
  });
  assert.equal(result, null);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.url === 'https://openrouter.ai/api/v1/chat/completions' && call.body.model.endsWith(':free')));
});

test('generic local route remains possible, but a remote generic endpoint is rejected', async () => {
  delete process.env.OPENROUTER_API_KEY;
  process.env.LLM_API_URL = 'http://ollama:11434/v1/chat/completions';
  process.env.LLM_API_KEY = 'fixture-local-key';
  process.env.LLM_MODEL = 'fixture-local-model';
  const calls = [];
  __setForecastLlmTransportForTests({ fetch: async (url, options) => { calls.push({ url, options }); return response(); } });
  await callForecastLLM('fixture', 'fixture', { stage: 'market_implications' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, process.env.LLM_API_URL);
  assert.equal(calls[0].options.redirect, 'error');
  process.env.LLM_API_URL = 'https://paid.example.test/v1/chat/completions';
  assert.deepEqual(resolveForecastLlmProviders(), []);
});

test('outside TV self-host mode the existing paid pins remain unchanged', () => {
  delete process.env.WM_TV_SELFHOSTED;
  const critical = getForecastLlmCallOptions('critical_signals');
  assert.deepEqual(critical.providerOrder, ['openrouter']);
  assert.equal(critical.modelOverrides.openrouter, 'google/gemini-2.5-flash');
  assert.equal(resolveForecastLlmProviders()[0].name, 'openrouter');
});
