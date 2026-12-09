// Run: node --test cloudflare/test  (fake R2 with etag preconditions)
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../sync-worker.js';

function fakeR2() {
  const m = new Map(); let n = 0;
  return {
    async get(k) { const o = m.get(k); return o && { etag: o.etag, text: async () => o.body }; },
    async put(k, body, opts = {}) {
      const cur = m.get(k);
      const c = opts.onlyIf;
      if (c && c.etagDoesNotMatch === '*' && cur) return null;
      if (c && c.etagMatches && (!cur || cur.etag !== c.etagMatches)) return null;
      m.set(k, { body, etag: String(++n) }); return {};
    },
    async list({ prefix }) { return { objects: [...m.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })) }; },
    async delete(k) { m.delete(k); },
  };
}
const ID = 'a'.repeat(43);
const put = (env, body, id = ID) => worker.fetch(new Request('https://x/sync/state', {
  method: 'PUT', headers: { Authorization: `Bearer ${id}` }, body: JSON.stringify(body) }), env);

test('two first writes: only one wins, the other gets 409', async () => {
  const env = { SYNC_BUCKET: fakeR2() };
  const orig = env.SYNC_BUCKET.get;
  env.SYNC_BUCKET.get = async () => null; // both devices saw "no state yet"
  const [a, b] = await Promise.all([put(env, { iv: 'i', ciphertext: 'c', baseVersion: 0 }), put(env, { iv: 'i', ciphertext: 'd', baseVersion: 0 })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  env.SYNC_BUCKET.get = orig;
});

test('oversized key material is refused; bad id is 401', async () => {
  const env = { SYNC_BUCKET: fakeR2() };
  const big = 'x'.repeat(2000);
  const r = await worker.fetch(new Request('https://x/sync/meta', { method: 'PUT', headers: { Authorization: `Bearer ${ID}` },
    body: JSON.stringify({ saltPass: big, saltRec: 's', wrappedDEKPass: 'w', wrappedDEKRec: 'w' }) }), env);
  assert.equal(r.status, 413);
  assert.equal((await put(env, {}, 'short')).status, 401);
});

test('rate limiter blocks with 429', async () => {
  const env = { SYNC_BUCKET: fakeR2(), LIMITER: { limit: async () => ({ success: false }) } };
  assert.equal((await put(env, {})).status, 429);
});
