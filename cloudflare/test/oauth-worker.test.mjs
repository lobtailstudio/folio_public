import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../oauth-worker.js';

const start = (ext, env = {}) => worker.fetch(
  new Request('https://x/auth/start?ext_redirect=' + encodeURIComponent(ext)),
  { RAINDROP_CLIENT_ID: 'id', RAINDROP_CLIENT_SECRET: 's', SESSION_SECRET: 'k', ...env });

test('Folio store extension may start login', async () => {
  const r = await start('https://lfcbdmplkbcogccieeigkokflgpgobei.chromiumapp.org/');
  assert.equal(r.status, 302);
});
test('any other extension is refused', async () => {
  const r = await start('https://evilextensionidevilextensionidev.chromiumapp.org/');
  assert.equal(r.status, 400);
});
test('dev extension id works only when listed in EXT_IDS', async () => {
  const dev = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/';
  assert.equal((await start(dev)).status, 400);
  assert.equal((await start(dev, { EXT_IDS: 'abcdefghijklmnopabcdefghijklmnop' })).status, 302);
});

test('legacy host still sends Raindrop back to the one registered callback', async () => {
  const r = await worker.fetch(
    new Request('https://oauth.folio.daiquiri.dev/auth/start?ext_redirect=' + encodeURIComponent('https://lfcbdmplkbcogccieeigkokflgpgobei.chromiumapp.org/')),
    { RAINDROP_CLIENT_ID: 'id', RAINDROP_CLIENT_SECRET: 's', SESSION_SECRET: 'k' });
  const to = new URL(r.headers.get('Location'));
  assert.equal(to.searchParams.get('redirect_uri'), 'https://oauth.folio.lobtailstudio.com/auth/callback');
});

const ENV = { RAINDROP_CLIENT_ID: 'id', RAINDROP_CLIENT_SECRET: 's', SESSION_SECRET: 'test-secret' };
const tokens = (t = Date.now()) => ({ access_token: 'AT-secret-value', refresh_token: 'RT', expires_in: 1209600, t });

test('session code hides the tokens and round-trips over POST and GET', async () => {
  const code = await worker._seal(tokens(), ENV.SESSION_SECRET);
  assert.ok(code.startsWith('v1.'));
  assert.ok(!Buffer.from(code.split('.')[2], 'base64url').toString('latin1').includes('AT-secret-value'));
  const post = await worker.fetch(new Request('https://x/auth/fetch', { method: 'POST', body: JSON.stringify({ session_code: code }) }), ENV);
  assert.equal(post.status, 200);
  assert.deepEqual(Object.keys(await post.json()).sort(), ['access_token', 'expires_in', 'refresh_token']);
  const get = await worker.fetch(new Request('https://x/auth/fetch?session_code=' + code), ENV);
  assert.equal(get.status, 200);
});

test('tampered, wrong-key and expired session codes are refused', async () => {
  const code = await worker._seal(tokens(), ENV.SESSION_SECRET);
  const bad = code.slice(0, -2) + (code.endsWith('AA') ? 'BB' : 'AA');
  const f = c => worker.fetch(new Request('https://x/auth/fetch', { method: 'POST', body: JSON.stringify({ session_code: c }) }), ENV);
  assert.equal((await f(bad)).status, 400);
  assert.equal((await f(await worker._seal(tokens(), 'other-secret'))).status, 400);
  assert.equal((await f(await worker._seal(tokens(Date.now() - 3 * 60 * 1000), ENV.SESSION_SECRET))).status, 400);
});

test('state: forged signature is refused, valid one passes verification', async () => {
  const state = await worker._signPayload({ ext_redirect: 'x', t: Date.now() }, ENV.SESSION_SECRET);
  assert.equal((await worker._verifySessionCode(state, ENV.SESSION_SECRET)).ext_redirect, 'x');
  await assert.rejects(worker._verifySessionCode(state.slice(0, -2) + 'zz', ENV.SESSION_SECRET));
});
