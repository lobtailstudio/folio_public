'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { FC, FIXTURE, BASE, seedAccount, putBlob, makeCli, createFakeCloud } = require('./helpers/env.js');
const { createBridge } = require('../lib/bridge.js');
const { ROOT_LOCAL } = require('../lib/safari-plist.js');

const U = (n) => `A1B2C3D4-0000-4000-8000-${String(n).padStart(12, '0')}`;
const item = (guid, type, parentGuid, title, url, index, extra = {}) =>
  ({ guid, type, parentGuid, title, url, index, deleted: false, modifiedAt: 1000, ...extra });

// What a Chrome device might already have in the cloud. Overlaps the Safari
// fixture on purpose (same folder + same URL = same signature = adopted).
function chromeItems() {
  const list = [
    item('g-work', 'folder', 'ROOT_BAR', 'İş', undefined, 1),
    item('g-apple', 'bookmark', 'ROOT_BAR', 'Apple', 'https://www.apple.com/', 0),
    item('g-hn', 'bookmark', 'ROOT_BAR', 'HN', 'https://news.ycombinator.com/', 2),       // other title in Safari
    item('g-wiki', 'bookmark', 'g-work', 'Wiki', 'https://wiki.example/', 0),              // other position in Safari
    item('g-mobile', 'bookmark', 'ROOT_MOBILE', 'Telefondan eklenen', 'https://m.example/telefon', 0),
    item('g-chrome-only', 'bookmark', 'ROOT_OTHER', 'Chrome only', 'https://chrome-only.example/', 0),
    item('g-chrome-folder', 'folder', 'ROOT_BAR', 'From Chrome', undefined, 5),
    item('g-chrome-child', 'bookmark', 'g-chrome-folder', 'Child', 'https://child.example/', 0),
    item('g-dead', 'bookmark', 'ROOT_BAR', 'Deleted long ago', 'https://dead.example/', 9, { deleted: true }),
  ];
  return Object.fromEntries(list.map(i => [i.guid, i]));
}
const blobOf = (items, extraProfiles = {}) => ({
  v: 2,
  profiles: { 'profile-default': { id: 'profile-default', name: 'Default', items }, ...extraProfiles },
  settings: { syncEnabled: true, updatedAt: 5 },
});

async function linked(t, opts = {}) {
  const cloud = createFakeCloud();
  const account = await seedAccount(cloud, { blob: blobOf(chromeItems(), opts.extraProfiles) });
  const cli = makeCli(t, { cloud });
  const setup = await cli.run(['setup', ...(opts.setupArgs || [])], { secret: account.syncKey });
  return { cloud, account, cli, setup };
}

test('status before setup: not linked, nothing created', async (t) => {
  const cli = makeCli(t);
  const r = await cli.run(['status']);
  assert.equal(r.code, 0);
  assert.match(r.out, /bağlı değil/);
  assert.match(r.out, /okunabiliyor/);
  assert.match(r.out, /yalnızca okuma/);
  assert.equal(fs.existsSync(cli.stateFile), false);
  assert.equal(cli.cloud.log.length, 0, 'status makes no network requests');
});

test('status reports a missing plist', async (t) => {
  const cli = makeCli(t, { plist: '/nonexistent/Bookmarks.plist' });
  const r = await cli.run(['status', '--json']);
  assert.equal(JSON.parse(r.out).plistAccess, 'missing');
});

test('sync --dry-run before setup explains what to do', async (t) => {
  const cli = makeCli(t);
  const r = await cli.run(['sync', '--dry-run']);
  assert.equal(r.code, 1);
  assert.match(r.err, /folio-bridge setup/);
});

