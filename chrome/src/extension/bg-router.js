// Alarms, startup/install handlers and the chrome.runtime.onMessage router
// Loaded by background.js via importScripts; shares the service worker global scope.
// Load order matters: top-level code runs in this order.


// Event listeners
// Cloud backup: track bookmark edits for merge + run on a schedule.
const CLOUD_BACKUP_ALARM = 'cloudBackupSync';
const CLOUD_BACKUP_INTERVAL_MIN = 2;
const RAINDROP_AUTH_RETRY_ALARM = 'raindropAuthRetry';
const RAINDROP_AUTH_RETRY_INTERVAL_MIN = 24 * 60;
FolioCloudSync.installListeners();
chrome.alarms.create(CLOUD_BACKUP_ALARM, { periodInMinutes: CLOUD_BACKUP_INTERVAL_MIN });
chrome.alarms.create(RAINDROP_AUTH_RETRY_ALARM, { periodInMinutes: RAINDROP_AUTH_RETRY_INTERVAL_MIN });

// Raindrop login data used to live in storage.sync, which Chrome uploads to the
// user's Google account. Move it to storage.local once, then wipe the synced copy.
const CONNECTION_KEYS = ['accessToken', 'refreshToken', 'tokenExpiresAt', 'clientId', 'clientSecret', 'managedOAuth', 'managedOAuthBaseUrl', 'redirectUri'];
async function migrateConnectionToLocal() {
  try {
    const synced = await chrome.storage.sync.get(CONNECTION_KEYS);
    if (!Object.keys(synced).length) return;
    const local = await chrome.storage.local.get(CONNECTION_KEYS);
    await chrome.storage.local.set({ ...synced, ...local });
    await chrome.storage.sync.remove(CONNECTION_KEYS);
  } catch (e) { console.error('Connection storage migration failed:', e); }
}
migrateConnectionToLocal();

chrome.runtime.onStartup.addListener(() => {
  syncManager.initialize();
});

chrome.runtime.onInstalled.addListener(async (details) => {
  // Apply smart defaults on fresh install
  if (details.reason === 'install') {
    Logger.info('First install detected - applying smart defaults');

    // Check if settings already exist (shouldn't on fresh install)
    const existing = await chrome.storage.sync.get(Object.keys(SMART_DEFAULTS));
    const needsDefaults = Object.keys(existing).length === 0;

    if (needsDefaults) {
      await chrome.storage.sync.set(SMART_DEFAULTS);
      Logger.info('Smart defaults applied successfully');
    }
  }

  // Initialize sync manager
  syncManager.initialize();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === syncManager.SYNC_ALARM_NAME) {
    syncManager.syncBookmarks();
  }
  if (alarm.name === CLOUD_BACKUP_ALARM) {
    FolioCloudSync.sync().catch((e) => console.warn('[cloudBackup] scheduled sync failed:', e?.message || e));
  }
  if (alarm.name === RAINDROP_AUTH_RETRY_ALARM) {
    (async () => {
      const { raindropAuthError } = await chrome.storage.local.get(['raindropAuthError']);
      if (!raindropAuthError) return;
      try {
        const token = await syncManager.ensureValidToken();
        if (token) {
          await chrome.storage.local.remove(['raindropAuthError']);
          Logger.info('[raindrop] auth recovered via daily retry — re-running sync');
          syncManager.syncBookmarks().catch(() => {});
        }
      } catch (e) {
        Logger.warn('[raindrop] daily auth retry failed:', e?.message || e);
      }
    })();
  }
});

