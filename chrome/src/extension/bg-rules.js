// Auto-rules: URL pattern -> folder (Pro)
// Loaded by background.js via importScripts; shares the service worker global scope.
// Load order matters: top-level code runs in this order.

// ---- Otomatik kurallar: domain/regex -> klasör (Pro) -----------------------
// Yeni eklenen yer imlerini kalıba göre klasöre taşır. Sync uygulaması ve
// toplu içe aktarma sırasında devre dışı (yoksa sync ile kavga eder).
function ruleMatches(rule, url) {
  const p = rule.pattern.trim();
  if (p.length > 2 && p.startsWith('/') && p.endsWith('/')) {
    try { return new RegExp(p.slice(1, -1), 'i').test(url); } catch (_) { return false; }
  }
  return url.toLowerCase().includes(p.toLowerCase());
}

chrome.bookmarks.onCreated.addListener(async (id, node) => {
  try {
    if (self.__folioApplying || self.__folioBulkOp) return;
    if (!node?.url || !/^https?:/i.test(node.url)) return;
    const { folioRules = [] } = await chrome.storage.local.get(['folioRules']);
    if (!folioRules.length) return;
    if (!(await FolioLicense.can('autoRules'))) return;
    const rule = folioRules.find(r => ruleMatches(r, node.url));
    if (!rule) return;
    let folder = (await chrome.bookmarks.search({ title: rule.folder })).find(n => !n.url);
    if (!folder) folder = await chrome.bookmarks.create({ parentId: '2', title: rule.folder });
    if (node.parentId === folder.id) return;
    await chrome.bookmarks.move(id, { parentId: folder.id });
  } catch (e) {
    console.warn('[autoRules] failed:', e?.message || e);
  }
});
