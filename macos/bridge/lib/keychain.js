'use strict';
// macOS Keychain storage for the data-encryption key (DEK), via Apple's own
// /usr/bin/security. The DEK never goes into the bridge's JSON state file.
//
// The secret is passed to `security` on stdin (interactive mode, `-i`), never
// on the command line, so it does not show up in `ps` output.

const { spawn } = require('child_process');

const SERVICE = 'dev.daiquiri.folio-bridge';
const SECURITY = '/usr/bin/security';

// Both values are interpolated into a `security -i` command line, so they must
// be plain tokens. Account ids are base64url; the DEK is standard base64.
const SAFE_ACCOUNT = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_SECRET = /^[A-Za-z0-9+/=]{1,512}$/;
const SAFE_SERVICE = /^[A-Za-z0-9._-]{1,128}$/;

function run(args, stdin) {
  return new Promise((resolve, reject) => {
    const child = spawn(SECURITY, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(stdin || '');
  });
}

function createKeychain({ service = SERVICE, exec = run } = {}) {
  if (!SAFE_SERVICE.test(service)) throw new Error('keychain_bad_service');
  const checkAccount = (account) => { if (!SAFE_ACCOUNT.test(String(account || ''))) throw new Error('keychain_bad_account'); };

  async function get(account) {
    checkAccount(account);
    const r = await exec(['find-generic-password', '-s', service, '-a', account, '-w']);
    if (r.code !== 0) return null; // 44 = not found; anything else is treated as "no key" (locked)
    const v = r.out.trim();
    return v || null;
  }

  async function set(account, secret) {
    checkAccount(account);
    if (!SAFE_SECRET.test(String(secret || ''))) throw new Error('keychain_bad_secret');
    const r = await exec(['-i'], `add-generic-password -U -s ${service} -a ${account} -l "Folio Bridge sync key" -w ${secret}\n`);
    // `security -i` does not reliably reflect a failed sub-command in its exit
    // code, so confirm by reading the item back.
    if ((await get(account)) !== secret) {
      throw new Error(`keychain_write_failed: ${(r.err || r.out || '').trim().slice(0, 200)}`);
    }
  }

  async function remove(account) {
    checkAccount(account);
    await exec(['delete-generic-password', '-s', service, '-a', account]);
  }

  return { get, set, remove, service };
}

/** In-memory stand-in (tests; never used by the CLI). */
function createMemoryKeychain() {
  const items = new Map();
  return {
    items,
    service: 'memory',
    get: async (a) => (items.has(a) ? items.get(a) : null),
    set: async (a, s) => { items.set(a, s); },
    remove: async (a) => { items.delete(a); },
  };
}

module.exports = { createKeychain, createMemoryKeychain, SERVICE };
