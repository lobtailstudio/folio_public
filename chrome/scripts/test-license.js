#!/usr/bin/env node
// License logic tests — no dependencies. Loads src/extension/license.js in a VM
// with a fake chrome.storage and a fake fetch. Run: node scripts/test-license.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension', 'license.js'), 'utf8');
const PRO_BENEFIT = 'db0d51d3-a276-4811-8e1f-01fbb39cc70d';
const AI_BENEFIT = 'a184a03b-6439-47d6-9a89-53da19780968';
const LIFETIME_BENEFIT = '11111111-2222-3333-4444-555555555555'; // unknown to the code
const HOUR = 60 * 60 * 1000;

/** Fresh sandbox. `respond(path, body)` returns {status, json} | 'network' | 'html'. */
function load(respond, stored) {
  const store = { folioLicense: stored };
  const calls = [];
  const sandbox = {
    console, setTimeout, clearTimeout, AbortController,
    chrome: { storage: { local: {
      get: async (keys) => ({ [keys[0]]: store[keys[0]] }),
      set: async (o) => { Object.assign(store, o); },
      remove: async (keys) => { keys.forEach((k) => delete store[k]); },
    } } },
    fetch: async (url, init) => {
      const p = url.split('/').pop();
      calls.push(p);
      const out = respond(p, JSON.parse(init.body));
      if (out === 'network') throw new TypeError('Failed to fetch');
      if (out === 'html') return { ok: false, status: 403, json: async () => { throw new SyntaxError('html'); } };
      return { ok: out.status >= 200 && out.status < 300, status: out.status, json: async () => out.json };
    },
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return { L: sandbox.FolioLicense, store, calls };
}

const stale = (plan, hoursAgo = 13) => ({ key: 'FPRO-TEST-KEY-0001', activationId: 'act1', plan, checkedAt: Date.now() - hoursAgo * HOUR });
const granted = (benefit) => ({ status: 200, json: { status: 'granted', benefit_id: benefit } });

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('network error keeps Pro (within grace)', async () => {
  const { L, store } = load(() => 'network', stale('pro'));
  assert.strictEqual(await L.getPlan(), 'pro');
  assert.ok(store.folioLicense.failedAt, 'failedAt recorded');
  assert.strictEqual(store.folioLicense.plan, 'pro');
});

test('429 keeps AI Pro (within grace)', async () => {
  const { L } = load(() => ({ status: 429, json: { detail: 'Too many requests' } }), stale('ai_pro'));
  assert.strictEqual(await L.getPlan(), 'ai_pro');
});

test('5xx keeps Pro (within grace)', async () => {
  const { L } = load(() => ({ status: 503, json: null }), stale('pro'));
  assert.strictEqual(await L.getPlan(), 'pro');
});

test('HTML error page (proxy/WAF 403) keeps Pro', async () => {
  const { L } = load(() => 'html', stale('pro'));
  assert.strictEqual(await L.getPlan(), 'pro');
});

test('temporary error after grace expires → free', async () => {
  const { L } = load(() => 'network', stale('pro', 12 + 72 + 1));
  assert.strictEqual(await L.getPlan(), 'free');
});

test('recent temporary failure does not hit Polar again', async () => {
  const st = { ...stale('pro'), failedAt: Date.now() - 60 * 1000 };
  const { L, calls } = load(() => 'network', st);
  assert.strictEqual(await L.getPlan(), 'pro');
  assert.strictEqual(calls.length, 0);
});

test('200 + status revoked (cancel/refund) → free immediately', async () => {
  const { L, store } = load(() => ({ status: 200, json: { status: 'revoked', benefit_id: PRO_BENEFIT } }), stale('pro'));
  assert.strictEqual(await L.getPlan(), 'free');
  assert.strictEqual(store.folioLicense.plan, 'free');
});

test('200 + status disabled → free', async () => {
  const { L } = load(() => ({ status: 200, json: { status: 'disabled', benefit_id: PRO_BENEFIT } }), stale('ai_pro'));
  assert.strictEqual(await L.getPlan(), 'free');
});

test('404 not found → free', async () => {
  const { L } = load(() => ({ status: 404, json: { detail: 'Not found' } }), stale('pro'));
  assert.strictEqual(await L.getPlan(), 'free');
});

test('403 expired → free', async () => {
  const { L } = load(() => ({ status: 403, json: { detail: 'License key has expired.' } }), stale('pro'));
  assert.strictEqual(await L.getPlan(), 'free');
});

test('validate granted with known Pro benefit → pro', async () => {
  const { L } = load(() => granted(PRO_BENEFIT), stale('free'));
  assert.strictEqual(await L.getPlan(), 'pro');
});

test('validate granted with AI Pro benefit → ai_pro', async () => {
  const { L } = load(() => granted(AI_BENEFIT), stale('pro'));
  assert.strictEqual(await L.getPlan(), 'ai_pro');
});

test('validate granted with unknown (Lifetime) benefit → pro', async () => {
  const { L } = load(() => granted(LIFETIME_BENEFIT), stale('pro'));
  assert.strictEqual(await L.getPlan(), 'pro');
});

test('fresh cache: no network call', async () => {
  const { L, calls } = load(() => 'network', stale('pro', 1));
  assert.strictEqual(await L.getPlan(), 'pro');
  assert.strictEqual(calls.length, 0);
});

const activated = (benefit, extra = {}) => () => ({
  status: 200, json: { id: 'act9', license_key: { status: 'granted', benefit_id: benefit, ...extra } },
});

test('activate: Lifetime (unknown benefit) key → pro, not rejected', async () => {
  const { L, store } = load(activated(LIFETIME_BENEFIT));
  assert.deepStrictEqual({ ...(await L.activate('FPRO-LIFE-1')) }, { plan: 'pro' });
  assert.strictEqual(store.folioLicense.plan, 'pro');
});

test('activate: AI Pro benefit → ai_pro', async () => {
  const { L } = load(activated(AI_BENEFIT));
  assert.strictEqual((await L.activate('FAI-1')).plan, 'ai_pro');
});

test('activate: unknown benefit → pro', async () => {
  const { L } = load(activated('ffffffff-0000-0000-0000-000000000000'));
  assert.strictEqual((await L.activate('X-1')).plan, 'pro');
});

test('activate: key from another org → not_a_folio_key + slot released', async () => {
  const { L, calls } = load(activated(PRO_BENEFIT, { organization_id: 'other-org' }));
  await assert.rejects(L.activate('X-1'), /not_a_folio_key/);
  assert.ok(calls.includes('deactivate'));
});

test('activate: network error → readable message', async () => {
  const { L } = load(() => 'network');
  await assert.rejects(L.activate('FPRO-1'), /Could not reach the license server/);
});

test('activate: activation limit → readable message', async () => {
  const { L } = load(() => ({ status: 403, json: { detail: 'License key only supports 10 activations.' } }));
  await assert.rejects(L.activate('FPRO-1'), /maximum number of browsers/);
});

test('activate: revoked key → readable message', async () => {
  const { L } = load(() => ({ status: 200, json: { id: 'a', license_key: { status: 'revoked', benefit_id: PRO_BENEFIT } } }));
  await assert.rejects(L.activate('FPRO-1'), /not active/);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log('  ok   ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
