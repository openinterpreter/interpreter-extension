// Private feasibility action. Image data never crosses the service worker boundary.
import { chromeWebUrl } from './chromeNavigation'

type Target = { tab: number; window: number; document: string }
type Phase = 'check' | 'paint' | 'ready' | 'finish'
type Size = [number, number]
export const visibleSupported = () => typeof chrome.tabs.captureVisibleTab === 'function'
  && !!chrome.tabs.onActivated && typeof chrome.scripting?.executeScript === 'function'
  && typeof chrome.permissions?.contains === 'function' && !!chrome.permissions.onRemoved
  && chrome.extension.inIncognitoContext === false && typeof createImageBitmap === 'function'
  && typeof OffscreenCanvas === 'function' && typeof AbortSignal.any === 'function'

// Serialized into the exact isolated top document. No field getters or DOM data returned.
// Admit only small static text documents. The marker checks targeting, never content safety.
async function guard(phase: Phase, bits: number[], sensitive: string): Promise<boolean | Size> {
  type State = { key: string; release: () => boolean; canvas: HTMLCanvasElement }
  const world = globalThis as typeof globalThis & { __visible206?: State }
  const previous = world.__visible206
  const key = bits.join(',')
  const dom = (chrome as unknown as {dom?: {openOrClosedShadowRoot(el: Element): ShadowRoot | null}}).dom
  const valid = (marker?: HTMLCanvasElement) => {
    if (window !== top || window.length !== 0 || document.hasFocus() !== false || document.readyState !== 'complete'
      || document.visibilityState !== 'visible' || document.designMode !== 'off'
      || document.fullscreenElement || document.pictureInPictureElement || document.contentType !== 'text/html'
      || devicePixelRatio !== 1 || innerWidth < 300 || innerWidth > 1920 || innerHeight < 160 || innerHeight > 1080
      || !document.body || document.querySelector(sensitive) || document.getAnimations().length
      || document.adoptedStyleSheets.length || document.styleSheets.length || document.body.isContentEditable) return false
    const nodes = document.querySelectorAll('*')
    if (nodes.length > 500) return false
    for (const el of Array.from(nodes)) {
      if (el === marker) continue
      if (!(el instanceof HTMLElement) || dom?.openOrClosedShadowRoot(el) !== null
        || !/^(HTML|HEAD|META|TITLE|BODY|MAIN|ARTICLE|SECTION|HEADER|FOOTER|DIV|P|SPAN|H[1-6]|UL|OL|LI|BR|EM|STRONG|B|I|SMALL|HR|A)$/.test(el.tagName)
        || !el.getAttributeNames().every(k => k === 'lang' || k === 'dir' || (el.tagName === 'META' && k === 'charset')
          || (el.tagName === 'A' && k === 'href')) || el.isContentEditable) return false
      const style = getComputedStyle(el)
      if (style.backgroundImage !== 'none' || style.listStyleImage !== 'none' || style.filter !== 'none'
        || !['none','normal'].includes(getComputedStyle(el, '::before').content)
        || !['none','normal'].includes(getComputedStyle(el, '::after').content)) return false
    }
    const text = document.documentElement.textContent ?? ''
    if (!text.trim() || text.length > 12000 || /[^a-zA-Z0-9 .,!?()'\r\n\t-]/.test(text)
      || /pass|sign.?in|log.?in|user.?name|e.?mail|secret|security|verification|code|otp|pin|token|account|card|credit|debit|cvv|cvc|payment|billing|iban|ssn|auth|key|routing|bank|one.?time|private|confidential|[a-z0-9_-]{24}/i.test(text)
      || /\d{6}/.test(text.replace(/[\s.-]/g,''))) return false
    return true
  }
  if (phase === 'ready') return previous?.key === key && previous.canvas.isConnected && valid(previous.canvas)
  if (phase === 'finish') {
    if (!previous || previous.key !== key) return false
    let safe = false
    try { safe = valid(previous.canvas) } finally { if (!previous.release()) safe = false }
    return safe
  }
  if (previous || !valid()) return false
  if (phase === 'check') return true
  if (phase !== 'paint' || bits.length !== 16) return false
  const canvas = document.createElement('canvas')
  canvas.width = 256
  canvas.height = 8
  canvas.style.cssText = 'all:initial;display:block;position:fixed;top:0;left:0;pointer-events:none;z-index:2147483647'
  const ctx = canvas.getContext('2d')
  if (!ctx) return false
  const w = innerWidth, h = innerHeight
  const events = ['pagehide','visibilitychange','scroll','resize','focus','blur','input','beforeinput']
  const watch = new MutationObserver(cancel)
  const timer = setTimeout(cancel, 2500)
  function cancel() { release() }
  function release(): boolean {
    if (world.__visible206 !== state) return false
    const intact = !watch.takeRecords().length && w === innerWidth && h === innerHeight && canvas.isConnected
    watch.disconnect()
    clearTimeout(timer)
    for (const event of events) window.removeEventListener(event, cancel, true)
    delete world.__visible206
    canvas.remove()
    canvas.width = 0
    return intact
  }
  const state = world.__visible206 = {key, release, canvas}
  for (const event of events) window.addEventListener(event, cancel, true)
  for (let i = 0; i < 128; i++) {
    ctx.fillStyle = bits[i >> 3] & (1 << (i % 8)) ? '#fff' : '#000'
    ctx.fillRect(i * 2, 0, 2, 8)
  }
  document.body.appendChild(canvas)
  watch.observe(document, {subtree:true,childList:true,characterData:true,attributes:true})
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  const r = canvas.getBoundingClientRect()
  return world.__visible206 === state && valid(canvas) && r.left === 0 && r.top === 0 && r.width === 256 && r.height === 8
    ? [w,h] : false
}

async function compare(uri: string, bits: number[], size: Size, live: () => boolean) {
  const header = 'data:image/png;base64,'
  if (!live() || typeof uri !== 'string' || uri.length > 2_000_000 || !uri.startsWith(header)) return false
  const bytes = Uint8Array.from(atob(uri.slice(header.length)), ch => ch.charCodeAt(0))
  let image: ImageBitmap | undefined, pixels: Uint8ClampedArray | undefined
  let ctx: OffscreenCanvasRenderingContext2D | null = null
  try {
    const view = new DataView(bytes.buffer)
    if (bytes.length < 33 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a
      || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452
      || view.getUint32(16) !== size[0] || view.getUint32(20) !== size[1]) return false
    image = await createImageBitmap(new Blob([bytes], {type:'image/png'}))
    if (!live() || image.width !== size[0] || image.height !== size[1]) return false
    ctx = new OffscreenCanvas(256,8).getContext('2d')
    if (!ctx) return false
    ctx.drawImage(image,0,0,256,8,0,0,256,8)
    pixels = ctx.getImageData(0,0,256,8).data
    if (pixels.length !== 256*8*4) return false
    for (let i = 0; i < pixels.length; i += 4) {
      const k = (i >> 3) % 128
      const expected = bits[k >> 3] & (1 << (k % 8)) ? 255 : 0
      if (pixels[i] !== expected || pixels[i+1] !== expected || pixels[i+2] !== expected || pixels[i+3] !== 255) return false
    }
    return live()
  } finally {
    pixels?.fill(0)
    bytes.fill(0)
    ctx?.clearRect(0,0,256,8)
    image?.close()
  }
}

// Only the pending v2 operation can call this. No image or page data in the result.
export async function checkVisible(target: Target, sensitive: string, current: () => boolean,
  recheck: () => Promise<boolean>, signal: AbortSignal, issued: () => void): Promise<boolean> {
  if (!visibleSupported() || !current() || signal.aborted) return false
  const {tab,window:win,document:doc} = target
  const stop = new AbortController()
  const lifetime = AbortSignal.any([signal,stop.signal,AbortSignal.timeout(4500)])
  const live = () => !lifetime.aborted && current()
  const cancel = () => stop.abort()
  const bits = Array.from(crypto.getRandomValues(new Uint8Array(16)))
  const cleanup: (() => void)[] = []
  let source: string | undefined
  const lost = new Promise<false>(resolve => lifetime.addEventListener('abort', () => resolve(false), {once:true}))
  const exact = (t: chrome.tabs.Tab) => t.id === tab && t.windowId === win && t.url === source
    && t.incognito === false && t.discarded === false && t.status === 'complete' && !t.pendingUrl
  async function bound() {
    if (!live() || !await chrome.permissions.contains({origins:['<all_urls>']}) || !live()
      || !await recheck() || !live()) return
    const w = await chrome.windows.get(win)
    if (!live() || w.id !== win || w.focused !== false || w.type !== 'normal' || w.incognito !== false
      || (w.state !== 'normal' && w.state !== 'maximized')) return
    const t = await chrome.tabs.get(tab)
    if (!live() || !t.url || !chromeWebUrl(t.url) || typeof t.active !== 'boolean'
      || /[?#]|login|password|account|checkout|payment|billing|auth|sign.?in|bank|token|secret/i.test(t.url)) return
    source ??= t.url
    if (!exact(t)) return
    const active = await chrome.tabs.query({windowId:win,active:true})
    if (!live() || active.length !== 1 || t.active !== (active[0].id === tab)
      || (t.active && (!exact(active[0]) || !active[0].active))) return
    return t
  }
  async function check(phase: Phase) {
    const t = await bound()
    if (!live() || !t?.active) return
    const frames = await chrome.scripting.executeScript({
      target:{tabId:tab,documentIds:[doc]}, world:'ISOLATED', func:guard, args:[phase,bits,sensitive],
    })
    if (live() && frames.length === 1 && frames[0].frameId === 0 && frames[0].documentId === doc) return frames[0].result
  }
  async function run() {
    for (const event of [chrome.permissions.onRemoved, chrome.windows.onFocusChanged, chrome.windows.onBoundsChanged, chrome.windows.onRemoved,
      chrome.tabs.onAttached, chrome.tabs.onDetached, chrome.tabs.onCreated, chrome.tabs.onUpdated,
      chrome.tabs.onRemoved, chrome.tabs.onReplaced]) {
      event.addListener(cancel)
      cleanup.push(() => event.removeListener(cancel))
    }
    if (await check('check') !== true || !live()) return false
    const size = await check('paint')
    if (!Array.isArray(size) || size.length !== 2 || !size.every(Number.isInteger)
      || size[0] < 300 || size[0] > 1920 || size[1] < 160 || size[1] > 1080
      || await check('ready') !== true || !live()) return false
    // The desktop decision has a nonrenewable dispatch budget. Recheck
    // both the active tab and the budget immediately before browser issue.
    if (!(await bound())?.active || !live()) return false
    issued()
    let uri: string | undefined
    try {
      uri = await chrome.tabs.captureVisibleTab(win,{format:'png'})
      if (!live() || await check('finish') !== true || !live()) return false
      if (!await compare(uri,bits,size,live) || !live()) return false
      // Decoding can yield. Refuse a changed or newly protected document
      // even though the only result is a local discard receipt.
      return await check('check') === true && live()
    } finally { uri = undefined }
  }
  try { return await Promise.race([lost,run()]) }
  catch { return false }
  finally {
    cancel()
    bits.fill(0)
    for (const remove of cleanup) remove()
  }
}
