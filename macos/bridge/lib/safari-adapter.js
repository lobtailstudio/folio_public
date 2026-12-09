'use strict';
// Safari adapter for the Folio sync engine. PHASE 1: READ ONLY.
//
// Implements adapter.roots + adapter.readTree(). Every mutating method throws
// before doing anything, so even if engine.sync() were called by mistake it
// fails at "apply" — which the engine runs BEFORE it pushes to the cloud.

const { DEFAULT_PLIST_PATH, ROOT_LOCAL, readPlistFile, flattenSafariTree } = require('./safari-plist.js');

function createSafariAdapter({ plistPath = DEFAULT_PLIST_PATH, exec } = {}) {
  let lastStats = null;
  const readOnly = (what) => async () => { throw new Error(`safari_read_only: ${what} is not implemented (Safari Bridge phase 2)`); };

  return {
    plistPath,
    roots: { ...ROOT_LOCAL },
    async readTree() {
      const obj = await readPlistFile(plistPath, exec ? { exec } : undefined);
      const { nodes, stats } = flattenSafariTree(obj);
      lastStats = stats;
      return nodes;
    },
    get lastStats() { return lastStats; },
    apply: readOnly('apply'),
    snapshot: readOnly('snapshot'),
    restoreSnapshot: readOnly('restoreSnapshot'),
    clear: readOnly('clear'),
    // no subscribe / readSettings / writeSettings: nothing to listen to yet,
    // and Safari has no Folio settings (remote settings pass through untouched).
  };
}

module.exports = { createSafariAdapter };
