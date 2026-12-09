'use strict';
// Shared test scaffolding: temp dirs, a seeded fake cloud account, a CLI runner.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFakeCloud } = require('./fake-cloud.js');
const { createMemoryKeychain } = require('../../lib/keychain.js');
const { main } = require('../../lib/cli.js');

const FC = require('../../../../shared/crypto.js').FolioCrypto || globalThis.FolioCrypto;
const BASE = 'https://sync.test.invalid'; // never resolved: fetch is the in-memory fake
const FIXTURE = path.join(__dirname, '..', 'fixtures', 'Bookmarks.fixture.plist');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-bridge-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function putBlob(cloud, account, blob) {
  const auth = { Authorization: `Bearer ${account.accountId}`, 'Content-Type': 'application/json' };
  const cur = await (await cloud.fetch(`${BASE}/sync/state`, { headers: auth })).json();
  const enc = await FC.encryptData(account.dek, JSON.stringify(blob));
  const res = await cloud.fetch(`${BASE}/sync/state`, {
    method: 'PUT', headers: auth, body: JSON.stringify({ baseVersion: cur.version || 0, iv: enc.iv, ciphertext: enc.ciphertext }),
  });
  if (!res.ok) throw new Error('seed put failed ' + res.status);
  return (await res.json()).version;
}

/** Create an account on the fake cloud. v2 (single sync key) by default, or legacy (id + passphrase). */
async function seedAccount(cloud, { legacyPassphrase = null, blob = null } = {}) {
  const account = {};
  if (legacyPassphrase) {
    account.accountId = FC.randomAccountId();
    account.passphrase = legacyPassphrase;
  } else {
    account.syncKey = FC.generateSyncKey();
    account.accountId = await FC.deriveAccountIdFromKey(account.syncKey);
  }
  const secret = legacyPassphrase || account.syncKey;
  const { meta, recoveryKey } = await FC.createKeyMaterial(secret);
  account.recoveryKey = recoveryKey;
  account.dek = await FC.unwrapDEK(meta, { passphrase: secret });
  const res = await cloud.fetch(`${BASE}/sync/meta`, {
    method: 'PUT', headers: { Authorization: `Bearer ${account.accountId}` }, body: JSON.stringify(meta),
  });
  if (!res.ok) throw new Error('seed meta failed');
  if (blob) await putBlob(cloud, account, blob);
  return account;
}

/** Run the CLI in-process with every external effect faked. */
function makeCli(t, { cloud = createFakeCloud(), plist = FIXTURE } = {}) {
  const dir = tmpDir(t);
  const keychain = createMemoryKeychain();
  const run = async (argv, { secret } = {}) => {
    const out = [], err = [];
    const asked = [];
    // --base-url is only read by setup (it is then stored in the state file)
    const code = await main([...argv, '--plist', plist, ...(argv[0] === 'setup' ? ['--base-url', BASE] : [])], {
      dir, keychain, fetch: cloud.fetch,
      readSecret: async (label) => { asked.push(label); return secret; },
      out: (s) => out.push(s), err: (s) => err.push(s),
    });
    return { code, out: out.join('\n'), err: err.join('\n'), asked };
  };
  return { run, dir, keychain, cloud, stateFile: path.join(dir, 'state.json') };
}

module.exports = { FC, BASE, FIXTURE, tmpDir, seedAccount, putBlob, makeCli, createFakeCloud };
