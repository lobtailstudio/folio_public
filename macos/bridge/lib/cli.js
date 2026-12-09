'use strict';
// folio-bridge CLI. Phase 1 surface: setup, sync --dry-run, status.
//
// Everything with a side effect outside this process is injectable (fetch,
// keychain, secret prompt, output) so the test-suite never touches the real
// sync server, the real Keychain or the real Safari plist.

const fs = require('fs');
const { createBridge, BRIDGE_KEY, DEFAULT_BASE_URL } = require('./bridge.js');
const { DEFAULT_PLIST_PATH, BridgeError } = require('./safari-plist.js');

const SK = 'cloudSync';

const HELP = `Folio Safari Bridge (Faz 1 — yalnızca okuma)

Kullanım:
  folio-bridge setup [seçenekler]     Bu Mac'i Folio bulut hesabına bağla
  folio-bridge sync --dry-run         Ne değişeceğini göster (hiçbir şey yazmaz)
  folio-bridge status                 Bağlantı ve erişim durumunu göster

setup seçenekleri:
  (seçeneksiz)            Senkron anahtarını (FOLIO-…) sorar
  --account-id <id>       Eski tip hesap: hesap kimliği + parola sorar
  --recovery              --account-id ile: parola yerine kurtarma anahtarı sorar
  --profile <id>          Bağlanılacak bulut profili (birden fazla varsa)
  --force                 Zaten bağlıysa üzerine yaz

Ortak seçenekler:
  --plist <dosya>         Safari yer imi dosyası (varsayılan: ~/Library/Safari/Bookmarks.plist)
  --base-url <url>        Senkron sunucusu (varsayılan: ${DEFAULT_BASE_URL})
  --json                  Makinece okunur çıktı (sync, status)
  --verbose               Kuru çalıştırmada öğeleri tek tek listele

Gizli değerler (anahtar/parola) asla komut satırından alınmaz: terminalde
gizli girişle sorulur ya da standart girdiden okunur. Şifreleme anahtarı
macOS Anahtar Zinciri'nde saklanır, diske yazılmaz.
`;

