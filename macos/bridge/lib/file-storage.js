'use strict';
// chrome.storage.local-shaped key/value store backed by one JSON file, for the
// sync engine running outside a browser.
//
// One deliberate difference from the extension: the raw data key
// (cloudSync.dekRaw) is never written to the file. It is transparently routed
// to the keychain on set() and re-attached on get(), so the engine code stays
// identical while the secret lives in the macOS Keychain.

const fs = require('fs');
const os = require('os');
const path = require('path');

const SK = 'cloudSync';

function defaultDir() {
  return process.env.FOLIO_BRIDGE_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'FolioBridge');
}

function createFileStorage({ dir = defaultDir(), keychain }) {
  const file = path.join(dir, 'state.json');
  let dekCache = { account: null, value: undefined }; // undefined = not looked up yet

  function readAll() {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
    return text.trim() ? JSON.parse(text) : {};
  }
  function writeAll(data) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  async function dekFor(account) {
    if (!account) return null;
    if (dekCache.account !== account || dekCache.value === undefined) {
      dekCache = { account, value: await keychain.get(account) };
    }
    return dekCache.value;
  }

  async function get(keys) {
    const data = readAll();
    const out = {};
    for (const k of (Array.isArray(keys) ? keys : [keys])) {
      if (data[k] === undefined) continue;
      out[k] = data[k];
      if (k === SK && out[k] && out[k].accountId) {
        const dek = await dekFor(out[k].accountId);
        if (dek) out[k] = { ...out[k], dekRaw: dek };
      }
    }
    return out;
  }

  async function set(obj) {
    const data = readAll();
    for (const k of Object.keys(obj)) {
      let v = obj[k];
      if (k === SK && v && typeof v === 'object') {
        const prevAccount = data[SK] && data[SK].accountId;
        const { dekRaw, ...rest } = v;
        v = rest;
        if (v.accountId && dekRaw) {
          if ((await dekFor(v.accountId)) !== dekRaw) {
            await keychain.set(v.accountId, dekRaw);
            dekCache = { account: v.accountId, value: dekRaw };
          }
        } else if (v.accountId && 'dekRaw' in obj[k]) {
          // explicit dekRaw: null (engine.disable) -> forget the key
          await keychain.remove(v.accountId);
          dekCache = { account: v.accountId, value: null };
        }
        if (prevAccount && prevAccount !== v.accountId) {
          // unlinked or re-linked to another account: drop the old key
          await keychain.remove(prevAccount);
          if (dekCache.account === prevAccount) dekCache = { account: null, value: undefined };
        }
      }
      data[k] = v;
    }
    writeAll(data);
  }

  async function remove(keys) {
    const data = readAll();
    for (const k of (Array.isArray(keys) ? keys : [keys])) {
      // removing the link also forgets its key
      if (k === SK && data[SK] && data[SK].accountId) {
        await keychain.remove(data[SK].accountId);
        dekCache = { account: null, value: undefined };
      }
      delete data[k];
    }
    writeAll(data);
  }

  return { get, set, remove, file, dir };
}

module.exports = { createFileStorage, defaultDir };
