import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../ai-worker.js';

const kv = () => { const m = new Map(); return { get: async k => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, m }; };
const KEY = 'DEV-KEY-12345678';
const call = (env) => worker.fetch(new Request('https://x/ai/analyze', { method: 'POST',
  body: JSON.stringify({ licenseKey: KEY, prompt: 'hi' }) }), { DEV_ALLOW_KEY: KEY, AI_KV: kv(), ...env });

test('success returns text and used=1', async () => {
  const r = await call({ AI: { run: async () => ({ response: '{}' }) } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).used, 1);
});
test('rate limit binding refuses with 429', async () => {
  const r = await call({ AI: { run: async () => ({}) }, RPM_LIMITER: { limit: async () => ({ success: false }) } });
  assert.equal(r.status, 429);
});
test('model failure gives the operation back', async () => {
  const AI_KV = kv();
  const r = await call({ AI_KV, AI: { run: async () => { throw new Error('model down'); } } });
  assert.equal(r.status, 500);
  const used = [...AI_KV.m.entries()].find(([k]) => k.startsWith('q:'))[1];
  assert.equal(used, '0');
});

test('parsed-JSON and OpenAI-style model answers are returned as text', async () => {
  const a = await (await call({ AI: { run: async () => ({ response: [{ topic: 'x' }] }) } })).json();
  assert.equal(a.text, '[{"topic":"x"}]');
  const b = await (await call({ AI: { run: async () => ({ choices: [{ message: { content: 'hello' } }] }) } })).json();
  assert.equal(b.text, 'hello');
});
