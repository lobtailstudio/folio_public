#!/usr/bin/env node
// Smoke test for the background service worker: loads background.js (and everything it
// importScripts) in a vm with a recording chrome stub, then checks which listeners and
// alarms were registered and how a few messages are answered.
//   node test/test-background-load.js                 compare with fixtures/background-load-golden.json
//   node test/test-background-load.js --write-golden  record the current behaviour
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EXT = path.join(__dirname, '..', 'src', 'extension');
const SHARED = path.join(__dirname, '..', '..', 'shared');
const GOLDEN = path.join(__dirname, 'fixtures', 'background-load-golden.json');

const calls = [];
const listeners = {};
function stub(pathParts) {
  const fn = () => {};
  return new Proxy(fn, {
    get(_t, prop) {
      if (prop === 'then') return undefined; // not a thenable
      return stub([...pathParts, String(prop)]);
    },
    apply(_t, _this, args) {
      const p = pathParts.join('.');
      if (p.endsWith('.addListener')) (listeners[p] = listeners[p] || []).push(args[0]);
      if (p === 'chrome.alarms.create') calls.push('alarm:' + args[0]);
      const cb = args.find(a => typeof a === 'function');
      if (p.endsWith('.getManifest')) return { version: '0.0.0' };
      if (p.endsWith('.getURL')) return 'chrome-extension://x/' + (args[0] || '');
      if (cb && !p.endsWith('.addListener')) { try { cb({}); } catch (_) {} return undefined; }
      return Promise.resolve(p.includes('storage') ? {} : []);
    },
  });
}

const ctx = {
  console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
  setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
  URL, TextEncoder, TextDecoder, AbortController, crypto: require('crypto').webcrypto,
  fetch: async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' }),
  btoa: s => Buffer.from(s, 'binary').toString('base64'), atob: s => Buffer.from(s, 'base64').toString('binary'),
  chrome: stub(['chrome']),
  importScripts(...files) {
    for (const f of files) {
      const p = [path.join(EXT, f), path.join(SHARED, f)].find(fs.existsSync);
      if (!p) throw new Error('importScripts: missing ' + f);
      vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
    }
  },
};
ctx.self = ctx; ctx.globalThis = ctx; ctx.window = ctx;
vm.createContext(ctx);

(async () => {
  vm.runInContext(fs.readFileSync(path.join(EXT, 'background.js'), 'utf8'), ctx, { filename: 'background.js' });
  await new Promise(r => setTimeout(r, 200));

  const replies = {};
  const onMessage = (listeners['chrome.runtime.onMessage.addListener'] || [])[0];
  for (const action of ['getAuthStatus', 'tools.bogus', 'bogus.unknown']) {
    replies[action] = await new Promise(resolve => {
      const t = setTimeout(() => resolve('(no reply)'), 300);
      try { onMessage({ action }, {}, r => { clearTimeout(t); resolve(r); }); } catch (e) { clearTimeout(t); resolve('throws: ' + e.message); }
    });
  }
  const snapshot = {
    listeners: Object.fromEntries(Object.entries(listeners).map(([k, v]) => [k, v.length]).sort()),
    alarms: calls.filter(c => c.startsWith('alarm:')).sort(),
    globals: ['RaindropSync', 'syncManager', 'createAutoBackup', 'runDeadLinkScan', 'ruleMatches', 'FolioLicense', 'FolioCloudSync', 'AIManager', 'ClaudeAdapter', 'OpenAIAdapter', 'GeminiAdapter', 'FolioAdapter']
      .map(n => [n, (() => { try { return typeof vm.runInContext(n, ctx); } catch { return 'missing'; } })()]),
    defaultPromptHasPlaceholder: (() => { try { return vm.runInContext('AIManager.DEFAULT_ORGANIZE_PROMPT.includes("{{BOOKMARKS}}")', ctx); } catch { return 'error'; } })(),
    replies,
  };
  const out = JSON.stringify(snapshot, null, 2);
  if (process.argv.includes('--write-golden')) { fs.writeFileSync(GOLDEN, out + '\n'); console.log('golden written'); process.exit(0); }
  if (out.trim() !== fs.readFileSync(GOLDEN, 'utf8').trim()) { console.error('FAIL: background load differs from golden\n' + out); process.exit(1); }
  console.log('ok - background loads; listeners, alarms, globals and replies match golden');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
