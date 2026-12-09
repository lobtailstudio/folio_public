// Trash: removed bookmarks kept locally for 30 days
// Loaded by background.js via importScripts; shares the service worker global scope.
// Load order matters: top-level code runs in this order.

// ---- Çöp kutusu (silinen yer imleri 30 gün yerelde tutulur) ----------------
const TRASH_KEY = 'folioTrash';
const TRASH_MAX = 500;
const TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
let _trashWrite = Promise.resolve();

chrome.bookmarks.onRemoved.addListener((_id, removeInfo) => {
  if (self.__folioApplying || self.__folioBulkOp) return; // sync/restore uygulaması çöpe girmez
  const node = removeInfo?.node;
  if (!node) return;
  const items = [];
  (function walk(n, path) {
    if (n.url) items.push({ title: n.title || n.url, url: n.url, path });
    if (n.children) for (const c of n.children) walk(c, path ? path + ' / ' + (n.title || '') : (n.title || ''));
  })(node, '');
  if (!items.length) return;
  const now = Date.now();
  _trashWrite = _trashWrite.then(async () => {
    const store = await chrome.storage.local.get([TRASH_KEY]);
    let trash = store[TRASH_KEY] || [];
    trash = trash.filter(t => now - t.deletedAt < TRASH_TTL_MS);
    for (let i = 0; i < items.length; i++) {
      trash.unshift({ key: `${now}_${i}_${Math.floor(Math.random() * 1e6)}`, ...items[i], deletedAt: now });
    }
    await chrome.storage.local.set({ [TRASH_KEY]: trash.slice(0, TRASH_MAX) });
  }).catch(() => {});
});

// Süresi dolanları başlangıçta ayıkla
(async () => {
  try {
    const store = await chrome.storage.local.get([TRASH_KEY]);
    const trash = store[TRASH_KEY] || [];
    const now = Date.now();
    const kept = trash.filter(t => now - t.deletedAt < TRASH_TTL_MS);
    if (kept.length !== trash.length) await chrome.storage.local.set({ [TRASH_KEY]: kept });
  } catch (_) {}
})();