// Message handler for options page communication
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  try {
    console.log('Background: Received message:', request.action);

    if (request.action === 'syncNow') {
      syncManager.syncBookmarks()
        .then(() => sendResponse({ success: true }))
        .catch((error) => sendResponse({ success: false, error: error.message }));
      return true; // Keep message channel open for async response
    }

    if (request.action === 'getAuthStatus') {
      console.log('🔐 Background: getAuthStatus request received');
      chrome.storage.local.get(['accessToken'])
        .then(({ accessToken }) => {
          const isAuthenticated = !!accessToken;
          console.log(`🔐 Background: Token exists: ${!!accessToken}, responding with authenticated: ${isAuthenticated}`);
          sendResponse({ authenticated: isAuthenticated });
        })
        .catch((error) => {
          console.error('🔐 Background: getAuthStatus error:', error);
          sendResponse({ authenticated: false, error: error.message });
        });
      return true;
    }

    if (request.action === 'cleanupDuplicates') {
      syncManager.getTargetRootId()
        .then((rootFolderId) => {
          console.log('cleanupDuplicates: got rootFolderId:', rootFolderId);
          return syncManager.cleanupAllDuplicates(rootFolderId);
        })
        .then((duplicatesRemoved) => {
          console.log('cleanupDuplicates: completed, removed:', duplicatesRemoved);
          sendResponse({ success: true, duplicatesRemoved: duplicatesRemoved || 0 });
        })
        .catch((error) => {
          console.error('cleanupDuplicates error:', error);
          sendResponse({ success: false, error: error?.message || 'Cleanup operation failed' });
        });
      return true; // Keep message channel open for async response
    }

    if (request.action === 'clearAllBookmarks') {
      self.__folioBulkOp = true;
      createAutoBackup('before-clear')
        .then(() => syncManager.clearAllSyncedBookmarks())
        .then((result) => {
          console.log('clearAllBookmarks: completed, result:', result);
          const bookmarksDeleted = result?.bookmarksDeleted || 0;
          sendResponse({ success: true, bookmarksDeleted });
        })
        .catch((error) => {
          console.error('clearAllBookmarks error:', error);
          sendResponse({ success: false, error: error?.message || 'Clear operation failed' });
        })
        .finally(() => { self.__folioBulkOp = false; });
      return true; // Keep message channel open for async response
    }

    // ---- Bookmark tools (cleanup / dead links / sessions / export) ----
    if (request.action && request.action.startsWith('tools.')) {
      const op = request.action.slice('tools.'.length);
      const run = async () => {
        const flatten = async () => {
          const tree = await chrome.bookmarks.getTree();
          const out = [];
          (function walk(nodes, path) {
            for (const n of nodes) {
              if (n.url) out.push({ id: n.id, title: n.title || n.url, url: n.url, dateAdded: n.dateAdded || 0, path });
              if (n.children) walk(n.children, n.title ? (path ? path + ' / ' + n.title : n.title) : path);
            }
          })(tree, '');
          return out;
        };
        switch (op) {
          case 'findDuplicates': {
            const flat = await flatten();
            const byUrl = new Map();
            for (const b of flat) {
              const key = b.url.replace(/\/$/, '');
              if (!byUrl.has(key)) byUrl.set(key, []);
              byUrl.get(key).push(b);
            }
            const groups = [...byUrl.values()]
              .filter(g => g.length > 1)
              .map(g => ({ url: g[0].url, items: g.sort((a, b) => a.dateAdded - b.dateAdded) }));
            return { groups, total: flat.length };
          }
          case 'removeBookmarks': {
            let removed = 0;
            for (const id of (request.ids || [])) {
              try { await chrome.bookmarks.remove(String(id)); removed++; } catch (_) {}
            }
            return { removed };
          }
          case 'checkLinks': {
            if (!(await FolioLicense.can('deadLinks'))) throw new Error('requires_pro');
            return await runDeadLinkScan();
          }
          case 'setAutoBackupInterval': {
            await chrome.storage.local.set({ autoBackupIntervalHours: Number(request.hours) || 0 });
            await scheduleAutoBackup();
            if (Number(request.hours) > 0) await createAutoBackup('interval-changed');
            return { hours: Number(request.hours) || 0 };
          }
          case 'getAutoBackupInterval': {
            const { autoBackupIntervalHours } = await chrome.storage.local.get(['autoBackupIntervalHours']);
            return { hours: autoBackupIntervalHours === undefined ? 12 : Number(autoBackupIntervalHours) };
          }
          case 'getDeadLinkReport': {
            const { deadLinkReport = null, deadLinkScanInterval = 0 } = await chrome.storage.local.get(['deadLinkReport', 'deadLinkScanInterval']);
            try { await chrome.action.setBadgeText({ text: '' }); } catch (_) {}
            return { report: deadLinkReport, intervalHours: deadLinkScanInterval };
          }
          case 'setDeadLinkScanInterval': {
            if (!(await FolioLicense.can('deadLinks'))) throw new Error('requires_pro');
            const hours = Number(request.hours) || 0;
            await chrome.storage.local.set({ deadLinkScanInterval: hours });
            await chrome.alarms.clear(DEADLINK_ALARM);
            if (hours > 0) chrome.alarms.create(DEADLINK_ALARM, { periodInMinutes: hours * 60, delayInMinutes: 10 });
            return { hours };
          }
          case 'importHtml': {
            // Netscape formatı UI'da parse edilir; buraya düz {folders:[{path,items}]} gelir
            const stamp = new Date().toISOString().slice(0, 10);
            self.__folioBulkOp = true;
            const rootFolder = await chrome.bookmarks.create({ parentId: '2', title: `Imported ${stamp}` });
            let created = 0;
            const makeTree = async (nodes, parentId) => {
              for (const n of nodes) {
                if (n.url) { await chrome.bookmarks.create({ parentId, title: (n.title || n.url).slice(0, 200), url: n.url }); created++; }
                else if (n.children) {
                  const f = await chrome.bookmarks.create({ parentId, title: (n.title || 'Folder').slice(0, 100) });
                  await makeTree(n.children, f.id);
                }
              }
            };
            try { await makeTree(request.nodes || [], rootFolder.id); }
            finally { self.__folioBulkOp = false; }
            return { created, folder: rootFolder.title };
          }
          case 'quickSave': {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            if (!tab?.url || !/^https?:/.test(tab.url)) throw new Error('not_a_page');
            const existing = await chrome.bookmarks.search({ url: tab.url });
            if (existing.length) return { id: existing[0].id, title: existing[0].title, duplicate: true };
            let inbox = (await chrome.bookmarks.search({ title: 'Folio Inbox' })).find(n => !n.url);
            if (!inbox) inbox = await chrome.bookmarks.create({ parentId: '2', title: 'Folio Inbox' });
            const b = await chrome.bookmarks.create({ parentId: inbox.id, title: (tab.title || tab.url).slice(0, 200), url: tab.url });
            return { id: b.id, title: b.title, url: b.url, duplicate: false };
          }
          case 'moveToFolder': {
            const name = String(request.folderName || '').trim().slice(0, 80);
            if (!name || !request.id) throw new Error('invalid_args');
            let folder = (await chrome.bookmarks.search({ title: name })).find(n => !n.url);
            if (!folder) folder = await chrome.bookmarks.create({ parentId: '2', title: name });
            await chrome.bookmarks.move(String(request.id), { parentId: folder.id });
            return { folder: name };
          }
          case 'cleanTrackingParams': {
            const TRACK = /^(utm_|fbclid|gclid|ttclid|mc_eid|mc_cid|igshid|si|ref_src)$/i;
            const flat = (await flatten()).filter(b => /^https?:/i.test(b.url) && b.url.includes('?'));
            let cleaned = 0;
            for (const b of flat) {
              try {
                const u = new URL(b.url);
                let dirty = false;
                for (const k of [...u.searchParams.keys()]) {
                  if (TRACK.test(k)) { u.searchParams.delete(k); dirty = true; }
                }
                if (dirty) {
                  const nu = u.toString().replace(/\?$/, '');
                  await chrome.bookmarks.update(b.id, { url: nu });
                  cleaned++;
                }
              } catch (_) {}
            }
            return { cleaned, scanned: flat.length };
          }
          case 'listTrash': {
            const { folioTrash = [] } = await chrome.storage.local.get(['folioTrash']);
            return { items: folioTrash };
          }
          case 'restoreTrash': {
            const { folioTrash = [] } = await chrome.storage.local.get(['folioTrash']);
            const item = folioTrash.find(t => t.key === request.key);
            if (!item) throw new Error('not_found');
            let dest = (await chrome.bookmarks.search({ title: 'Restored' })).find(n => !n.url);
            if (!dest) dest = await chrome.bookmarks.create({ parentId: '2', title: 'Restored' });
            await chrome.bookmarks.create({ parentId: dest.id, title: item.title, url: item.url });
            await chrome.storage.local.set({ folioTrash: folioTrash.filter(t => t.key !== request.key) });
            return { ok: true };
          }
          case 'clearTrash': {
            await chrome.storage.local.set({ folioTrash: [] });
            return { ok: true };
          }
          case 'setBulk': {
            // Options sayfası toplu import/restore sırasında auto-rules ve çöp
            // kaydedicisini susturur; işi bitince false ile geri açar.
            self.__folioBulkOp = !!request.on;
            return { on: !!request.on };
          }
          case 'getRules': {
            const { folioRules = [] } = await chrome.storage.local.get(['folioRules']);
            return { rules: folioRules };
          }
          case 'setRules': {
            if (!(await FolioLicense.can('autoRules'))) throw new Error('requires_pro');
            const rules = (request.rules || []).slice(0, 50).map(r => ({
              pattern: String(r.pattern || '').slice(0, 200),
              folder: String(r.folder || '').slice(0, 80),
            })).filter(r => r.pattern && r.folder);
            await chrome.storage.local.set({ folioRules: rules });
            return { rules };
          }
          case 'saveSession': {
            if (!(await FolioLicense.can('sessions'))) throw new Error('requires_pro');
            const tabs = await chrome.tabs.query({ currentWindow: true });
            const pages = tabs.filter(t => t.url && /^https?:/.test(t.url));
            if (!pages.length) throw new Error('no_tabs');
            const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
            let parent = (await chrome.bookmarks.search({ title: 'Sessions' })).find(n => !n.url);
            if (!parent) parent = await chrome.bookmarks.create({ parentId: '2', title: 'Sessions' });
            const folder = await chrome.bookmarks.create({ parentId: parent.id, title: stamp });
            for (const t of pages) {
              await chrome.bookmarks.create({ parentId: folder.id, title: (t.title || t.url).slice(0, 120), url: t.url });
            }
            return { saved: pages.length, folder: stamp };
          }
          default: throw new Error('unknown_tools_op');
        }
      };
      run()
        .then((data) => sendResponse({ success: true, data }))
        .catch((error) => sendResponse({ success: false, error: error?.message || String(error) }));
      return true;
    }

    // ---- Licensing (FolioLicense / Polar.sh) ----
    if (request.action && request.action.startsWith('license.')) {
      const op = request.action.slice('license.'.length);
      const run = async () => {
        switch (op) {
          case 'status':     return await FolioLicense.status();
          case 'activate':   return await FolioLicense.activate(request.key);
          case 'deactivate': return await FolioLicense.deactivate();
          case 'refresh':    return { plan: await FolioLicense.getPlan({ force: true }) };
          default: throw new Error('unknown_license_op');
        }
      };
      run()
        .then((data) => sendResponse({ success: true, data }))
        .catch((error) => sendResponse({ success: false, error: error?.message || String(error) }));
      return true;
    }

    // ---- AI Organizer ----
    if (request.action && request.action.startsWith('ai.')) {
      const op = request.action.slice('ai.'.length);
      const run = async () => {
        const mgr = new AIManager();
        switch (op) {
          case 'status':     return await mgr.getStatus();
          case 'saveConfig': return await mgr.saveConfig(request.provider, request.apiKey, request.model);
          case 'test':       { await mgr.initialize(); return { ok: await mgr.testConnection() }; }
          case 'getPrompt':  return await mgr.getOrganizePrompt();
          case 'setPrompt':  return await mgr.setOrganizePrompt(request.prompt);
          case 'analyze': {
            await mgr.initialize();
            const tree = await chrome.bookmarks.getTree();
            const flat = [];
            (function walk(nodes) {
              for (const n of nodes) {
                if (n.url) {
                  // Trim aggressively: the model only needs enough signal to
                  // categorize — long titles/query strings just burn budget.
                  let url = n.url;
                  try { const u = new URL(url); url = u.origin + u.pathname; } catch (_) {}
                  flat.push({
                    id: n.id,
                    title: (n.title || url).slice(0, 80),
                    url: url.slice(0, 100),
                  });
                }
                if (n.children) walk(n.children);
              }
            })(tree);
            // Char-budget cap instead of a fixed count: the worker rejects
            // prompts over 60k chars, and item sizes vary wildly. Budget =
            // 58k minus the (possibly customized) instruction template, so a
            // long custom prompt can't push the total over the limit.
            const { prompt: tpl } = await mgr.getOrganizePrompt();
            const BUDGET = Math.max(10000, 58000 - tpl.length);
            const capped = [];
            let size = 2;
            for (const b of flat) {
              const len = JSON.stringify(b).length + 1;
              if (size + len > BUDGET || capped.length >= 400) break;
              capped.push(b); size += len;
            }
            const topics = await mgr.analyzeTopics(capped, mgr.getAdapter());
            const lookup = {};
            for (const b of capped) lookup[b.id] = { title: b.title, url: b.url };
            return { topics, lookup, analyzed: capped.length, total: flat.length };
          }
          case 'apply': {
            // UI'dan gelen (kullanıcının düzenlediği) grupları uygula
            const groups = request.groups || [];
            let moved = 0, folders = 0;
            for (const g of groups) {
              const name = String(g.folder || g.suggestedFolder || g.topic || '').trim().slice(0, 80);
              const ids = (g.bookmarkIds || []).filter(Boolean);
              if (!name || !ids.length) continue;
              const folder = await chrome.bookmarks.create({ parentId: '2', title: name });
              folders++;
              for (const id of ids) {
                try { await chrome.bookmarks.move(String(id), { parentId: folder.id }); moved++; } catch (_) {}
              }
            }
            return { moved, folders };
          }
          case 'suggestFolder': {
            await mgr.initialize();
            const [bm] = await chrome.bookmarks.get(String(request.id));
            if (!bm?.url) throw new Error('not_found');
            const tree = await chrome.bookmarks.getTree();
            const folders = [];
            (function walk(nodes, depth) {
              for (const n of nodes) {
                if (!n.url && n.title && depth > 0 && folders.length < 40) folders.push(n.title.slice(0, 60));
                if (n.children && depth < 3) walk(n.children, depth + 1);
              }
            })(tree, 0);
            const prompt = 'You file browser bookmarks into folders. Existing folders: '
              + JSON.stringify(folders)
              + '. Bookmark: ' + JSON.stringify({ title: (bm.title || '').slice(0, 120), url: bm.url.slice(0, 150) })
              + '. Pick the best existing folder, or propose ONE short new folder name only if nothing fits. '
              + 'Respond with ONLY this JSON, nothing else: {"folder":"<name>","isNew":<true|false>}';
            const raw = await mgr.getAdapter().analyze(prompt);
            const m = String(raw).match(/\{[\s\S]*\}/);
            if (!m) throw new Error('bad_ai_response');
            const parsed = JSON.parse(m[0]);
            const folder = String(parsed.folder || '').trim().slice(0, 80);
            if (!folder) throw new Error('bad_ai_response');
            return { folder, isNew: !!parsed.isNew };
          }
          case 'rename': {
            await mgr.initialize();
            const flat = await flattenAllBookmarks();
            const poor = flat.filter(b => {
              const t = (b.title || '').trim();
              return !t || t === b.url || /^https?:\/\//i.test(t) || t.length > 120;
            }).slice(0, 60);
            if (!poor.length) return { suggestions: [] };
            const payload = poor.map(b => ({ id: b.id, title: (b.title || '').slice(0, 150), url: b.url.slice(0, 120) }));
            const prompt = 'These browser bookmarks have poor titles (missing, raw URLs, or too long). '
              + 'Write a concise, descriptive title (max 60 chars, same language as the page implies) for each. '
              + 'Respond with ONLY a JSON array, nothing else: [{"id":"<id>","title":"<new title>"}] '
              + 'Bookmarks: ' + JSON.stringify(payload);
            const raw = await mgr.getAdapter().analyze(prompt);
            const m = String(raw).match(/\[[\s\S]*\]/);
            if (!m) throw new Error('bad_ai_response');
            const byId = new Map(poor.map(b => [String(b.id), b]));
            const suggestions = [];
            for (const it of JSON.parse(m[0])) {
              const src = byId.get(String(it.id));
              const title = String(it.title || '').trim().slice(0, 100);
              if (src && title && title !== src.title) {
                suggestions.push({ id: src.id, oldTitle: src.title, url: src.url, newTitle: title });
              }
            }
            return { suggestions, scanned: poor.length };
          }
          case 'renameApply': {
            let renamed = 0;
            for (const it of (request.items || [])) {
              try { await chrome.bookmarks.update(String(it.id), { title: String(it.title).slice(0, 100) }); renamed++; }
              catch (_) {}
            }
            return { renamed };
          }
          default: throw new Error('unknown_ai_op');
        }
      };
      run()
        .then((data) => sendResponse({ success: true, data }))
        .catch((error) => sendResponse({ success: false, error: error?.message || String(error) }));
      return true;
    }

    // ---- E2E encrypted cloud backup (FolioCloudSync) ----
    if (request.action && request.action.startsWith('cloudBackup.')) {
      const op = request.action.slice('cloudBackup.'.length);
      const run = async () => {
        switch (op) {
          case 'status':        return await FolioCloudSync.status();
          case 'setEnabled': {
            const cfg = (await chrome.storage.local.get(['cloudSync'])).cloudSync || {};
            await chrome.storage.local.set({ cloudSync: { ...cfg, enabled: !!request.enabled } });
            return { enabled: !!request.enabled };
          }
          case 'setup':         return await FolioCloudSync.setupNew();
          case 'join':          return request.key
            ? await FolioCloudSync.joinWithKey(request.key)
            : await FolioCloudSync.joinExisting(request.accountId, { passphrase: request.passphrase, recoveryKey: request.recoveryKey });
          case 'unlock':        return await FolioCloudSync.unlock({ key: request.key, passphrase: request.passphrase, recoveryKey: request.recoveryKey });
          case 'changePassphrase': return await FolioCloudSync.changePassphrase({ newPassphrase: request.passphrase });
          case 'startOver':     return await FolioCloudSync.startOver({ wipeServer: request.wipeServer !== false });
          case 'sync':          return await FolioCloudSync.sync();
          case 'upload':        return await FolioCloudSync.uploadOnly();
          case 'download':      return await FolioCloudSync.downloadOnly();
          case 'history':       return { versions: await FolioCloudSync.listHistory() };
          case 'disable':       return await FolioCloudSync.disable();
          case 'profiles':      return await FolioCloudSync.listProfiles();
          case 'createProfile':
            if (!(await FolioLicense.can('multiProfile'))) throw new Error('requires_pro');
            return await FolioCloudSync.createProfile(request.name);
          case 'switchProfile':
            if (!(await FolioLicense.can('multiProfile'))) throw new Error('requires_pro');
            await createAutoBackup('before-switch');
            return await FolioCloudSync.switchProfile(request.profileId, { mode: request.mode || 'replace' });
          case 'selectProfile':
            await createAutoBackup('before-select-profile');
            // Katılım sonrası ilk profil seçimi — mevcut profillerden birine
            // bağlanmak her planda serbest (yeni profil OLUŞTURMAK Pro).
            return await FolioCloudSync.selectProfile(request.profileId, request.mode);
          case 'renameProfile': return await FolioCloudSync.renameProfile(request.profileId, request.name);
          case 'deleteProfile': return await FolioCloudSync.deleteProfile(request.profileId);
          case 'extensions':    return await FolioCloudSync.getExtensionsBackup();
          case 'restoreVersion':
            if (!(await FolioLicense.can('historyRestore'))) throw new Error('requires_pro');
            return await FolioCloudSync.restoreVersion(request.version);
          case 'localExtensions': return { extensions: await FolioExtBackup.listInstalled() };
          default: throw new Error('unknown_cloud_backup_op');
        }
      };
      run()
        .then((data) => sendResponse({ success: true, data }))
        .catch((error) => sendResponse({ success: false, error: error?.message || String(error) }));
      return true; // async
    }
  } catch (e) {
    console.error("Critical error in onMessage listener:", e);
    sendResponse({ success: false, error: "A critical error occurred in the background script." });
  }
  return true; // Keep channel open for async responses
});
