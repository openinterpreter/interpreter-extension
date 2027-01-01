type NavigatorWithUaData = Navigator & {
  userAgentData?: {
    brands: Array<{ brand: string; version: string }>
  }
}

const EXTENSION_DB_NAME = 'interpreter-extension'
const EXTENSION_DB_VERSION = 1
const EXTENSION_DB_STORE = 'metadata'
const EXTENSION_INSTALL_ID_KEY = 'relay-install-id'
// Injected functions run in separate frames without this module's closures. Pass the
// same filter to inventory and every ref resolver, before reading text or hashing.
export const SENSITIVE_FIELD_SELECTOR = [
  'input[type="password" i]',
  ...[
    'username', 'current-password', 'new-password', 'one-time-code', 'webauthn',
    'cc-name', 'cc-given-name', 'cc-additional-name', 'cc-family-name', 'cc-number',
    'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-csc', 'cc-type',
    'transaction-currency', 'transaction-amount',
  ].map((token) => `[autocomplete~="${token}" i]`),
].join(',')

export async function detectBrowserName(): Promise<string> {
  if ((chrome as unknown as { ghostPublicAPI?: unknown }).ghostPublicAPI) {
    return 'Ghost'
  }

  const navigatorWithUaData = navigator as NavigatorWithUaData
  const brands = navigatorWithUaData.userAgentData?.brands
  if (brands && brands.length > 0) {
    const brandNames = brands.map((brand) => {
      return brand.brand.trim().toLowerCase()
    })

    if (brandNames.some((brand) => brand === 'brave')) return 'Brave'
    if (brandNames.some((brand) => brand === 'microsoft edge')) return 'Edge'
    if (brandNames.some((brand) => brand === 'opera')) return 'Opera'
    if (brandNames.some((brand) => brand === 'vivaldi')) return 'Vivaldi'
    if (brandNames.some((brand) => brand === 'google chrome')) return 'Chrome'
    if (brandNames.some((brand) => brand === 'chromium')) return 'Chromium'
  }

  const ua = navigator.userAgent.toLowerCase()
  if (ua.includes('edg/')) return 'Edge'
  if (ua.includes('opr/')) return 'Opera'
  if (ua.includes('vivaldi')) return 'Vivaldi'
  if (ua.includes('brave')) return 'Brave'
  if (ua.includes('chrome')) return 'Chrome'
  return 'Chromium'
}

function openExtensionDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(EXTENSION_DB_NAME, EXTENSION_DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(EXTENSION_DB_STORE)) {
        db.createObjectStore(EXTENSION_DB_STORE)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('Failed to open extension database'))
  })
}

export async function readExtensionMetadata(key: string): Promise<string | undefined> {
  const db = await openExtensionDatabase()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(EXTENSION_DB_STORE, 'readonly')
      const store = tx.objectStore(EXTENSION_DB_STORE)
      const request = store.get(key)
      request.onsuccess = () => {
        const value = request.result
        resolve(typeof value === 'string' ? value : undefined)
      }
      request.onerror = () => reject(request.error ?? new Error(`Failed to read metadata key: ${key}`))
    })
  } finally {
    db.close()
  }
}

export async function writeExtensionMetadata(key: string, value: string): Promise<void> {
  const db = await openExtensionDatabase()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(EXTENSION_DB_STORE, 'readwrite')
      const store = tx.objectStore(EXTENSION_DB_STORE)
      const request = store.put(value, key)
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(new Error('Metadata update aborted'))
      request.onerror = () => reject(request.error ?? new Error(`Failed to write metadata key: ${key}`))
    })
  } finally {
    db.close()
  }
}

export async function getPersistentInstallId(): Promise<string> {
  const existing = await readExtensionMetadata(EXTENSION_INSTALL_ID_KEY)
  if (existing) {
    return existing
  }

  const installId = crypto.randomUUID()
  await writeExtensionMetadata(EXTENSION_INSTALL_ID_KEY, installId)
  return installId
}
