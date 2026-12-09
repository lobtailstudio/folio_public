'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createKeychain, createMemoryKeychain } = require('../lib/keychain.js');
const { createFileStorage } = require('../lib/file-storage.js');
const { tmpDir } = require('./helpers/env.js');

// A scripted /usr/bin/security.
function fakeSecurity() {
  const items = new Map(); const calls = [];
  const exec = async (args, stdin) => {
    calls.push({ args, stdin: stdin || '' });
    const opt = (list, f) => list[list.indexOf(f) + 1];
    if (args[0] === '-i') {
      const parts = stdin.trim().match(/"[^"]*"|\S+/g);
      items.set(`${opt(parts, '-s')}/${opt(parts, '-a')}`, opt(parts, '-w'));
      return { code: 0, out: '', err: '' };
    }
    const key = `${opt(args, '-s')}/${opt(args, '-a')}`;
    if (args[0] === 'find-generic-password') return items.has(key) ? { code: 0, out: items.get(key) + '\n', err: '' } : { code: 44, out: '', err: 'not found' };
    if (args[0] === 'delete-generic-password') { items.delete(key); return { code: 0, out: '', err: '' }; }
    return { code: 1, out: '', err: 'unknown' };
  };
  return { exec, items, calls };
}

test('keychain: secret goes over stdin, never argv', async () => {
  const sec = fakeSecurity();
  const kc = createKeychain({ exec: sec.exec });
  const secret = Buffer.alloc(32, 7).toString('base64');
  assert.equal(await kc.get('acct_1-x'), null);
  await kc.set('acct_1-x', secret);
  assert.equal(await kc.get('acct_1-x'), secret);
  for (const c of sec.calls) assert.equal(c.args.join(' ').includes(secret), false, 'secret must not be on the command line');
  assert.ok(sec.calls.some(c => c.args[0] === '-i' && c.stdin.includes(secret)));
  await kc.remove('acct_1-x');
  assert.equal(await kc.get('acct_1-x'), null);
});

test('keychain: refuses values that could break out of the security command line', async () => {
  const kc = createKeychain({ exec: fakeSecurity().exec });
  await assert.rejects(kc.set('acct', 'abc" -x "'), /keychain_bad_secret/);
  await assert.rejects(kc.set('acct\nquit', 'YWJj'), /keychain_bad_account/);
  await assert.rejects(kc.get('a b'), /keychain_bad_account/);
  assert.throws(() => createKeychain({ service: 'x y' }), /keychain_bad_service/);
});

test('keychain: a write that did not stick is reported', async () => {
  const exec = async (args) => (args[0] === '-i' ? { code: 0, out: '', err: 'User interaction is not allowed.' } : { code: 44, out: '', err: '' });
  await assert.rejects(createKeychain({ exec }).set('acct', 'YWJj'), /keychain_write_failed: User interaction is not allowed/);
});

test('file storage: dekRaw is routed to the keychain and re-attached on read', async (t) => {
  const dir = tmpDir(t);
  const keychain = createMemoryKeychain();
  let sets = 0; const realSet = keychain.set; keychain.set = async (...a) => { sets++; return realSet(...a); };
  const st = createFileStorage({ dir, keychain });

  assert.deepEqual(await st.get(['cloudSync']), {});
  await st.set({ cloudSync: { accountId: 'acct-A', dekRaw: 'S0VZ', enabled: true }, other: { n: 1 } });
  const onDisk = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  assert.equal(onDisk.includes('S0VZ'), false);
  assert.equal(onDisk.includes('dekRaw'), false);
  assert.deepEqual((await st.get(['cloudSync', 'other'])), { cloudSync: { accountId: 'acct-A', enabled: true, dekRaw: 'S0VZ' }, other: { n: 1 } });

  // engine-style read-modify-write must not rewrite the keychain every time
  const cfg = (await st.get(['cloudSync'])).cloudSync;
  await st.set({ cloudSync: { ...cfg, lastSeen: 1 } });
  assert.equal(sets, 1);

  // a second storage instance (new process) sees the same thing
  assert.equal((await createFileStorage({ dir, keychain }).get(['cloudSync'])).cloudSync.dekRaw, 'S0VZ');

  // disable(): dekRaw:null forgets the key
  await st.set({ cloudSync: { ...cfg, dekRaw: null, enabled: false } });
  assert.equal(keychain.items.has('acct-A'), false);
  assert.equal((await st.get(['cloudSync'])).cloudSync.dekRaw, undefined);

  // re-link to another account drops the old key; unlink drops everything
  await st.set({ cloudSync: { accountId: 'acct-A', dekRaw: 'QQ==' } });
  await st.set({ cloudSync: { accountId: 'acct-B', dekRaw: 'Qg==' } });
  assert.deepEqual([...keychain.items], [['acct-B', 'Qg==']]);
  await st.set({ cloudSync: { accountId: null, dekRaw: null } });
  assert.equal(keychain.items.size, 0);
  await st.remove(['other']);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))), ['cloudSync']);
});

// Opt-in: talks to the REAL login keychain with a throwaway item under a
// test-only service name, and deletes it again.
test('keychain: real macOS round trip', { skip: process.env.FOLIO_BRIDGE_KEYCHAIN_TEST !== '1' && 'set FOLIO_BRIDGE_KEYCHAIN_TEST=1 to run' }, async () => {
  const kc = createKeychain({ service: 'dev.daiquiri.folio-bridge.selftest' });
  const account = 'selftest-' + process.pid;
  const value = Buffer.from('not-a-real-key-' + Date.now()).toString('base64');
  try {
    await kc.set(account, value);
    assert.equal(await kc.get(account), value);
    await kc.set(account, value.replace(/^./, 'Z')); // -U updates in place
    assert.equal(await kc.get(account), value.replace(/^./, 'Z'));
  } finally {
    await kc.remove(account);
  }
  assert.equal(await kc.get(account), null);
});
