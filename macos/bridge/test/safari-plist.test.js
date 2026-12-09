'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { readPlistFile, flattenSafariTree, ROOT_LOCAL } = require('../lib/safari-plist.js');
const { createSafariAdapter } = require('../lib/safari-adapter.js');
const { FIXTURE, tmpDir } = require('./helpers/env.js');

const U = (n) => `A1B2C3D4-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function load(file = FIXTURE) {
  return flattenSafariTree(await readPlistFile(file));
}

test('fixture is a valid plist and is read through plutil', async () => {
  execFileSync('/usr/bin/plutil', ['-lint', FIXTURE]);
  const { nodes, stats } = await load();
  assert.equal(nodes.length, 16);
  assert.equal(stats.bookmarks, 11);
  assert.equal(stats.folders, 5);
});

test('binary plist (Safari\'s real on-disk format) parses to the same nodes', async (t) => {
  const bin = path.join(tmpDir(t), 'Bookmarks.plist');
  execFileSync('/usr/bin/plutil', ['-convert', 'binary1', '-o', bin, FIXTURE]);
  assert.equal(fs.readFileSync(bin).subarray(0, 6).toString(), 'bplist');
  assert.deepEqual((await load(bin)).nodes, (await load()).nodes);
});

test('root mapping: BookmarksBar→ROOT_BAR, BookmarksMenu→ROOT_OTHER, Mobile Bookmarks→ROOT_MOBILE', async () => {
  const { nodes, stats } = await load();
  const titlesUnder = (p) => nodes.filter(n => n.parentLocalId === p).map(n => n.title);
  assert.deepEqual(titlesUnder(ROOT_LOCAL.ROOT_BAR), ['Apple', 'İş', 'Hacker News', 'Boş klasör', '']);
  assert.deepEqual(titlesUnder(ROOT_LOCAL.ROOT_OTHER), ['Tarifler', 'Okunacaklar', 'Yerel dosya']);
  assert.deepEqual(titlesUnder(ROOT_LOCAL.ROOT_MOBILE), ['Telefondan eklenen', 'Seyahat']);
  assert.deepEqual(stats.roots, { ROOT_BAR: true, ROOT_OTHER: true, ROOT_MOBILE: true });
  // The "Mobile Bookmarks" folder is a root, not a node of its own.
  assert.equal(nodes.some(n => n.title === 'Mobile Bookmarks'), false);
  assert.equal(nodes.some(n => n.localId === U(300)), false);
});

test('WebBookmarkUUID is the localId; parents point at folder UUIDs', async () => {
  const { nodes } = await load();
  const by = Object.fromEntries(nodes.map(n => [n.localId, n]));
  assert.deepEqual(by[U(101)], { localId: U(101), parentLocalId: ROOT_LOCAL.ROOT_BAR, title: 'Apple', url: 'https://www.apple.com/', index: 0, isFolder: false });
  assert.deepEqual(by[U(110)], { localId: U(110), parentLocalId: ROOT_LOCAL.ROOT_BAR, title: 'İş', url: null, index: 1, isFolder: true });
  assert.equal(by[U(121)].parentLocalId, U(120));
  assert.equal(by[U(120)].parentLocalId, U(110));
  assert.equal(by[U(321)].parentLocalId, U(320));
  assert.equal(new Set(nodes.map(n => n.localId)).size, nodes.length, 'localIds are unique');
});

test('Reading List, History proxy and unknown top-level lists (tab groups) are ignored', async () => {
  const { nodes, stats } = await load();
  const urls = nodes.map(n => n.url);
  assert.equal(urls.includes('https://longread.example/article'), false);
  assert.equal(urls.includes('https://tabgroup.example/'), false);
  assert.equal(nodes.some(n => /ReadingList|History|tab group/.test(n.title)), false);
  assert.equal(stats.ignored.filter(i => i.reason === 'top_level_not_allowlisted').length, 3);
});

test('malformed nodes are skipped without leaving index gaps', async () => {
  const { nodes, stats } = await load();
  const reasons = stats.ignored.map(i => i.reason).sort();
  assert.deepEqual(reasons, ['duplicate_uuid', 'leaf_without_url', 'missing_uuid', 'top_level_not_allowlisted',
    'top_level_not_allowlisted', 'top_level_not_allowlisted', 'unsupported_type']);
  const byParent = new Map();
  for (const n of nodes) { if (!byParent.has(n.parentLocalId)) byParent.set(n.parentLocalId, []); byParent.get(n.parentLocalId).push(n.index); }
  for (const [parent, idx] of byParent) assert.deepEqual(idx, idx.map((_, i) => i), `contiguous indexes under ${parent}`);
  // first copy of the duplicated UUID wins
  assert.equal(nodes.find(n => n.localId === U(201)).title, 'Tarifler');
});

test('unicode, XML entities and non-http URLs survive intact', async () => {
  const { nodes } = await load();
  const by = Object.fromEntries(nodes.map(n => [n.localId, n]));
  assert.equal(by[U(111)].title, 'Takvim — Şubat & Mart');
  assert.equal(by[U(111)].url, 'https://calendar.example/view?m=2&y=2026#bugün');
  assert.equal(by[U(121)].title, 'Çeyrek raporu 📊');
  assert.equal(by[U(202)].url, 'file:///Users/example/Documents/notlar.html');
  assert.equal(by[U(106)].title, '');
});

test('a Safari profile with no Mobile Bookmarks folder and an empty menu', async () => {
  const obj = { Children: [
    { Title: 'BookmarksBar', WebBookmarkType: 'WebBookmarkTypeList', WebBookmarkUUID: 'X', Children: [
      { WebBookmarkType: 'WebBookmarkTypeLeaf', WebBookmarkUUID: 'L1', URLString: 'https://a.example/', URIDictionary: { title: 'A' } }] },
    { Title: 'BookmarksMenu', WebBookmarkType: 'WebBookmarkTypeList', WebBookmarkUUID: 'Y' },
  ] };
  const { nodes, stats } = flattenSafariTree(obj);
  assert.equal(nodes.length, 1);
  assert.deepEqual(stats.roots, { ROOT_BAR: true, ROOT_OTHER: true, ROOT_MOBILE: false });
});

test('a folder titled "Mobile Bookmarks" outside the menu root stays an ordinary folder', () => {
  const obj = { Children: [
    { Title: 'BookmarksBar', WebBookmarkType: 'WebBookmarkTypeList', WebBookmarkUUID: 'X', Children: [
      { Title: 'Mobile Bookmarks', WebBookmarkType: 'WebBookmarkTypeList', WebBookmarkUUID: 'F1' }] },
  ] };
  const { nodes, stats } = flattenSafariTree(obj);
  assert.deepEqual(nodes.map(n => [n.localId, n.parentLocalId, n.isFolder]), [['F1', ROOT_LOCAL.ROOT_BAR, true]]);
  assert.equal(stats.roots.ROOT_MOBILE, false);
});

test('read errors are classified (Full Disk Access / missing / garbage)', async (t) => {
  const fail = (output) => async () => { const e = new Error('Command failed'); e.output = output; throw e; };
  await assert.rejects(readPlistFile('/x', { exec: fail('/x: Operation not permitted') }), { code: 'FDA_REQUIRED' });
  await assert.rejects(readPlistFile('/x', { exec: fail("file does not exist or is not readable or is not a regular file") }), { code: 'PLIST_NOT_FOUND' });
  await assert.rejects(readPlistFile(path.join(tmpDir(t), 'nope.plist')), { code: 'PLIST_NOT_FOUND' });
  await assert.rejects(readPlistFile('/x', { exec: async () => '<plist version="1.0"><dict/></plist>' }), { code: 'PLIST_UNREADABLE' });
  const junk = path.join(tmpDir(t), 'junk.plist');
  fs.writeFileSync(junk, 'this is not a plist');
  await assert.rejects(readPlistFile(junk), { code: 'PLIST_UNREADABLE' });
});

test('adapter: reads the tree, exposes roots, and refuses every write', async () => {
  const adapter = createSafariAdapter({ plistPath: FIXTURE });
  assert.deepEqual(adapter.roots, { ROOT_BAR: 'safari-root:BookmarksBar', ROOT_OTHER: 'safari-root:BookmarksMenu', ROOT_MOBILE: 'safari-root:MobileBookmarks' });
  assert.equal((await adapter.readTree()).length, 16);
  assert.equal(adapter.lastStats.bookmarks, 11);
  for (const m of ['apply', 'snapshot', 'restoreSnapshot', 'clear']) {
    await assert.rejects(adapter[m]({ items: {} }, {}), /safari_read_only/);
  }
});

test('reading never modifies the plist', async (t) => {
  const copy = path.join(tmpDir(t), 'Bookmarks.plist');
  execFileSync('/usr/bin/plutil', ['-convert', 'binary1', '-o', copy, FIXTURE]);
  const before = { bytes: fs.readFileSync(copy), mtime: fs.statSync(copy).mtimeMs };
  await createSafariAdapter({ plistPath: copy }).readTree();
  assert.ok(before.bytes.equals(fs.readFileSync(copy)));
  assert.equal(fs.statSync(copy).mtimeMs, before.mtime);
});
