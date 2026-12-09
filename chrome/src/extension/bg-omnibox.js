// Omnibox quick search
// Loaded by background.js via importScripts; shares the service worker global scope.
// Load order matters: top-level code runs in this order.

// ---- Omnibox quick search: "f <sorgu>" adres çubuğundan bookmark açar ----
if (chrome.omnibox) {
  const esc = (t) => String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  chrome.omnibox.setDefaultSuggestion({ description: 'Folio: search your bookmarks' });
  chrome.omnibox.onInputChanged.addListener(async (text, suggest) => {
    if (!text.trim()) return suggest([]);
    const hits = (await chrome.bookmarks.search(text)).filter(b => b.url).slice(0, 6);
    suggest(hits.map(b => ({
      content: b.url,
      description: `${esc(b.title || b.url)} <url>${esc(b.url)}</url>`,
    })));
  });
  chrome.omnibox.onInputEntered.addListener(async (text, disposition) => {
    let url = text;
    if (!/^https?:/.test(url)) {
      const hits = (await chrome.bookmarks.search(text)).filter(b => b.url);
      if (hits.length) url = hits[0].url;
      else url = 'https://www.google.com/search?q=' + encodeURIComponent(text);
    }
    if (disposition === 'currentTab') chrome.tabs.update({ url });
    else chrome.tabs.create({ url, active: disposition === 'newForegroundTab' });
  });
}
