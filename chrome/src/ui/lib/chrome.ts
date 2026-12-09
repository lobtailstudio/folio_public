// Chrome extension API helpers

export interface StorageData {
  accessToken?: string
  refreshToken?: string
  tokenExpiresAt?: number
  managedOAuth?: boolean
  managedOAuthBaseUrl?: string
  clientId?: string
  clientSecret?: string
  redirectUri?: string
  lastSyncTime?: number
  syncIntervalMinutes?: number
  syncEnabled?: boolean
  targetFolderId?: string
  collectionsSort?: string
  bookmarksSort?: string
  rateLimitRpm?: number
  twoWayMode?: string
  selectedCollectionIds?: string[]
  topLevelOnly?: boolean
  collectionImportMode?: string
  lastBackupTime?: number
}

// Raindrop login data stays on this device (storage.local); everything else syncs.
// Keep in sync with CONNECTION_KEYS in background.js.
const LOCAL_KEYS = new Set(['accessToken', 'refreshToken', 'tokenExpiresAt', 'clientId', 'clientSecret', 'managedOAuth', 'managedOAuthBaseUrl', 'redirectUri'])

export async function getStorage(keys: (keyof StorageData)[]): Promise<StorageData> {
  const [local, synced] = await Promise.all([
    chrome.storage.local.get(keys.filter(k => LOCAL_KEYS.has(k))),
    chrome.storage.sync.get(keys.filter(k => !LOCAL_KEYS.has(k))),
  ])
  return { ...synced, ...local } as StorageData
}

export async function setStorage(data: Partial<StorageData>): Promise<void> {
  const entries = Object.entries(data)
  await Promise.all([
    chrome.storage.local.set(Object.fromEntries(entries.filter(([k]) => LOCAL_KEYS.has(k)))),
    chrome.storage.sync.set(Object.fromEntries(entries.filter(([k]) => !LOCAL_KEYS.has(k)))),
  ])
}

export async function removeStorage(keys: (keyof StorageData)[]): Promise<void> {
  await Promise.all([
    chrome.storage.local.remove(keys.filter(k => LOCAL_KEYS.has(k))),
    chrome.storage.sync.remove(keys.filter(k => !LOCAL_KEYS.has(k))),
  ])
}

export function sendMessage(msg: object): Promise<{ success: boolean; error?: string }> {
  return chrome.runtime.sendMessage(msg)
}

export function getTimeAgo(timestamp: number): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000)
  if (seconds < 60) return 'just now'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} hour${hours > 1 ? 's' : ''} ago`
  const days = Math.floor(hours / 24)
  return `${days} day${days > 1 ? 's' : ''} ago`
}

export async function readExtensionUrl(filename: string): Promise<string> {
  try {
    const res = await fetch(chrome.runtime.getURL(filename))
    if (!res.ok) return ''
    const raw = await res.text()
    const line = raw.split(/\r?\n/).map(s => s.trim()).find(s => s && !s.startsWith('#'))
    if (!line) return ''
    return /^https?:\/\//i.test(line) ? line : 'https://' + line
  } catch {
    return ''
  }
}
