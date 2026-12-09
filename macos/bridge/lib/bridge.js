'use strict';
// Wires the shared sync engine (shared/sync-engine.js — the same file the
// Chrome extension runs) to the Safari adapter, the JSON state file and the
// Keychain.

const path = require('path');
const { createSafariAdapter } = require('./safari-adapter.js');
const { createFileStorage, defaultDir } = require('./file-storage.js');
const { createKeychain } = require('./keychain.js');
const { DEFAULT_PLIST_PATH } = require('./safari-plist.js');

const EXT = path.join(__dirname, '..', '..', '..', 'shared');
const cryptoModule = require(path.join(EXT, 'crypto.js'));
const FolioCrypto = cryptoModule.FolioCrypto || globalThis.FolioCrypto;
const FolioSyncEngine = require(path.join(EXT, 'sync-engine.js'));

const BRIDGE_KEY = 'bridge'; // bridge-only settings, next to the engine's "cloudSync"

function createBridge({ dir = defaultDir(), plistPath, fetch, keychain = createKeychain(), plutil } = {}) {
  const storage = createFileStorage({ dir, keychain });
  const adapter = createSafariAdapter({ plistPath: plistPath || DEFAULT_PLIST_PATH, exec: plutil });
  const engine = FolioSyncEngine.create({ crypto: FolioCrypto, adapter, storage, fetch, ext: null });
  return { engine, adapter, storage, keychain, crypto: FolioCrypto, dir };
}

module.exports = { createBridge, BRIDGE_KEY, DEFAULT_BASE_URL: FolioSyncEngine.DEFAULT_BASE_URL };