test('setup with a sync key: DEK goes to the keychain, never to disk', async (t) => {
  const { cli, account, setup, cloud } = await linked(t);
  assert.equal(setup.code, 0, setup.err);
  assert.deepEqual(setup.asked, ['Folio senkron anahtarı (FOLIO-…)']);
  assert.match(setup.out, /Bağlandı/);
  assert.match(setup.out, /Default \(profile-default\)/);

  const dekB64 = cli.keychain.items.get(account.accountId);
  assert.match(dekB64, /^[A-Za-z0-9+/=]{44}$/, 'a raw 256-bit key, base64');
  const raw = fs.readFileSync(cli.stateFile, 'utf8');
  assert.equal(raw.includes(dekB64), false, 'DEK must not be in the state file');
  assert.equal(raw.includes('dekRaw'), false);
  assert.equal(raw.includes(account.syncKey), false, 'sync key must not be in the state file');
  assert.equal(setup.out.includes(account.syncKey), false);
  assert.equal(setup.out.includes(account.accountId), false, 'account id (a bearer secret) is masked in output');
  assert.equal(fs.statSync(cli.stateFile).mode & 0o777, 0o600);

  const state = JSON.parse(raw);
  assert.equal(state.cloudSync.activeProfileId, 'profile-default');
  assert.equal(state.cloudSync.needsProfilePick, false);
  assert.equal(state.cloudSync.baseUrl, BASE);
  assert.deepEqual(state.cloudSync.profileStates['profile-default'].base, { items: {} });
  assert.equal(cloud.writes().filter(w => w.path !== '/sync/meta' || w.method !== 'PUT').length, 1,
    'only the test seed wrote state; setup itself wrote nothing to the cloud');
});

test('setup is the only thing the key unlocks: the stored key decrypts the cloud blob', async (t) => {
  const { cli, account, cloud } = await linked(t);
  const env = await (await cloud.fetch(`${BASE}/sync/state`, { headers: { Authorization: `Bearer ${account.accountId}` } })).json();
  const dek = await crypto.subtle.importKey('raw', Buffer.from(cli.keychain.items.get(account.accountId), 'base64'), { name: 'AES-GCM' }, false, ['decrypt']);
  const blob = JSON.parse(await FC.decryptData(dek, env.iv, env.ciphertext));
  assert.equal(blob.profiles['profile-default'].items['g-apple'].title, 'Apple');
});

test('setup rejects a malformed or unknown key and leaves no trace', async (t) => {
  const cloud = createFakeCloud();
  await seedAccount(cloud, { blob: blobOf(chromeItems()) });
  const cli = makeCli(t, { cloud });
  const bad = await cli.run(['setup'], { secret: 'hello' });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /senkron anahtarına benzemiyor/);
  const unknown = await cli.run(['setup'], { secret: FC.generateSyncKey() });
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /hesap bulunamadı/);
  const empty = await cli.run(['setup'], { secret: '' });
  assert.equal(empty.code, 2);
  assert.equal(cli.keychain.items.size, 0);
  assert.equal(fs.existsSync(cli.stateFile) ? JSON.parse(fs.readFileSync(cli.stateFile, 'utf8')).cloudSync : undefined, undefined);
});

test('legacy setup: account id + passphrase, or + recovery key', async (t) => {
  for (const mode of ['passphrase', 'recovery']) {
    const cloud = createFakeCloud();
    const account = await seedAccount(cloud, { legacyPassphrase: 'correct horse battery staple', blob: blobOf(chromeItems()) });
    const cli = makeCli(t, { cloud });
    const wrong = await cli.run(['setup', '--account-id', account.accountId, ...(mode === 'recovery' ? ['--recovery'] : [])], { secret: 'definitely wrong' });
    assert.equal(wrong.code, 1);
    assert.match(wrong.err, /yanlış/);
    assert.equal(cli.keychain.items.size, 0);

    const ok = await cli.run(['setup', '--account-id', account.accountId, ...(mode === 'recovery' ? ['--recovery'] : [])],
      { secret: mode === 'recovery' ? account.recoveryKey : account.passphrase });
    assert.equal(ok.code, 0, ok.err);
    assert.deepEqual(ok.asked, [mode === 'recovery' ? 'Kurtarma anahtarı' : 'Parola']);
    assert.ok(cli.keychain.items.get(account.accountId));
    const dry = await cli.run(['sync', '--dry-run', '--json']);
    assert.equal(dry.code, 0, dry.err);
    assert.equal(JSON.parse(dry.out).cloudToSafari.add, 3);
  }
});

