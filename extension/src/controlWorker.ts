import { chromeControl } from './chromeControl'
import { detectBrowserName, getPersistentInstallId, readExtensionMetadata, writeExtensionMetadata, SENSITIVE_FIELD_SELECTOR } from './chromeProfile'

declare const __PLAYWRITER_OPEN_WELCOME_PAGE__: boolean

const host = 'com.interpreter.chrome_control'
// Match the sole allowed origin in all three native-host manifests.
// This guards package selection. The OS must independently attest the host.
const storeId = 'bboaaphdpllilofamfpommlbafpellnb'
const installId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
let active: AbortController | undefined
// Volatile session IDs only. An ended session cannot be admitted on a new
// native connection while this worker is alive.
const retiredSessions = new Set<string>()

function title(text: string) {
  void chrome.action.setTitle({ title: text }).catch(() => {})
}

const page = 'src/welcome.html'
// Older versions had no connection to the app that asks for this permission.
const firstOptional = '0.0.109'
const permission: chrome.permissions.Permissions = { permissions: ['nativeMessaging'] }
const retry = 'interpreter-reconnect'
const preference = 'connection-disabled'
let paused = false
let retryPending = false
let attempt = 0
let writes = Promise.resolve()
let linked = false
let asked = 0

// The only mark on the icon: the person has not connected Interpreter yet.
async function granted() {
  const yes = await chrome.permissions.contains(permission)
  void chrome.action.setBadgeText({ text: yes ? '' : '!' }).catch(() => {})
  if (!yes) {
    void chrome.action.setBadgeBackgroundColor({ color: '#6b7280' }).catch(() => {})
    title('Connect Interpreter')
  }
  return yes
}

// Reuse an open page. Opened by a click, or once after an install or update.
async function openPage(query = '') {
  const [tab] = await chrome.tabs.query({ url: chrome.runtime.getURL(page) + '*' })
  if (tab?.id === undefined) {
    await chrome.tabs.create({ url: page + query })
    return
  }
  await chrome.tabs.update(tab.id, { active: true })
  await chrome.windows.update(tab.windowId, { focused: true })
}

// Chrome adds connectNative only when a worker starts, not when the person
// allows it. So restart the extension once, and keep its page in the same tab.
const restarted = 'restarted-for-permission'
let restarting = false
async function restart() {
  if (restarting || await readExtensionMetadata(restarted)) return
  restarting = true
  const [tab] = await chrome.tabs.query({ url: chrome.runtime.getURL(page) + '*' })
  // A page that vanishes with the extension would close its tab, or the window.
  if (tab?.id !== undefined) await chrome.tabs.update(tab.id, { url: 'chrome://newtab/' })
  await new Promise(resolve => setTimeout(resolve, 500))
  await writes.catch(() => {})
  await writeExtensionMetadata(restarted, String(tab?.id ?? 'no page'))
  chrome.runtime.reload()
}
async function resume() {
  const id = await readExtensionMetadata(restarted)
  if (!id) return
  await writeExtensionMetadata(restarted, '')
  if (id === 'no page') return
  const tab = await chrome.tabs.get(Number(id)).catch(() => undefined)
  if (tab?.id !== undefined && tab.url?.startsWith('chrome://new')) await chrome.tabs.update(tab.id, { url: page })
  else if (!tab) await openPage()
}

function older(version: string | undefined, than: string) {
  const a = (version ?? '').split('.').map(Number)
  const b = than.split('.').map(Number)
  const i = b.findIndex((n, k) => (a[k] || 0) !== n)
  return i >= 0 && (a[i] || 0) < b[i]
}

function schedule() {
  if (paused || active) return
  retryPending = true
  title('Interpreter is not open. Click for help')
  void chrome.alarms.create(retry, { delayInMinutes: 0.5 }).catch(() => title('Interpreter is not available. Restart Chrome'))
}
async function start() {
  if (active || paused) return
  const ticket = ++attempt
  try {
    if (!await granted()) return
    if (typeof chrome.runtime.connectNative !== 'function') return await restart()
    await resume()
    await writes
    const off = await readExtensionMetadata(preference)
    if (ticket !== attempt || active || paused) return
    if (off !== undefined && off !== 'no') {
      paused = true
      title('Connect Interpreter')
      return
    }
    await connect()
  } catch { if (ticket === attempt) schedule() }
}

function disconnect() {
  const old = active
  active = undefined
  linked = false
  old?.abort()
  title('Connect Interpreter')
}