function parseArgs(argv) {
  const out = { _: [] };
  const withValue = new Set(['account-id', 'profile', 'plist', 'base-url']);
  const flags = new Set(['dry-run', 'recovery', 'force', 'json', 'verbose', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { out.help = true; continue; }
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const [name, inline] = a.slice(2).split(/=(.*)/s);
    if (withValue.has(name)) {
      const v = inline !== undefined ? inline : argv[++i];
      if (v === undefined || v === '') throw new BridgeError('USAGE', `--${name} bir değer ister`);
      out[name] = v;
    } else if (flags.has(name)) {
      out[name] = true;
    } else {
      throw new BridgeError('USAGE', `Bilinmeyen seçenek: --${name}`);
    }
  }
  return out;
}

// Hidden prompt on a TTY; first line of stdin otherwise (e.g. `pbpaste | folio-bridge setup`).
function readSecretFromTerminal(label) {
  const stdin = process.stdin;
  return new Promise((resolve, reject) => {
    let buf = '';
    if (!stdin.isTTY) {
      stdin.setEncoding('utf8');
      stdin.on('data', (d) => { buf += d; });
      stdin.on('end', () => resolve(buf.split(/\r?\n/)[0]));
      stdin.on('error', reject);
      return;
    }
    process.stderr.write(`${label}: `);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (err, value) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
      if (err) reject(err); else resolve(value);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(null, buf);
        if (ch === '\u0003') return done(new BridgeError('CANCELLED', 'İptal edildi.'));
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
        else if (ch >= ' ') buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const mask = (id) => (id ? `${String(id).slice(0, 6)}…${String(id).slice(-4)}` : '—');
const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString('tr-TR') : 'hiç');

function resolvePlistPath(args, bridgeCfg) {
  return args.plist || process.env.FOLIO_BRIDGE_PLIST || (bridgeCfg && bridgeCfg.plistPath) || DEFAULT_PLIST_PATH;
}

async function main(argv, deps = {}) {
  const out = deps.out || ((s) => process.stdout.write(s + '\n'));
  const err = deps.err || ((s) => process.stderr.write(s + '\n'));
  try {
    const args = parseArgs(argv);
    const cmd = args._[0];
    if (args.help || !cmd || cmd === 'help') { out(HELP); return 0; }

    // Read bridge-only settings first (plist path) without touching the keychain.
    const probe = createBridge({ dir: deps.dir, keychain: deps.keychain, fetch: deps.fetch });
    const bridgeCfg = (await probe.storage.get([BRIDGE_KEY]))[BRIDGE_KEY] || {};
    const plistPath = resolvePlistPath(args, bridgeCfg);
    const bridge = createBridge({ dir: deps.dir, keychain: deps.keychain, fetch: deps.fetch, plistPath });
    const ctx = { args, out, err, bridge, bridgeCfg, plistPath, readSecret: deps.readSecret || readSecretFromTerminal };

    if (cmd === 'setup') return await cmdSetup(ctx);
    if (cmd === 'sync') return await cmdSync(ctx);
    if (cmd === 'status') return await cmdStatus(ctx);
    throw new BridgeError('USAGE', `Bilinmeyen komut: ${cmd}\n\n${HELP}`);
  } catch (e) {
    err(`Hata: ${friendly(e)}`);
    return e && e.code === 'USAGE' ? 2 : 1;
  }
}

function friendly(e) {
  if (e instanceof BridgeError) return e.message;
  const m = (e && e.message) || String(e);
  const map = {
    invalid_key: 'Bu bir Folio senkron anahtarına benzemiyor (FOLIO-XXXX-… biçiminde olmalı).',
    no_account: 'Bu anahtar/kimlik için bulutta hesap bulunamadı.',
    wrong_secret: 'Anahtar ya da parola yanlış.',
    locked: 'Şifreleme anahtarı Anahtar Zinciri\'nde bulunamadı. `folio-bridge setup --force` ile yeniden bağla.',
  };
  if (map[m]) return map[m];
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT/i.test(m)) return `Senkron sunucusuna ulaşılamadı (${m}).`;
  return m;
}

// ---------------- setup ----------------
async function cmdSetup({ args, out, bridge, plistPath, readSecret }) {
  const { engine, storage } = bridge;
  const existing = (await storage.get([SK]))[SK];
  if (existing && existing.accountId && !args.force) {
    throw new BridgeError('ALREADY_LINKED',
      `Bu Mac zaten bir Folio hesabına bağlı (${mask(existing.accountId)}). Yeniden bağlamak için --force ekle.`);
  }

  // Any failure below (wrong key, server unreachable, unknown profile) puts the
  // previous link back exactly as it was, including its Keychain entry.
  const rollback = async () => {
    if (existing && existing.accountId) await storage.set({ [SK]: existing });
    else await storage.remove([SK]);
  };

  let cfg, profile;
  try {
    // The engine reads baseUrl from config while joining; joining then rewrites
    // the config, so it is put back afterwards.
    const baseUrl = args['base-url'] ? String(args['base-url']).replace(/\/$/, '') : null;
    if (baseUrl) await storage.set({ [SK]: { baseUrl } });

    if (args['account-id']) {
      const label = args.recovery ? 'Kurtarma anahtarı' : 'Parola';
      const secret = (await readSecret(label) || '').trim();
      if (!secret) throw new BridgeError('USAGE', `${label} boş olamaz.`);
      await engine.joinExisting(String(args['account-id']).trim(), args.recovery ? { recoveryKey: secret } : { passphrase: secret });
    } else {
      const key = (await readSecret('Folio senkron anahtarı (FOLIO-…)') || '').trim();
      if (!key) throw new BridgeError('USAGE', 'Senkron anahtarı boş olamaz.');
      await engine.joinWithKey(key);
    }

    cfg = (await storage.get([SK]))[SK];
    if (baseUrl) { cfg = { ...cfg, baseUrl }; await storage.set({ [SK]: cfg }); }

    // Pick the cloud profile this Mac's Safari attaches to.
    const { profiles } = await engine.listProfiles();
    const list = () => profiles.map(p => `  ${p.id}  (${p.name})`).join('\n');
    if (args.profile) {
      profile = profiles.find(p => p.id === args.profile || p.name === args.profile);
      if (!profile) throw new BridgeError('PROFILE', `Profil bulunamadı: ${args.profile}\nMevcut profiller:\n${list()}`);
    } else if (profiles.length === 1) {
      profile = profiles[0];
    } else {
      throw new BridgeError('PROFILE', `Bulutta birden fazla profil var; --profile <id> ile seç:\n${list()}`);
    }

    // Attach with an empty base: the first real sync will be a 3-way merge
    // (union by signature), exactly like a second Chrome joining in "sync" mode.
    cfg = (await storage.get([SK]))[SK];
    await storage.set({
      [SK]: {
        ...cfg,
        enabled: true,
        activeProfileId: profile.id,
        needsProfilePick: false,
        profileStates: {
          [profile.id]: { base: { items: {} }, baseVersion: 0, guidToLocal: {}, localToGuid: {}, localMeta: {}, lastSyncAt: null },
        },
      },
      [BRIDGE_KEY]: { plistPath: plistPath === DEFAULT_PLIST_PATH ? null : plistPath, linkedAt: Date.now() },
    });
  } catch (e) {
    await rollback();
    throw e;
  }

  out('Bağlandı.');
  out(`  Hesap:   ${mask(cfg.accountId)}`);
  out(`  Profil:  ${profile.name} (${profile.id})`);
  out(`  Anahtar: macOS Anahtar Zinciri (${bridge.keychain.service})`);
  out(`  Durum:   ${storage.file}`);
  out('');
  out('Henüz hiçbir şey senkronlanmadı. Önce şunu çalıştır:  folio-bridge sync --dry-run');
  return 0;
}

// ---------------- sync --dry-run ----------------
async function cmdSync({ args, out, bridge, plistPath }) {
  if (!args['dry-run']) {
    throw new BridgeError('USAGE',
      'Bu sürümde yalnızca kuru çalıştırma var: `folio-bridge sync --dry-run`. ' +
      'Gerçek senkron (Safari\'ye ve buluta yazma) henüz yazılmadı (Faz 2).');
  }
  const { engine, adapter } = bridge;
  const r = await engine.dryRun();
  if (r.skipped) {
    const why = {
      disabled: 'Bu Mac henüz bir Folio hesabına bağlı değil. Önce: folio-bridge setup',
      needs_profile: 'Profil seçilmemiş. `folio-bridge setup --force --profile <id>` çalıştır.',
      locked: 'Şifreleme anahtarı Anahtar Zinciri\'nde bulunamadı. `folio-bridge setup --force` ile yeniden bağla.',
    }[r.skipped] || r.skipped;
    throw new BridgeError('NOT_READY', why);
  }
  const stats = adapter.lastStats || { bookmarks: 0, folders: 0, ignored: [], roots: {} };

  if (args.json) {
    const slim = (d) => ({ add: d.add.length, change: d.change.length, remove: d.remove.length, reorderOnly: d.reorderOnly });
    out(JSON.stringify({
      dryRun: true, profileId: r.profileId, profileName: r.profileName, profileExists: r.profileExists,
      remoteVersion: r.remoteVersion, firstSync: r.firstSync, plistPath,
      safari: { bookmarks: stats.bookmarks, folders: stats.folders, ignored: stats.ignored.length, roots: stats.roots },
      cloud: { items: r.counts.remote },
      safariToCloud: slim(r.toCloud), cloudToSafari: slim(r.toLocal),
    }, null, 2));
    return 0;
  }

  const line = (d) => `${d.add.length} ekleme / ${d.change.length} değişiklik / ${d.remove.length} silme` +
    (d.reorderOnly ? `  (değişikliklerin ${d.reorderOnly} tanesi yalnızca sıra)` : '');
  out('Folio Safari Bridge — kuru çalıştırma (hiçbir yere hiçbir şey yazılmadı)');
  out('');
  out(`Profil:  ${r.profileName || '(bulutta henüz yok)'} (${r.profileId}) · bulut sürümü v${r.remoteVersion}`);
  out(`Safari:  ${stats.bookmarks} yer imi, ${stats.folders} klasör` +
    (stats.ignored.length ? ` · ${stats.ignored.length} düğüm yok sayıldı (Okuma Listesi, Geçmiş vb.)` : ''));
  out(`Bulut:   ${r.counts.remote} öğe`);
  out('');
  out(`Safari'den buluta gidecek:  ${line(r.toCloud)}`);
  out(`Buluttan Safari'ye gelecek: ${line(r.toLocal)}`);
  if (!r.profileExists) {
    out('');
    out(`Uyarı: "${r.profileId}" profili bulutta yok; gerçek senkron onu oluşturur.`);
  }
  if (r.firstSync) {
    out('');
    out('Not: Bu ilk eşleşme. Aynı klasörde aynı adresli yer imleri eşleştirildi; kalanlar iki tarafa eklenir, ilk senkronda hiçbir şey silinmez.');
  }
  if (!stats.roots.ROOT_MOBILE) {
    out('Not: Safari\'de "Mobile Bookmarks" klasörü bulunamadı; Chrome\'un mobil yer imleri Safari\'ye bu ad altında gelecek.');
  }
  if (args.verbose) {
    const show = (title, items) => {
      if (!items.length) return;
      out('');
      out(`${title} (${items.length}):`);
      for (const it of items.slice(0, 50)) out(`  ${it.type === 'folder' ? '[klasör]' : '        '} ${it.title || '(başlıksız)'}${it.url ? '  ' + it.url : ''}`);
      if (items.length > 50) out(`  … ve ${items.length - 50} tane daha`);
    };
    show('Buluta eklenecek', r.toCloud.add); show('Bulutta değişecek', r.toCloud.change); show('Buluttan silinecek', r.toCloud.remove);
    show('Safari\'ye eklenecek', r.toLocal.add); show('Safari\'de değişecek', r.toLocal.change); show('Safari\'den silinecek', r.toLocal.remove);
  }
  return 0;
}

// ---------------- status ----------------
async function cmdStatus({ args, out, bridge, plistPath }) {
  const { storage, keychain } = bridge;
  const cfg = (await storage.get([SK]))[SK] || {};
  const linked = !!cfg.accountId;
  const activeId = cfg.activeProfileId || null;
  const state = (cfg.profileStates || {})[activeId] || {};

  let plist = 'ok';
  try { fs.closeSync(fs.openSync(plistPath, 'r')); }
  catch (e) { plist = e.code === 'ENOENT' ? 'missing' : (e.code === 'EPERM' || e.code === 'EACCES') ? 'no_permission' : `error:${e.code}`; }

  const info = {
    linked,
    accountId: linked ? mask(cfg.accountId) : null,
    profileId: activeId,
    keyInKeychain: linked ? !!cfg.dekRaw : false,
    keychainService: keychain.service,
    baseUrl: cfg.baseUrl || DEFAULT_BASE_URL,
    stateFile: storage.file,
    plistPath,
    plistAccess: plist,
    lastSyncAt: state.lastSyncAt || null,
    mode: 'read-only (phase 1)',
  };
  if (args.json) { out(JSON.stringify(info, null, 2)); return 0; }

  out('Folio Safari Bridge — durum');
  out(`  Hesap:           ${linked ? `bağlı (${info.accountId})` : 'bağlı değil — `folio-bridge setup` çalıştır'}`);
  if (linked) {
    out(`  Profil:          ${activeId || 'seçilmedi'}`);
    out(`  Şifreleme anahtarı: ${info.keyInKeychain ? 'Anahtar Zinciri\'nde' : 'BULUNAMADI — `folio-bridge setup --force`'}`);
    out(`  Son senkron:     ${fmtTime(info.lastSyncAt)}`);
  }
  out(`  Sunucu:          ${info.baseUrl}`);
  out(`  Durum dosyası:   ${info.stateFile}`);
  out(`  Safari dosyası:  ${plistPath}`);
  out(`  Safari erişimi:  ${{
    ok: 'okunabiliyor',
    missing: 'dosya yok',
    no_permission: 'İZİN YOK — Sistem Ayarları → Gizlilik ve Güvenlik → Tam Disk Erişimi\'nde bu terminali ekle',
  }[plist] || plist}`);
  out('  Mod:             yalnızca okuma (Faz 1) — Safari\'ye ve buluta yazma yok');
  return 0;
}

module.exports = { main, parseArgs, HELP };
