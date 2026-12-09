// Dead-link scanner (manual and scheduled)
// Loaded by background.js via importScripts; shares the service worker global scope.
// Load order matters: top-level code runs in this order.

// ---- Ölü link taraması (elle + zamanlanmış) --------------------------------
// tools.checkLinks ile alarm aynı çekirdeği kullanır; alarm sonucu saklar ve
// action rozetine kırık sayısını yazar (Tools sekmesi açılınca temizlenir).
const DEADLINK_ALARM = 'folioDeadLinkScan';

async function flattenAllBookmarks() {
  const tree = await chrome.bookmarks.getTree();
  const out = [];
  (function walk(nodes, path) {
    for (const n of nodes) {
      if (n.url) out.push({ id: n.id, title: n.title || n.url, url: n.url, path });
      if (n.children) walk(n.children, n.title ? (path ? path + ' / ' + n.title : n.title) : path);
    }
  })(tree, '');
  return out;
}

async function runDeadLinkScan({ fromAlarm = false } = {}) {
  // javascript:/data: bookmarklets fetch'te patlar ama "ölü link" değildir.
  const flat = (await flattenAllBookmarks()).filter(b => /^https?:/i.test(b.url)).slice(0, 800);
  const broken = [];
  const CONCURRENCY = 10;
  const probe = async (b) => {
    // no-cors: durum kodu okunamaz ama DNS/bağlantı/TLS ölümü reject olarak
    // gelir — sahte pozitifsiz "erişilemiyor" tespiti.
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try { await fetch(b.url, { method: 'HEAD', mode: 'no-cors', signal: ctrl.signal }); }
    catch (_) { broken.push({ id: b.id, title: b.title, url: b.url, path: b.path }); }
    finally { clearTimeout(t); }
  };
  for (let i = 0; i < flat.length; i += CONCURRENCY) {
    await Promise.all(flat.slice(i, i + CONCURRENCY).map(probe));
  }
  const result = { broken, scanned: flat.length, at: Date.now(), fromAlarm };
  if (fromAlarm) {
    await chrome.storage.local.set({ deadLinkReport: result });
    try {
      await chrome.action.setBadgeBackgroundColor({ color: '#FF5A5A' });
      await chrome.action.setBadgeText({ text: broken.length ? String(Math.min(broken.length, 99)) : '' });
    } catch (_) {}
  }
  return result;
}

async function scheduleDeadLinkScan() {
  const { deadLinkScanInterval } = await chrome.storage.local.get(['deadLinkScanInterval']);
  const hours = Number(deadLinkScanInterval) || 0;
  await chrome.alarms.clear(DEADLINK_ALARM);
  if (hours > 0) chrome.alarms.create(DEADLINK_ALARM, { periodInMinutes: hours * 60, delayInMinutes: 15 });
}
scheduleDeadLinkScan();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== DEADLINK_ALARM) return;
  FolioLicense.can('deadLinks').then((ok) => { if (ok) runDeadLinkScan({ fromAlarm: true }); });
});