async function connect() {
  const owner = active = new AbortController()
  const { signal } = owner
  const lost = () => {
    if (active !== owner) return
    disconnect()
    schedule()
  }
  title('Connecting to Interpreter. Click to disconnect')
  try {
    if (chrome.runtime.id !== storeId || chrome.extension.inIncognitoContext !== false) {
      disconnect()
      title('Interpreter unavailable in this context')
      return
    }
    const { os } = await chrome.runtime.getPlatformInfo()
    if (signal.aborted || (os !== 'win' && os !== 'mac' && os !== 'linux')
      || await detectBrowserName() !== 'Chrome' || signal.aborted) return lost()
    const profile = await getPersistentInstallId()
    if (signal.aborted || typeof profile !== 'string' || !installId.test(profile)) return lost()
    const protocol = typeof chrome.runtime.onConnect?.addListener === 'function'
      && typeof chrome.runtime.onMessage?.addListener === 'function' && typeof chrome.tabs.sendMessage === 'function'
      && typeof chrome.scripting?.executeScript === 'function' ? 'chrome-control-v2' : 'chrome-control-v1'
    const port = chrome.runtime.connectNative(host)
    let ready = false
    const timeout = setTimeout(lost, 10_000)
    const send = (message: unknown) => {
      if (signal.aborted) return
      try { port.postMessage(message) } catch { lost() }
    }
    const control = chromeControl(send, () => ready && !signal.aborted, SENSITIVE_FIELD_SELECTOR, protocol === 'chrome-control-v2', retiredSessions)
    let watching = false
    const updated = (id: number, change: chrome.tabs.TabChangeInfo) => {
      if (change.status === 'loading' || change.url !== undefined || change.discarded) control.invalidate(id)
    }
    const removed = (id: number) => control.invalidate(id, 'disappeared')
    const detached = (id: number) => control.invalidate(id, 'not_ready')
    const replaced = (_newId: number, oldId: number) => control.invalidate(oldId, 'document_changed')
    const unwatch = () => {
      if (!watching) return
      watching = false
      chrome.tabs.onUpdated.removeListener(updated)
      chrome.tabs.onRemoved.removeListener(removed)
      chrome.tabs.onDetached.removeListener(detached)
      chrome.tabs.onReplaced.removeListener(replaced)
    }
    signal.addEventListener('abort', () => {
      clearTimeout(timeout)
      control.close()
      unwatch()
      port.disconnect()
    }, { once: true })
    port.onDisconnect.addListener(() => { void chrome.runtime.lastError; lost() })
    port.onMessage.addListener(message => {
      if (signal.aborted) return
      if (!ready) {
        if (message?.method !== 'ready' || message.protocol !== protocol || Object.keys(message).length !== 2) return lost()
        ready = true
        linked = true
        retryPending = false
        clearTimeout(timeout)
        void chrome.alarms.clear(retry)
        title('Disconnect Interpreter')
        return
      }
      if (message?.method === 'ready' || message?.method === 'connected') return lost()
      if (!watching && message?.method === 'prepare' && message.request?.kind === 'list') {
        watching = true
        chrome.tabs.onUpdated.addListener(updated)
        chrome.tabs.onRemoved.addListener(removed)
        chrome.tabs.onDetached.addListener(detached)
        chrome.tabs.onReplaced.addListener(replaced)
      }
      void control.receive(message).then(() => {
        if (!control.hasSession()) unwatch()
      }).catch(lost)
    })
    send({ method: 'connected', protocol, profile })
  } catch { lost() }
}

// A connection carries no permission. Persist only an explicit opt-out, never a grant.
chrome.action.onClicked.addListener(tab => {
  if (tab.incognito !== false) return
  void chrome.permissions.contains(permission).then(yes => {
    if (yes && (active || paused)) return toggle()
    if (yes) void start()
    return openPage()
  }).catch(() => {})
})

function toggle() {
  const ticket = ++attempt
  const off = !!active
  paused = off
  retryPending = false
  disconnect()
  void chrome.alarms.clear(retry)
  writes = writes.catch(() => {}).then(() => writeExtensionMetadata(preference, off ? 'yes' : 'no'))
  void writes.then(() => {
    if (ticket === attempt && !off) void start()
  }, () => {
    if (ticket !== attempt) return
    paused = true
    title('Interpreter is disconnected. The choice could not be saved')
  })
}

// The extension's own page asks for the state, and connects after its button.
// Scripts in web pages cannot use this, their address is not ours.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url?.split(/[?#]/)[0] !== chrome.runtime.getURL(page)
    || (message !== 'status' && message !== 'connect')) return
  if (message === 'connect' && paused) toggle()
  else if (!active && Date.now() - asked > 5000) {
    asked = Date.now()
    void start()
  }
  reply({ connected: linked, paused })
})
chrome.permissions.onAdded.addListener(() => { void start() })
chrome.permissions.onRemoved.addListener(() => {
  void granted().then(yes => {
    if (yes) return
    attempt++
    retryPending = false
    disconnect()
    return chrome.alarms.clear(retry)
  }).catch(() => {})
})
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === retry) void start() })
chrome.runtime.onStartup.addListener(() => { void start() })
chrome.runtime.onInstalled.addListener(details => {
  void start()
  void chrome.contextMenus.removeAll()
  if (import.meta.env.TESTING || !__PLAYWRITER_OPEN_WELCOME_PAGE__) return
  if (details.reason === 'install') void openPage()
  // Once: later updates come from a version that already had this page.
  if (details.reason === 'update' && older(details.previousVersion, firstOptional)) {
    void chrome.permissions.contains(permission).then(yes => yes ? undefined : openPage('?updated')).catch(() => {})
  }
})
void start()
