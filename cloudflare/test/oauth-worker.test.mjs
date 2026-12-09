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