test('setup refuses to overwrite an existing link without --force; a failed --force keeps the old link', async (t) => {
  const { cli, account } = await linked(t);
  const before = fs.readFileSync(cli.stateFile, 'utf8');
  const dek = cli.keychain.items.get(account.accountId);

  const again = await cli.run(['setup'], { secret: account.syncKey });
  assert.equal(again.code, 1);
  assert.match(again.err, /--force/);
  assert.equal(fs.readFileSync(cli.stateFile, 'utf8'), before);

  const failed = await cli.run(['setup', '--force'], { secret: FC.generateSyncKey() });
  assert.equal(failed.code, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(cli.stateFile, 'utf8')).cloudSync, JSON.parse(before).cloudSync);
  assert.equal(cli.keychain.items.get(account.accountId), dek);
  assert.equal(cli.keychain.items.size, 1);
  assert.equal((await cli.run(['sync', '--dry-run'])).code, 0);
});

test('setup with several cloud profiles needs --profile', async (t) => {
  const extraProfiles = { 'profile-work': { id: 'profile-work', name: 'Work', items: {} } };
  const a = await linked(t, { extraProfiles });
  assert.equal(a.setup.code, 1);
  assert.match(a.setup.err, /profile-work\s+\(Work\)/);
  assert.equal(a.cli.keychain.items.size, 0, 'nothing kept after a failed setup');

  const b = await linked(t, { extraProfiles, setupArgs: ['--profile', 'Work'] });
  assert.equal(b.setup.code, 0, b.setup.err);
  const dry = JSON.parse((await b.cli.run(['sync', '--dry-run', '--json'])).out);
  assert.equal(dry.profileId, 'profile-work');
  assert.deepEqual(dry.safariToCloud, { add: 16, change: 0, remove: 0, reorderOnly: 0 });
  assert.deepEqual(dry.cloudToSafari, { add: 0, change: 0, remove: 0, reorderOnly: 0 });

  const c = await linked(t, { extraProfiles, setupArgs: ['--profile', 'nope'] });
  assert.equal(c.setup.code, 1);
});

test('sync without --dry-run is refused and does nothing', async (t) => {
  const { cli, cloud } = await linked(t);
  const n = cloud.log.length;
  const r = await cli.run(['sync']);
  assert.equal(r.code, 2);
  assert.match(r.err, /--dry-run/);
  assert.equal(cloud.log.length, n);
});

