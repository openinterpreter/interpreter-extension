// Use the identical URL gate before command admission and at dispatch.
export function chromeWebUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#]/i.test(value) || value.length > 2048
    || /[\\\s\p{C}]/u.test(value) || /%(?:00|0a|0d)/i.test(value)
    || /^[^:]+:\/\/[^/?#]*@/.test(value)) return
  try {
    const url = new URL(value)
    const host = url.hostname.replace(/\.+$/, '')
    if (!host || !['https:', 'http:'].includes(url.protocol) || url.username || url.password
      || /(^|\.)(chrome\.google\.com|chromewebstore\.google\.com|microsoftedge\.microsoft\.com)$/.test(host)
      || (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
      || url.href.length > 2048) return
    return url.href
  } catch { return }
}

// The worker owns the current operation and verifies its normal source window
// immediately before this call. No yield between that check and the one issue.
// A rejected or ambiguous browser response after issue is not a cancellation.
export async function openTab(url: string, windowId: number): Promise<boolean> {
  const destination = chromeWebUrl(url)
  if (!destination || !Number.isSafeInteger(windowId) || windowId < 0 || chrome.extension.inIncognitoContext !== false) return false
  // Keep the composer in front. Switching tabs is a separate explicit action.
  const tab = await chrome.tabs.create({ windowId, url: destination, active: false })
  if (tab.active !== false || tab.incognito !== false || tab.windowId !== windowId || !tab.id || tab.id < 1) {
    throw new Error('Chrome tab creation is unconfirmed.')
  }
  return true
}

function targetId(id: number): boolean {
  return Number.isSafeInteger(id) && id > 0 && chrome.extension.inIncognitoContext === false
}

export async function navigateTab(url: string, tabId: number): Promise<boolean> {
  const destination = chromeWebUrl(url)
  if (!destination || !targetId(tabId)) return false
  const tab = await chrome.tabs.update(tabId, { url: destination })
  if (tab?.id !== tabId || tab.incognito !== false) throw new Error('Chrome navigation is unconfirmed.')
  return true
}

export async function switchTab(tabId: number): Promise<boolean> {
  if (!targetId(tabId)) return false
  const tab = await chrome.tabs.update(tabId, { active: true })
  if (tab?.id !== tabId || tab.incognito !== false || !tab.active) throw new Error('Chrome switch is unconfirmed.')
  return true
}

// The owning worker verifies a remaining sibling in this exact normal window
// before the final live check. Never infer that from a tab ID or active state.
export async function closeTab(tabId: number, siblingVerified = false): Promise<boolean> {
  if (!targetId(tabId) || siblingVerified !== true) return false
  await chrome.tabs.remove(tabId)
  return true
}

