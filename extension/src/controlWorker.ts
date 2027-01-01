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

const retry = 'interpreter-reconnect'
const preference = 'connection-disabled'
let paused = false
let retryPending = false
let attempt = 0
let writes = Promise.resolve()
function schedule() {
  if (paused || active) return
  retryPending = true
  title('Interpreter unavailable — retrying. Click to disconnect')
  void chrome.alarms.create(retry, { delayInMinutes: 0.5 }).catch(() => title('Interpreter unavailable — restart Chrome'))
}
async function start() {
  if (active || paused) return
  const ticket = ++attempt
  try {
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
  title('Connecting to Interpreter — click to disconnect')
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
  const ticket = ++attempt
  const off = !!active || (!paused && retryPending)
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
    title('Interpreter disconnected — preference could not be saved')
  })
})
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === retry) void start() })
chrome.runtime.onStartup.addListener(() => { void start() })
chrome.runtime.onInstalled.addListener(details => {
  void start()
  void chrome.contextMenus.removeAll()
  if (!import.meta.env.TESTING && __PLAYWRITER_OPEN_WELCOME_PAGE__ && details.reason === 'install') {
    void chrome.tabs.create({ url: 'src/welcome.html' })
  }
})
void start()
