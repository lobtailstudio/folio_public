'use strict';
// Safari Bookmarks.plist -> flat node list for the sync engine. READ ONLY.
//
// Nothing in this file writes anywhere: plutil is asked to convert to XML on
// stdout (`-o -`), so the plist on disk is never touched.

const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const plist = require('plist');

const DEFAULT_PLIST_PATH = path.join(os.homedir(), 'Library', 'Safari', 'Bookmarks.plist');

// Synthetic local ids for the three roots. Safari's own root UUIDs differ per
// machine; the engine only needs something stable to hang children on.
const ROOT_LOCAL = {
  ROOT_BAR: 'safari-root:BookmarksBar',
  ROOT_OTHER: 'safari-root:BookmarksMenu',
  ROOT_MOBILE: 'safari-root:MobileBookmarks',
};

const TYPE_LIST = 'WebBookmarkTypeList';
const TYPE_LEAF = 'WebBookmarkTypeLeaf';
const MOBILE_FOLDER_TITLE = 'Mobile Bookmarks';

class BridgeError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function runPlutil(file) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', file],
      { maxBuffer: 1024 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) { err.output = `${stdout || ''}\n${stderr || ''}`; reject(err); }
        else resolve(stdout);
      });
  });
}

// plutil reports failures on stdout ("<file>: Operation not permitted").
function classifyReadError(err, file) {
  const text = `${err.output || ''} ${err.message || ''}`;
  if (/not permitted|permission denied|don.t have permission|EPERM|EACCES/i.test(text)) {
    return new BridgeError('FDA_REQUIRED',
      `Safari yer imleri okunamadı (${file}): macOS izin vermiyor. ` +
      'Sistem Ayarları → Gizlilik ve Güvenlik → Tam Disk Erişimi altında bu terminal uygulamasını ekleyip terminali yeniden başlat.');
  }
  if (/no such file|does not exist|ENOENT|file doesn.t exist/i.test(text)) {
    return new BridgeError('PLIST_NOT_FOUND', `Safari yer imi dosyası bulunamadı: ${file}`);
  }
  return new BridgeError('PLIST_UNREADABLE', `Safari yer imi dosyası okunamadı (${file}): ${text.trim().slice(0, 300)}`);
}

/** Read a (binary or XML) plist file into a JS object. `exec` is injectable for tests. */
async function readPlistFile(file, { exec = runPlutil } = {}) {
  let xml;
  try { xml = await exec(file); }
  catch (err) { throw classifyReadError(err, file); }
  let obj;
  try { obj = plist.parse(xml); }
  catch (err) { throw new BridgeError('PLIST_UNREADABLE', `Safari yer imi dosyası çözümlenemedi (${file}): ${err.message}`); }
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.Children)) {
    throw new BridgeError('PLIST_UNREADABLE', `Beklenmeyen plist yapısı (üst düzey Children yok): ${file}`);
  }
  return obj;
}

/**
 * Flatten Safari's bookmark tree into engine nodes.
 *
 * Allowlist, not denylist: only the top-level BookmarksBar and BookmarksMenu
 * lists are walked. Everything else at the top level (History proxy,
 * com.apple.ReadingList, anything Safari adds later such as tab-group
 * containers) is ignored and merely counted.
 *
 *   BookmarksBar                       -> ROOT_BAR
 *   BookmarksMenu                      -> ROOT_OTHER
 *   BookmarksMenu / "Mobile Bookmarks" -> ROOT_MOBILE (the folder itself is not a node)
 *
 * Returns { nodes: [{ localId, parentLocalId, title, url, index, isFolder }], stats }.
 * localId is the node's WebBookmarkUUID; index counts only kept siblings.
 */
function flattenSafariTree(rootObj) {
  const nodes = [];
  const ignored = [];
  const seen = new Set();
  const stats = { bookmarks: 0, folders: 0, ignored, roots: { ROOT_BAR: false, ROOT_OTHER: false, ROOT_MOBILE: false } };
  const ignore = (reason, n) => ignored.push({ reason, type: (n && n.WebBookmarkType) || null });

  function walk(list, parentLocalId, { hoistMobile = false } = {}) {
    let index = 0;
    for (const c of (Array.isArray(list.Children) ? list.Children : [])) {
      if (!c || typeof c !== 'object') { ignore('not_a_node', null); continue; }
      const type = c.WebBookmarkType;

      if (hoistMobile && type === TYPE_LIST && c.Title === MOBILE_FOLDER_TITLE && !stats.roots.ROOT_MOBILE) {
        stats.roots.ROOT_MOBILE = true;
        walk(c, ROOT_LOCAL.ROOT_MOBILE);
        continue;
      }
      if (type !== TYPE_LIST && type !== TYPE_LEAF) { ignore('unsupported_type', c); continue; }

      const uuid = typeof c.WebBookmarkUUID === 'string' ? c.WebBookmarkUUID : '';
      if (!uuid) { ignore('missing_uuid', c); continue; }
      if (seen.has(uuid)) { ignore('duplicate_uuid', c); continue; }

      if (type === TYPE_LEAF) {
        const url = typeof c.URLString === 'string' ? c.URLString : '';
        if (!url) { ignore('leaf_without_url', c); continue; }
        seen.add(uuid);
        const title = (c.URIDictionary && typeof c.URIDictionary.title === 'string') ? c.URIDictionary.title
          : (typeof c.Title === 'string' ? c.Title : '');
        nodes.push({ localId: uuid, parentLocalId, title, url, index: index++, isFolder: false });
        stats.bookmarks++;
      } else {
        seen.add(uuid);
        nodes.push({ localId: uuid, parentLocalId, title: typeof c.Title === 'string' ? c.Title : '', url: null, index: index++, isFolder: true });
        stats.folders++;
        walk(c, uuid);
      }
    }
  }

  for (const top of rootObj.Children) {
    const isList = top && top.WebBookmarkType === TYPE_LIST;
    if (isList && top.Title === 'BookmarksBar' && !stats.roots.ROOT_BAR) {
      stats.roots.ROOT_BAR = true;
      walk(top, ROOT_LOCAL.ROOT_BAR);
    } else if (isList && top.Title === 'BookmarksMenu' && !stats.roots.ROOT_OTHER) {
      stats.roots.ROOT_OTHER = true;
      walk(top, ROOT_LOCAL.ROOT_OTHER, { hoistMobile: true });
    } else {
      ignore('top_level_not_allowlisted', top);
    }
  }
  return { nodes, stats };
}

module.exports = { DEFAULT_PLIST_PATH, ROOT_LOCAL, BridgeError, readPlistFile, flattenSafariTree };
