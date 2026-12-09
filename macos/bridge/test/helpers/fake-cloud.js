'use strict';
// In-memory stand-in for cloudflare/sync-worker.js, exposed as a fetch()
// function. Tests inject it into the engine, so no test ever opens a socket or
// talks to the real sync server.

function createFakeCloud({ now = () => Date.now() } = {}) {
  const accounts = new Map(); // accountId -> { meta, state, history: Map }
  const log = [];
  let failNextPutWith409 = 0;

  const ID_RE = /^[A-Za-z0-9_-]{32,128}$/;
  const res = (status, body) => ({
    status, ok: status >= 200 && status < 300,
    json: async () => JSON.parse(JSON.stringify(body)),
    text: async () => JSON.stringify(body),
  });

  async function fetch(url, init = {}) {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    const path = u.pathname.replace(/\/+$/, '');
    log.push({ method, path, body: init.body || null });

    const auth = (init.headers && (init.headers.Authorization || init.headers.authorization)) || '';
    const m = auth.match(/^Bearer\s+(.+)$/i);
    const id = m ? m[1].trim() : '';
    if (!ID_RE.test(id)) return res(401, { error: 'unauthorized' });
    if (!accounts.has(id)) accounts.set(id, { meta: null, state: null, history: new Map() });
    const acct = accounts.get(id);

    if (path === '/sync/meta' && method === 'GET') {
      return acct.meta ? res(200, acct.meta) : res(404, { error: 'no_meta' });
    }
    if (path === '/sync/meta' && method === 'PUT') {
      const b = JSON.parse(init.body);
      acct.meta = {
        saltPass: b.saltPass, saltRec: b.saltRec, wrappedDEKPass: b.wrappedDEKPass, wrappedDEKRec: b.wrappedDEKRec,
        kdf: b.kdf || { name: 'PBKDF2', hash: 'SHA-256', iterations: 600000 }, updatedAt: now(),
      };
      return res(200, { ok: true, updatedAt: acct.meta.updatedAt });
    }
    if (path === '/sync/state' && method === 'GET') {
      return acct.state ? res(200, acct.state) : res(200, { version: 0, empty: true });
    }
    if (path === '/sync/state' && method === 'PUT') {
      const b = JSON.parse(init.body);
      const currentVersion = acct.state ? acct.state.version : 0;
      if (failNextPutWith409 > 0) { failNextPutWith409--; return res(409, { error: 'conflict', currentVersion }); }
      if (Number(b.baseVersion) !== currentVersion) return res(409, { error: 'conflict', currentVersion });
      acct.state = { version: currentVersion + 1, iv: b.iv, ciphertext: b.ciphertext, updatedAt: now() };
      acct.history.set(acct.state.version, acct.state);
      return res(200, { ok: true, version: acct.state.version, updatedAt: acct.state.updatedAt });
    }
    if (path === '/sync/history' && method === 'GET') {
      const versions = [...acct.history.keys()].sort((a, b) => b - a).map(version => ({ version, size: 0, uploaded: null }));
      return res(200, { versions });
    }
    const hm = path.match(/^\/sync\/history\/(\d+)$/);
    if (hm && method === 'GET') {
      const env = acct.history.get(Number(hm[1]));
      return env ? res(200, env) : res(404, { error: 'not_found' });
    }
    if (path === '/sync' && method === 'DELETE') {
      accounts.delete(id);
      return res(200, { ok: true });
    }
    return res(404, { error: 'not_found' });
  }

  return {
    fetch, log, accounts,
    writes: () => log.filter(e => e.method !== 'GET'),
    conflictOnNextPut: (n = 1) => { failNextPutWith409 = n; },
  };
}

module.exports = { createFakeCloud };
