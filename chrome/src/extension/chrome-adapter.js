// Folio Chrome adapter — the chrome.bookmarks / chrome.storage side of the
// sync engine (sync-engine.js). Code here was moved verbatim out of the old
// monolithic cloud-sync.js; behaviour is unchanged.
//
// Exposed as self.FolioChromeAdapter.

(function (root) {
  'use strict';

  // Virtual GUIDs for the fixed browser roots.
  const ROOT_LOCAL_TO_GUID = { '1': 'ROOT_BAR', '2': 'ROOT_OTHER', '3': 'ROOT_MOBILE' };
  const ROOT_GUID_TO_LOCAL = { ROOT_BAR: '1', ROOT_OTHER: '2', ROOT_MOBILE: '3' };
  const ROOT_GUIDS = new Set(Object.values(ROOT_LOCAL_TO_GUID));

  // ---------------- tree -> flat nodes ----------------
  async function readBrowserTree() {
    const tree = await chrome.bookmarks.getTree();
    const nodes = [];
    function walk(node, parentLocalId) {
      const isRoot = ROOT_LOCAL_TO_GUID[node.id] != null;
      if (!isRoot && node.id !== '0') {
        nodes.push({
          localId: node.id,
          parentLocalId,
          title: node.title || '',
          url: node.url || null,
          index: node.index || 0,
          isFolder: !node.url
        });
      }
      if (node.children) {
        for (const c of node.children) walk(c, isRoot ? node.id : (node.id === '0' ? null : node.id));
      }
    }
    for (const r of tree) walk(r, null);
    return nodes;
  }

  // ---------------- apply merged state -> browser ----------------
  async function _applyToBrowserInner(merged, profileState) {
    const guidToLocal = { ...(profileState.guidToLocal || {}) };
    const localToGuid = { ...(profileState.localToGuid || {}) };
    const items = merged.items;
    const errors = [];
    const pushErr = (op, guid, e) => errors.push({ op, guid, message: (e && e.message) || String(e) });

    const depth = (guid) => {
      let d = 0, g = guid, seen = new Set();
      while (g && !ROOT_GUIDS.has(g) && items[g] && !seen.has(g)) {
        seen.add(g); g = items[g].parentGuid; d++;
        if (d > 1000) break;
      }
      return d;
    };
    const resolveParentLocal = (parentGuid) => {
      if (!parentGuid) return '1';
      if (ROOT_GUID_TO_LOCAL[parentGuid]) return ROOT_GUID_TO_LOCAL[parentGuid];
      return guidToLocal[parentGuid] || null;
    };

    const dels = Object.values(items).filter(it => it.deleted && guidToLocal[it.guid]);
    dels.sort((a, b) => depth(b.guid) - depth(a.guid));
    for (const it of dels) {
      const localId = guidToLocal[it.guid];
      let removed = false;
      try {
        const [node] = await chrome.bookmarks.get(localId);
        if (node) {
          if (node.url) await chrome.bookmarks.remove(localId);
          else await chrome.bookmarks.removeTree(localId);
        }
        removed = true;
      } catch (e) {
        // "Can't find bookmark" means it was already gone — not an error.
        if (/Can't find/i.test(e && e.message || '')) removed = true;
        else pushErr('delete', it.guid, e);
      }
      if (removed) {
        delete localToGuid[localId];
        delete guidToLocal[it.guid];
      }
    }

    const live = Object.values(items).filter(it => !it.deleted);
    live.sort((a, b) => depth(a.guid) - depth(b.guid));
    for (const it of live) {
      const parentLocal = resolveParentLocal(it.parentGuid);
      if (!parentLocal) { pushErr('parent_unresolved', it.guid, new Error('parent missing')); continue; }
      const existingLocal = guidToLocal[it.guid];
      if (existingLocal) {
        let node;
        try { [node] = await chrome.bookmarks.get(existingLocal); } catch (_) { node = null; }
        if (!node) { delete guidToLocal[it.guid]; delete localToGuid[existingLocal]; }
        else {
          const upd = {};
          if ((node.title || '') !== (it.title || '')) upd.title = it.title || '';
          if (it.url && node.url !== it.url) upd.url = it.url;
          if (Object.keys(upd).length) {
            try { await chrome.bookmarks.update(existingLocal, upd); }
            catch (e) { pushErr('update', it.guid, e); }
          }
          if (String(node.parentId) !== String(parentLocal)) {
            try { await chrome.bookmarks.move(existingLocal, { parentId: parentLocal }); }
            catch (e) { pushErr('move', it.guid, e); }
          }
          continue;
        }
      }
      try {
        const created = await chrome.bookmarks.create({
          parentId: parentLocal,
          title: it.title || '',
          url: it.type === 'bookmark' ? it.url : undefined
        });
        guidToLocal[it.guid] = created.id;
        localToGuid[created.id] = it.guid;
      } catch (e) { pushErr('create', it.guid, e); }
    }

    const byParent = new Map();
    for (const it of live) {
      const key = it.parentGuid || 'ROOT_BAR';
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(it);
    }
    for (const [parentKey, sibs] of byParent) {
      sibs.sort((a, b) => (a.index || 0) - (b.index || 0));

      // Read the parent's current child order once and only move items whose
      // position is actually wrong. The previous unconditional move-per-item
      // meant O(n) bookmarks.move calls on EVERY sync (and the onMoved storm
      // re-stamped every item), even when nothing had changed.
      const parentLocal = resolveParentLocal(parentKey === 'ROOT_BAR' ? null : parentKey);
      let order = null;
      if (parentLocal) {
        try { order = (await chrome.bookmarks.getChildren(parentLocal)).map(c => c.id); }
        catch (_) { order = null; }
      }

      let idx = 0;
      for (const it of sibs) {
        const localId = guidToLocal[it.guid];
        if (!localId) continue;
        const cur = order ? order.indexOf(localId) : -2; // -2: order unknown, always move
        if (cur !== idx) {
          try {
            await chrome.bookmarks.move(localId, { index: idx });
            if (order) {
              if (cur >= 0) order.splice(cur, 1);
              order.splice(idx, 0, localId);
            }
          } catch (e) { pushErr('reorder', it.guid, e); }
        }
        idx++;
      }
    }

    return { guidToLocal, localToGuid, errors };
  }

  // Snapshot the entire (non-root) bookmark tree so we can restore on failure.
  async function _snapshotBookmarks() {
    const tree = await chrome.bookmarks.getTree();
    const roots = (tree[0] && tree[0].children) || [];
    return roots.map(r => ({ id: r.id, children: r.children || [] }));
  }

  async function _recreateNode(node, parentId) {
    const created = await chrome.bookmarks.create({
      parentId,
      title: node.title || '',
      url: node.url || undefined,
    });
    if (node.children && node.children.length) {
      for (const child of node.children) {
        await _recreateNode(child, created.id);
      }
    }
  }

  async function _restoreSnapshot(snapshot) {
    await _clearBrowser();
    for (const root of snapshot) {
      for (const child of (root.children || [])) {
        try { await _recreateNode(child, root.id); } catch (_) {}
      }
    }
  }

  // Clear all non-root browser bookmarks (used when switching profiles).
  async function _clearBrowser() {
    const tree = await chrome.bookmarks.getTree();
    for (const root of (tree[0]?.children || [])) {
      for (const child of (root.children || [])) {
        try {
          if (child.url) await chrome.bookmarks.remove(child.id);
          else await chrome.bookmarks.removeTree(child.id);
        } catch (_) {}
      }
    }
  }

  function subscribe(h) {
    chrome.bookmarks.onChanged.addListener((id) => h.onChanged(id));
    chrome.bookmarks.onMoved.addListener((id) => h.onMoved(id));
    chrome.bookmarks.onCreated.addListener(() => h.onCreated());
    chrome.bookmarks.onRemoved.addListener((id) => h.onRemoved(id));
  }

  root.FolioChromeAdapter = {
    roots: ROOT_GUID_TO_LOCAL,
    readTree: readBrowserTree,
    apply: _applyToBrowserInner,
    snapshot: _snapshotBookmarks,
    restoreSnapshot: _restoreSnapshot,
    clear: _clearBrowser,
    subscribe,
    readSettings: (keys) => chrome.storage.sync.get(keys),
    writeSettings: (obj) => chrome.storage.sync.set(obj),
    // rules/trash gibi dış dinleyiciler için görünür bayrak
    setApplying: (on) => { root.__folioApplying = on; },
  };
})(typeof self !== 'undefined' ? self : this);