test('first dry run: counts both directions and writes nothing anywhere', async (t) => {
  const { cli, cloud, account } = await linked(t);
  const stateBefore = fs.readFileSync(cli.stateFile);
  const plistBefore = { bytes: fs.readFileSync(FIXTURE), mtime: fs.statSync(FIXTURE).mtimeMs };
  const writesBefore = cloud.writes().length;
  const logBefore = cloud.log.length;
  const keyBefore = cli.keychain.items.get(account.accountId);

  const r = await cli.run(['sync', '--dry-run']);
  assert.equal(r.code, 0, r.err);
  // 16 Safari nodes; 5 are adopted by signature (İş, Apple, HN, Wiki, the mobile one) → 11 new for the cloud.
  // HN's title and Wiki's position differ → 2 changes (1 of them order-only). Cloud has 3 items Safari lacks.
  assert.match(r.out, /Safari'den buluta gidecek:\s+11 ekleme \/ 2 değişiklik \/ 0 silme\s+\(değişikliklerin 1 tanesi yalnızca sıra\)/);
  assert.match(r.out, /Buluttan Safari'ye gelecek:\s+3 ekleme \/ 0 değişiklik \/ 0 silme/);
  assert.match(r.out, /Safari:\s+11 yer imi, 5 klasör · 7 düğüm yok sayıldı/);
  assert.match(r.out, /Bulut:\s+8 öğe/);
  assert.match(r.out, /hiçbir şey yazılmadı/);
  assert.match(r.out, /ilk eşleşme/);

  assert.ok(stateBefore.equals(fs.readFileSync(cli.stateFile)), 'state file untouched');
  assert.ok(plistBefore.bytes.equals(fs.readFileSync(FIXTURE)), 'plist untouched');
  assert.equal(fs.statSync(FIXTURE).mtimeMs, plistBefore.mtime);
  assert.equal(cloud.writes().length, writesBefore, 'no PUT/DELETE to the cloud');
  assert.deepEqual(cloud.log.slice(logBefore).map(e => `${e.method} ${e.path}`), ['GET /sync/state'], 'exactly one read');
  assert.equal(cli.keychain.items.get(account.accountId), keyBefore);

  // deterministic: running it again says the same thing
  assert.equal((await cli.run(['sync', '--dry-run'])).out, r.out);
});

test('dry run --verbose and --json name the items', async (t) => {
  const { cli } = await linked(t);
  const v = await cli.run(['sync', '--dry-run', '--verbose']);
  assert.match(v.out, /Safari'ye eklenecek \(3\):[\s\S]*Chrome only\s+https:\/\/chrome-only\.example\//);
  assert.match(v.out, /\[klasör\] From Chrome/);
  assert.match(v.out, /Bulutta değişecek \(2\):[\s\S]*Hacker News/);
  assert.match(v.out, /Buluta eklenecek \(11\):[\s\S]*Çeyrek raporu 📊/);
  assert.equal(/Reading list article|tabgroup\.example|Deleted long ago/.test(v.out), false);
  const j = JSON.parse((await cli.run(['sync', '--dry-run', '--json'])).out);
  assert.deepEqual(j.safariToCloud, { add: 11, change: 2, remove: 0, reorderOnly: 1 });
  assert.deepEqual(j.cloudToSafari, { add: 3, change: 0, remove: 0, reorderOnly: 0 });
  assert.deepEqual(j.safari, { bookmarks: 11, folders: 5, ignored: 7, roots: { ROOT_BAR: true, ROOT_OTHER: true, ROOT_MOBILE: true } });
});

test('dry run against an established base: deletions and edits in both directions', async (t) => {
  const { cli, cloud, account } = await linked(t);

  // Simulate "a real sync already happened": base == cloud == merged state, with
  // the UUID→GUID map the engine would have saved. (Phase 2 will do this for real.)
  const bridge = createBridge({ dir: cli.dir, keychain: cli.keychain, fetch: cloud.fetch, plistPath: FIXTURE });
  const nodes = await bridge.adapter.readTree();
  const empty = { base: { items: {} }, guidToLocal: {}, localToGuid: {}, localMeta: {} };
  const I = bridge.engine._internal;
  const built = I.buildLocalState(nodes, empty, chromeItems());
  const merged = I.mergeStates({ items: {} }, built.state, { items: chromeItems() }).items;
  assert.equal(built.localToGuid[U(101)], 'g-apple', 'Safari UUID adopted the existing cloud GUID');
  assert.equal(built.localToGuid[U(311)], 'g-mobile');
  assert.equal(merged['g-mobile'].parentGuid, 'ROOT_MOBILE');

  // Read-only adapter: the three Chrome-only items could not have been written to
  // Safari, so a finished sync is simulated without them.
  for (const g of ['g-chrome-only', 'g-chrome-folder', 'g-chrome-child']) delete merged[g];

  // An item that existed at the last sync but has since been deleted in Safari:
  merged['g-gone'] = item('g-gone', 'bookmark', 'ROOT_OTHER', 'Gone from Safari', 'https://gone.example/', 7);
  const maps = { guidToLocal: { ...built.guidToLocal, 'g-gone': 'UUID-NO-LONGER-IN-PLIST' }, localToGuid: { ...built.localToGuid, 'UUID-NO-LONGER-IN-PLIST': 'g-gone' } };
  const v2 = await putBlob(cloud, account, blobOf(merged));

  const state = JSON.parse(fs.readFileSync(cli.stateFile, 'utf8'));
  state.cloudSync.profileStates['profile-default'] = { base: { items: merged }, baseVersion: v2, ...maps, localMeta: {}, lastSyncAt: 1_700_000_000_000 };
  fs.writeFileSync(cli.stateFile, JSON.stringify(state));

  // In sync: nothing to do except the Safari-side deletion.
  let j = JSON.parse((await cli.run(['sync', '--dry-run', '--json'])).out);
  assert.equal(j.firstSync, false);
  assert.deepEqual(j.safariToCloud, { add: 0, change: 0, remove: 1, reorderOnly: 0 });
  assert.deepEqual(j.cloudToSafari, { add: 0, change: 0, remove: 0, reorderOnly: 0 });

  // Meanwhile Chrome deletes Apple, renames the mobile bookmark and adds one.
  const next = JSON.parse(JSON.stringify(merged));
  next['g-apple'] = { ...next['g-apple'], deleted: true, modifiedAt: Date.now() };
  next['g-mobile'] = { ...next['g-mobile'], title: 'Renamed in Chrome', modifiedAt: Date.now() };
  next['g-new'] = item('g-new', 'bookmark', 'g-work', 'New in Chrome', 'https://new.example/', 9);
  await putBlob(cloud, account, blobOf(next));

  const r = await cli.run(['sync', '--dry-run', '--verbose']);
  assert.match(r.out, /Safari'den buluta gidecek:\s+0 ekleme \/ 0 değişiklik \/ 1 silme/);
  assert.match(r.out, /Buluttan Safari'ye gelecek:\s+1 ekleme \/ 1 değişiklik \/ 1 silme/);
  assert.match(r.out, /Buluttan silinecek \(1\):\s+Gone from Safari/);
  assert.match(r.out, /Safari'den silinecek \(1\):\s+Apple/);
  assert.match(r.out, /Safari'de değişecek \(1\):\s+Renamed in Chrome/);
  assert.equal(/ilk eşleşme/.test(r.out), false);
});

test('dry run surfaces the Full Disk Access problem', async (t) => {
  const { cloud, account } = await linked(t);
  const cli = makeCli(t, { cloud, plist: '/nonexistent/Bookmarks.plist' });
  await cli.run(['setup'], { secret: account.syncKey });
  const r = await cli.run(['sync', '--dry-run']);
  assert.equal(r.code, 1);
  assert.match(r.err, /bulunamadı/);
});

test('dry run when the key has vanished from the keychain', async (t) => {
  const { cli } = await linked(t);
  cli.keychain.items.clear();
  const r = await cli.run(['sync', '--dry-run']);
  assert.equal(r.code, 1);
  assert.match(r.err, /Anahtar Zinciri/);
  assert.match((await cli.run(['status'])).out, /BULUNAMADI/);
});

test('status after setup; plist path given at setup is remembered', async (t) => {
  const { cli, account } = await linked(t);
  const s = await cli.run(['status']);
  assert.match(s.out, /bağlı \(/);
  assert.match(s.out, /Anahtar Zinciri'nde/);
  assert.equal(s.out.includes(account.accountId), false);
  const state = JSON.parse(fs.readFileSync(cli.stateFile, 'utf8'));
  assert.equal(state.bridge.plistPath, FIXTURE);
});

test('the engine refuses a real sync through the read-only Safari adapter before touching the cloud', async (t) => {
  const { cli, cloud } = await linked(t);
  const bridge = createBridge({ dir: cli.dir, keychain: cli.keychain, fetch: cloud.fetch, plistPath: FIXTURE });
  const writes = cloud.writes().length;
  await assert.rejects(bridge.engine.sync(), /safari_read_only/);
  assert.equal(cloud.writes().length, writes, 'apply runs before push, so nothing was uploaded');
  assert.deepEqual(bridge.adapter.roots, ROOT_LOCAL);
});

test('unknown commands and options are usage errors', async (t) => {
  const cli = makeCli(t);
  assert.equal((await cli.run(['frobnicate'])).code, 2);
  assert.equal((await cli.run(['status', '--nope'])).code, 2);
  assert.equal((await cli.run(['--help'])).code, 0);
});
