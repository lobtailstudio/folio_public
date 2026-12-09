// Automatic local bookmark backups
// Loaded by background.js via importScripts; shares the service worker global scope.
// Load order matters: top-level code runs in this order.

// ---- Otomatik yerel bookmark yedekleri ------------------------------------
// autoBackupEnabled ayarı yıllardır vardı ama onu OKUYAN kod yoktu — yedek
// hiç alınmıyordu. Gerçek mekanizma: ayarlanabilir aralıklı alarm + riskli
// işlemler (profil değiştirme/birleştirme) öncesi anlık yedek. Son 5 tutulur.
const AUTO_BACKUP_ALARM = 'folioAutoBackup';
const AUTO_BACKUP_KEEP = 5;

async function createAutoBackup(reason) {
  try {
    const tree = await chrome.bookmarks.getTree();
    const key = `autoBackup_${Date.now()}`;
    await chrome.storage.local.set({ [key]: { timestamp: Date.now(), reason: reason || 'scheduled', data: tree } });
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter(k => k.startsWith('autoBackup_')).sort().reverse();
    if (keys.length > AUTO_BACKUP_KEEP) {
      await chrome.storage.local.remove(keys.slice(AUTO_BACKUP_KEEP));
    }
  } catch (e) {
    console.warn('[autoBackup] failed:', e?.message || e);
  }
}

async function scheduleAutoBackup() {
  const { autoBackupIntervalHours } = await chrome.storage.local.get(['autoBackupIntervalHours']);
  const hours = autoBackupIntervalHours === undefined ? 12 : Number(autoBackupIntervalHours);
  await chrome.alarms.clear(AUTO_BACKUP_ALARM);
  if (hours > 0) {
    chrome.alarms.create(AUTO_BACKUP_ALARM, { periodInMinutes: hours * 60, delayInMinutes: 5 });
  }
}
scheduleAutoBackup();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AUTO_BACKUP_ALARM) createAutoBackup('scheduled');
});
