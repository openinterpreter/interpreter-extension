import { checkVisible, visibleSupported } from './chromeVisible'
import { chromeWebUrl, openTab, navigateTab, closeTab, switchTab } from './chromeNavigation'
// Matched native transport. The worker accepts one live relay socket.
// No grants or page data survive socket replacement, end or worker suspension.
type Wire = Record<string, unknown>
type Target = { tab: number; window: number; document: string; cursor?: string }
type LoadFailure = 'not_ready' | 'disappeared' | 'timeout' | 'document_changed'
type LoadTarget = Target & { failure?: LoadFailure }
const effects = { click: 'clicked', type: 'typed', append: 'appended', replace: 'replaced', scroll: 'scrolled', key: 'keyed', select: 'selected', open: 'opened',
  navigate: 'navigated', back: 'backed', switch: 'switched', close: 'closed', screenshot: 'visible_checked_discarded' } as const
type Request =
  | { kind: 'open' | 'navigate'; tab_ref: string; url: string }
  | { kind: 'back'; tab_ref: string }
  | { kind: 'switch' | 'close'; tab_ref: string }
  | { kind: 'screenshot'; tab_ref: string }
  | { kind: 'scroll'; tab_ref: string; delta_y: number }
  | { kind: 'select'; tab_ref: string; ref_id: string; option: string }
  | { kind: 'key'; tab_ref: string; ref_id: string; key: string }
  | { kind: 'type' | 'append' | 'replace'; tab_ref: string; ref_id: string; text: string }
  | { kind: 'list' }
  | { kind: 'wait'; load_ref: string }
  | { kind: 'read'; tab_ref: string; cursor?: string }
  | { kind: 'click'; tab_ref: string; ref_id: string }
type Effect = Extract<Request, {kind: keyof typeof effects}>
type Navigation = Extract<Effect, {kind: 'open' | 'navigate' | 'switch' | 'close'}>
type DocumentEffect = Exclude<Effect, Navigation | { kind: 'screenshot' }>
function navigation(r: Request): r is Navigation {
  return r.kind === 'open' || r.kind === 'navigate' || r.kind === 'switch' || r.kind === 'close'
}
function issue(request: Navigation, target: Target) {
  switch (request.kind) {
    case 'open': return openTab(request.url, target.window)
    case 'navigate': return navigateTab(request.url, target.tab)
    case 'switch': return switchTab(target.tab)
    case 'close': return closeTab(target.tab, true)
  }
}
function effect(r: Request): r is Effect { return r.kind !== 'list' && r.kind !== 'read' && r.kind !== 'wait' }
type Operation = {
  port?: chrome.runtime.Port
  blank?: boolean
  timely?: () => boolean
  paired: boolean
  finalCheck: boolean
  finalCommit?: () => Promise<void>
  loadTarget?: LoadTarget
  loadClock?: { mono: number; wall: number }
  phase?: 'staged' | 'waiting' | 'released' | 'offered' | 'checking'
    | 'document-queued' | 'awaiting-final' | 'final-checking'
  backFrom?: Target
  issued?: boolean
  cancelled?: boolean
  detach?: () => void
  veto?: () => void
  changed?: Set<number>; id: number; session: string; request: Request; prepared: boolean; executing: boolean
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const valid = (v: unknown): v is string => typeof v === 'string' && uuid.test(v)
function exact(x: unknown, shape: string): x is Wire {
  const keys = shape.split(' ')
  return !!x && typeof x === 'object' && !Array.isArray(x)
    && keys.length === Object.keys(x).length && keys.every(k => Object.hasOwn(x, k))
}
function decode(r: unknown): Request | undefined {
  if (exact(r, 'kind') && r.kind === 'list') return { kind: 'list' }
  if (exact(r, 'kind load_ref') && r.kind === 'read' && valid(r.load_ref)) return { kind: 'wait', load_ref: r.load_ref }
  if (exact(r, 'kind tab_ref') && r.kind === 'read' && valid(r.tab_ref)) return { kind: 'read', tab_ref: r.tab_ref }
  if (exact(r, 'kind tab_ref cursor') && r.kind === 'read' && valid(r.tab_ref) && valid(r.cursor)) {
    return { kind: 'read', tab_ref: r.tab_ref, cursor: r.cursor }
  }
  if (exact(r, 'kind tab_ref url') && (r.kind === 'open' || r.kind === 'navigate') && valid(r.tab_ref)) {
    const url = chromeWebUrl(r.url)
    if (url) return { kind: r.kind, tab_ref: r.tab_ref, url }
  }
  if (exact(r, 'kind tab_ref') && valid(r.tab_ref) && (r.kind === 'switch' || r.kind === 'close' || r.kind === 'back')) {
    return { kind: r.kind, tab_ref: r.tab_ref }
  }
  if (exact(r, 'kind tab_ref') && r.kind === 'screenshot' && valid(r.tab_ref) && visibleSupported()) {
    return { kind: r.kind, tab_ref: r.tab_ref }
  }
  if (exact(r, 'kind tab_ref delta_y') && r.kind === 'scroll' && valid(r.tab_ref)
    && typeof r.delta_y === 'number' && Number.isInteger(r.delta_y) && r.delta_y !== 0 && Math.abs(r.delta_y) <= 800) {
    return { kind: 'scroll', tab_ref: r.tab_ref, delta_y: r.delta_y }
  }
  if (exact(r, 'kind tab_ref ref_id key') && r.kind === 'key' && valid(r.tab_ref) && valid(r.ref_id)
    && typeof r.key === 'string' && ['ArrowLeft','ArrowRight','Home','End','Backspace','Delete',
      'Enter','Tab','Shift+Tab','Escape','ArrowUp','ArrowDown'].includes(r.key)) {
    return { kind: 'key', tab_ref: r.tab_ref, ref_id: r.ref_id, key: r.key }
  }
  if (exact(r, 'kind tab_ref ref_id option') && r.kind === 'select' && valid(r.tab_ref) && valid(r.ref_id)
    && typeof r.option === 'string' && /^[^\p{C}\p{Zl}\p{Zp}]{1,96}$/u.test(r.option) && r.option.trim()) {
    return { kind: 'select', tab_ref: r.tab_ref, ref_id: r.ref_id, option: r.option }
  }
  if (exact(r, 'kind tab_ref ref_id text') && (r.kind === 'type' || r.kind === 'append' || r.kind === 'replace')
    && valid(r.tab_ref) && valid(r.ref_id)
    && typeof r.text === 'string' && ((r.kind === 'replace' && r.text === '')
      || (/^[^\p{C}\p{Zl}\p{Zp}]{1,160}$/u.test(r.text) && r.text.trim()))) {
    return { kind: r.kind, tab_ref: r.tab_ref, ref_id: r.ref_id, text: r.text }
  }
  if (exact(r, 'kind tab_ref ref_id') && r.kind === 'click' && valid(r.tab_ref) && valid(r.ref_id)) {
    return { kind: 'click', tab_ref: r.tab_ref, ref_id: r.ref_id }
  }
}
function eligible(tab: chrome.tabs.Tab, allowLoading = false) {
  if (tab.incognito !== false || !tab.id || tab.id < 1 || tab.windowId < 0 || !tab.url
    || tab.pendingUrl || tab.discarded || (tab.status !== 'complete' && !(allowLoading && tab.status === 'loading'))) return false
  try {
    const u = new URL(tab.url)
    const host = u.hostname.toLowerCase().replace(/\.+$/, '')
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password
      && !['chrome.google.com', 'chromewebstore.google.com', 'microsoftedge.microsoft.com'].includes(host)
  } catch { return false }
}

type Action = { request: DocumentEffect; nonce: string; paired: boolean; finalCheck?: boolean }
type Outcome = 'cancelled' | typeof effects[keyof typeof effects] | 'unknown'

// Runs in Chrome's isolated top document. Only data crosses the boundary.
// The first terminal transition here owns the effect and its receipt.
export async function pageOperation(sensitive: string, action: Action | null, page: { retain: boolean; cursor?: string; token?: string }) {
  const { retain } = page
  type Entry = { node: WeakRef<HTMLElement>; label: string; href: string | null; fieldKind?: string; writable: boolean; selectable: boolean; editable: boolean }
  type Position = { token: string; node: WeakRef<Node>; line: number; offset: number }
  const world = globalThis as typeof globalThis & { interpreterElements?: Map<string, Entry>; interpreterPage?: Position }
  const resume = world.interpreterPage
  world.interpreterPage = undefined
  const editing = 'input,textarea,select,[contenteditable]'
  const privateArea = '[hidden],[inert],[aria-hidden="true"],[contenteditable]'
  const restricted = /pass(word|code|phrase)?|user.?name|login|e.?mail|secret|security|verification|code|otp|pin|token|account|card|credit|debit|cvv|cvc|payment|billing|iban|ssn|auth|key|routing|bank|one.?time/i
  const textTypes = ['text', 'search', 'email', 'tel', 'number', 'date', 'time']
  const fieldKind = (el: HTMLElement) => el instanceof window.HTMLInputElement ? el.type
    : el instanceof window.HTMLTextAreaElement ? 'textarea' : undefined
  function ordinaryField(el: HTMLInputElement | HTMLTextAreaElement) {
    if (el.closest(privateArea)
      || el.closest(sensitive) || el.hasAttribute('readonly') || el.hasAttribute('list')
      || el.matches(':disabled,[aria-readonly="true"],[aria-labelledby]')) return false
    const type = fieldKind(el)
    const autocomplete = el.getAttribute('autocomplete')?.toLowerCase()
    if ((autocomplete !== null && autocomplete !== undefined && autocomplete !== 'off'
      && !((type === 'email' || type === 'tel') && autocomplete === type))
      || el.form?.querySelector(sensitive)) return false
    const labels = Array.from(el.labels ?? [])
    if (labels.some(l => l.querySelector(sensitive) || l.closest(privateArea))) return false
    const identity = [el.id, el.name, el.placeholder, el.title, el.getAttribute('aria-label'),
      ...labels.map(l => l.innerText)].join(' ').normalize('NFKC').replace(/[\p{C}]/gu, '')
    // A contact-email field may be called Email. Login, account and
    // autofill credential identifiers still exclude it.
    return !!identity.trim() && !restricted.test(type === 'email' ? identity.replace(/e[ -]?mail/gi, ' ') : identity)
  }
  function plainField(el: HTMLElement): el is HTMLInputElement | HTMLTextAreaElement {
    return ((el instanceof window.HTMLInputElement && (el.getAttribute('type') === null
      || textTypes.includes(el.getAttribute('type')!.toLowerCase())) && textTypes.includes(el.type))
      || el instanceof window.HTMLTextAreaElement) && ordinaryField(el)
  }
  function toggleField(el: HTMLElement): el is HTMLInputElement {
    return el instanceof window.HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox') && ordinaryField(el)
  }
  function radioGroup(el: HTMLInputElement) {
    return el.type === 'radio' && !!el.name
      ? Array.from(document.querySelectorAll<HTMLInputElement>('input[type="radio" i]'))
        .filter(peer => peer.name === el.name && peer.form === el.form && peer.getRootNode() === el.getRootNode())
      : [el]
  }
  function validValue(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
    if (field.maxLength >= 0 && field.maxLength < value.length) return false
    if (!(field instanceof window.HTMLInputElement) || !['email', 'number', 'date', 'time'].includes(field.type) || value === '') return true
    const probe = document.createElement('input')
    probe.type = field.type
    for (const attr of ['min', 'max', 'step', 'pattern', 'multiple']) {
      const constraint = field.getAttribute(attr)
      if (constraint !== null) probe.setAttribute(attr, constraint)
    }
    probe.value = value
    return probe.value === value && probe.validity.valid
  }
  function plainSelect(el: HTMLElement): el is HTMLSelectElement {
    if (!el.matches('select') || el.closest(privateArea) || el.closest(sensitive)
      || el.matches(':disabled,[multiple],[aria-readonly="true"],[aria-labelledby],[autocomplete]')) return false
    const select = el as HTMLSelectElement
    if (select.form?.querySelector(sensitive)) return false
    const labels = Array.from(select.labels ?? [])
    if (labels.some(l => l.querySelector(sensitive) || l.closest(privateArea))) return false
    const identity = [select.id, select.name, select.title, select.getAttribute('aria-label'),
      ...labels.map(l => l.innerText)].join(' ').normalize('NFKC').replace(/[\p{C}]/gu, '')
    return !!identity.trim() && !restricted.test(identity)
  }
  // Pin the effective link, including changes to the document base and target.
  // Keep this snapshot in the isolated world. Never export link destinations.
  const linkState = (el: HTMLElement) => {
    const link = el.closest<HTMLAnchorElement>('a[href]')
    if (!link) return null
    return JSON.stringify([link.href, link.target, link.rel, link.getAttribute('download'),
      document.querySelector('base[target]')?.getAttribute('target')])
  }
  const describe = (el: HTMLElement) => {
    if (!el.isConnected || el.ownerDocument !== document || el.closest(sensitive) || el.querySelector(sensitive)
      || el.matches(':disabled,[aria-disabled="true"],[hidden]') || el.closest(privateArea)) return
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return
    const style = getComputedStyle(el)
    const bounds = el.getBoundingClientRect()
    if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0
      || !(bounds.width > 0 && bounds.height > 0)) return
    if (el.matches(editing) && !plainField(el) && !plainSelect(el)
      && !(toggleField(el) && radioGroup(el).every(toggleField))) return
    if (el.querySelector(editing)) return
    const raw = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder')
      || (el.matches('input,select,textarea') ? (el as HTMLInputElement).labels?.[0]?.innerText : el.innerText) || ''
    const name = raw.replace(/[\p{C}\s]+/gu, ' ').trim()
    return name.length > 240 ? name.slice(0, 239) + '\u2026' : name
  }
  if (action) {
    const { nonce, request, paired, finalCheck } = action
    const ref = 'ref_id' in request ? request.ref_id : ''
    const entries = world.interpreterElements
    const stored = entries?.get(ref)
    const element = stored?.node.deref()
    const cancelled = { outcome: 'cancelled' as const }
    if (!chrome.runtime.id) return cancelled
    const root = document.scrollingElement
    const start = root?.scrollTop
    const option = () => {
      if (!element || request.kind !== 'select' || !plainSelect(element)) return
      const matches = Array.from(element.options).filter(o => o.label.trim() === request.option)
      const item = matches[0]
      if (matches.length !== 1 || item.selected || item.closest('optgroup[disabled],[disabled],[hidden]')) return
      return item
    }
    const choice = option()
    const toggle = request.kind === 'click' && element && toggleField(element) ? element : undefined
    const group = toggle ? radioGroup(toggle) : []
    const checked = group.map(peer => peer.checked)
    const toggleBefore = toggle?.checked
    const toggleAfter = toggle?.type === 'radio' || !toggleBefore
    const sameGroup = () => {
      if (!toggle) return false
      const now = radioGroup(toggle)
      return now.length === group.length && now.every((peer, i) => peer === group[i] && toggleField(peer))
    }
    // Values stay inside this short-lived isolated operation. Never send, persist
    // or log the input, and never inspect its value before the field guard.
    const field = element && stored?.editable && plainField(element) && ('text' in request || request.kind === 'key')
      ? element : undefined
    const before = field?.value
    const expected = 'text' in request && before !== undefined
      ? (request.kind === 'append' ? before : '') + request.text : undefined
    // Synthetic keys are confined to an inspected control. Plan a specific
    // observable transition before arming. Neither an event nor its return
    // value is an acknowledgement of that transition.
    function planKey(el: HTMLElement, key: string) {
      const focus = document.activeElement
      const safe = (node: HTMLElement) => describe(node) !== undefined
        && !node.closest('[role="combobox"],[role="listbox"],[role="textbox"],[contenteditable]')
        && !node.closest('form')?.querySelector(sensitive)
      if (!safe(el) || (focus && focus !== document.body && focus !== el
        && (!(focus instanceof window.HTMLElement) || !safe(focus)))) return
      if (key === 'Tab' || key === 'Shift+Tab') {
        const neighbor = () => {
          if (document.activeElement !== el && document.activeElement !== document.body) return
          const candidates = Array.from(document.querySelectorAll<HTMLElement>(
            'button,input,select,textarea,summary,a[href],[tabindex],[contenteditable],iframe,object,embed,audio[controls],video[controls]',
          ))
          // Refuse ambiguous custom tab order and protected neighbors. Never
          // skip over an unsafe element to find a more convenient one.
          if (el.tabIndex !== 0 || candidates.some(n => n.tabIndex > 0)) return
          const index = candidates.indexOf(el)
          if (index < 0) return
          const dest = candidates[index + (key === 'Tab' ? 1 : -1)]
          if (!dest || dest.tabIndex !== 0 || dest.closest('dialog') !== el.closest('dialog')
            || !dest.matches('button,input,select,summary,a[href]') || !safe(dest)) return
          return dest
        }
        const dest = neighbor()
        if (!dest) return
        const label = describe(dest)
        return {
          valid: () => neighbor() === dest && describe(dest) === label,
          apply: () => dest.focus({ preventScroll: true }),
          changed: () => document.activeElement === dest && safe(dest),
        }
      }
      if (key === 'Escape') {
        const dialog = el.closest('dialog[open]') as HTMLDialogElement | null
        if (!dialog || typeof dialog.close !== 'function') return
        const valid = () => dialog.open && el.closest('dialog') === dialog
          && !dialog.querySelector(sensitive) && !dialog.querySelector('form')
          && dialog.getAttribute('closedby') !== 'none'
        if (!valid()) return
        return { valid, apply: () => dialog.close(), changed: () => !dialog.open }
      }
      if (key === 'Enter') {
        const details = el.matches('summary') && el.parentElement instanceof window.HTMLDetailsElement
          ? el.parentElement : null
        if (details) {
          const open = details.open
          return {
            valid: () => el.parentElement === details && details.open === open && !details.querySelector(sensitive),
            apply: () => el.click(), changed: () => details.isConnected && details.open !== open,
          }
        }
        if (!el.matches('button') || (el as HTMLButtonElement).form) return
        const attr = el.hasAttribute('aria-expanded') ? 'aria-expanded' : 'aria-pressed'
        const old = el.getAttribute(attr)
        if (old !== 'true' && old !== 'false') return
        return {
          valid: () => !(el as HTMLButtonElement).form && el.getAttribute(attr) === old,
          apply: () => el.click(),
          changed: () => el.isConnected && el.getAttribute(attr) === (old === 'true' ? 'false' : 'true'),
        }
      }
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        if (!stored?.selectable || !plainSelect(el)) return
        const old = el.selectedIndex
        if (old < 0) return
        const index = old + (key === 'ArrowDown' ? 1 : -1)
        const dest = el.options[index]
        if (!dest) return
        const label = dest.label
        const valid = () => plainSelect(el) && el.selectedIndex === old && el.options[index] === dest
          && dest.label === label && !dest.closest('optgroup[disabled],[disabled],[hidden]')
        if (!valid()) return
        return {
          valid,
          apply: () => {
            el.selectedIndex = index
            el.dispatchEvent(new window.Event('change', { bubbles: true }))
          },
          changed: () => el.isConnected && plainSelect(el) && el.selectedIndex === index
            && el.options[index] === dest && dest.label === label,
        }
      }
      if (!field || el !== field || before === undefined
        || (field instanceof window.HTMLInputElement && !['text', 'search', 'tel'].includes(field.type))) return
      const a = field.selectionStart, b = field.selectionEnd
      if (a === null || b === null) return
      const valid = () => plainField(el) && el.value === before && el.selectionStart === a && el.selectionEnd === b
      const left = a === b && a > 0 ? a - (/[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(before.slice(a - 2, a)) ? 2 : 1) : a
      const right = a === b && b < before.length ? b + (before.codePointAt(b)! > 0xffff ? 2 : 1) : b
      if (key === 'Backspace' || key === 'Delete') {
        const from = key === 'Backspace' ? left : a
        const to = key === 'Delete' ? right : b
        if (from === to) return
        const after = before.slice(0, from) + before.slice(to)
        return {
          valid,
          apply: () => {
            field.setRangeText('', from, to, 'end')
            field.dispatchEvent(new window.Event('input', { bubbles: true, composed: true }))
          },
          changed: () => el.isConnected && plainField(el) && el.value === after,
        }
      }
      const next = key === 'Home' ? 0 : key === 'End' ? before.length : key === 'ArrowLeft' ? left : right
      if (a === next && b === next) return
      return {
        valid, apply: () => field.setSelectionRange(next, next),
        changed: () => el.isConnected && plainField(el) && el.value === before
          && el.selectionStart === next && el.selectionEnd === next,
      }
    }
    // History belongs to the exact document. Injecting a script that can
    // traverse by itself leaves executable work queued after worker withdrawal.
    function planBack() {
      type Entry = { index: number; key: string; url: string | null }
      const nav = (window as unknown as { navigation?: {
        currentEntry: Entry | null
        entries(): Entry[]
        traverseTo(key: string): { committed: Promise<unknown>; finished: Promise<unknown> }
      } }).navigation
      if (window.top !== window || !nav?.currentEntry || typeof nav.traverseTo !== 'function') return
      const current = nav.currentEntry
      const previous = nav.entries()[current.index - 1]
      if (!previous?.url || !previous.key || previous.index !== current.index - 1 || previous.key === current.key) return
      const href = previous.url
      const url = new URL(href)
      if (url.origin !== location.origin || url.username || url.password || url.href.length > 2048
        || /%(?:00|0a|0d)/i.test(url.href)
        || /(^|\.)(chrome\.google\.com|chromewebstore\.google\.com|microsoftedge\.microsoft\.com)$/.test(url.hostname.replace(/\.+$/, ''))
        || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) return
      const key = previous.key
      const index = current.index
      const currentKey = current.key
      return {
        valid: () => {
          const now = nav.currentEntry
          if (!now || now.key !== currentKey || now.index !== index || location.origin !== url.origin) return false
          const history = nav.entries()
          const prior = history[index - 1]
          return history[index]?.key === currentKey && prior?.index === index - 1 && prior.key === key && prior.url === href
        },
        apply: () => {
          const result = nav.traverseTo(key)
          void result.finished.catch(() => {})
          void result.committed.catch(() => {})
        },
      }
    }
    const back = request.kind === 'back' ? planBack() : undefined
    const keyPlan = request.kind === 'key' && element ? planKey(element, request.key) : undefined
    const originalURL = paired ? location.href : undefined
    const originalVisibility = paired ? document.visibilityState : undefined
    const navigation = paired ? (window as unknown as { navigation?: EventTarget & {
      currentEntry?: { id: string } | null
    } }).navigation : undefined
    const entryId = navigation?.currentEntry?.id
    // An unchanged background target is valid. A transition retires this
    // operation even if the same tab or history entry is restored shortly after.
    const sameDocument = () => document.defaultView === window && window.document === document
      && !('prerendering' in document && document.prerendering)
      && (!paired || (window.top === window && location.href === originalURL
        && document.visibilityState === originalVisibility && navigation?.currentEntry?.id === entryId))
    const current = () => {
      if (!sameDocument() || world.interpreterElements !== entries) return false
      if (request.kind === 'back') return !!back && back.valid()
      if (request.kind === 'scroll') return root && root === document.scrollingElement && root.scrollTop === start
        && (request.delta_y < 0 ? root.scrollTop > 0 : root.scrollTop + root.clientHeight < root.scrollHeight)
      if (!stored || !element || !entries || describe(element) !== stored.label || linkState(element) !== stored.href
        || fieldKind(element) !== stored.fieldKind) return false
      if ('text' in request) return field && expected !== undefined && plainField(field) && field.value === before
        && (request.kind !== 'type' || (stored.writable && before === '')) && before !== expected
        && validValue(field, expected)
      if (request.kind === 'select') return stored.selectable && !!choice && option() === choice
      if (request.kind === 'key') return !!keyPlan && keyPlan.valid()
      if (toggle) return toggleBefore !== toggleAfter && !toggle.indeterminate && sameGroup()
        && group.every((peer, index) => peer.checked === checked[index])
      return !element.matches('select') && !stored.selectable
    }
    entries?.delete(ref)
    if (!current()) return cancelled
    const port = chrome.runtime.connect({ name: nonce })
    return new Promise<{ outcome: Outcome }>(resolve => {
      let terminal = false
      let localWithdrawal = false
      const deadline = performance.now() + 8000
      let requestedAt: number | undefined
      let requestedWall = 0
      let awaitingDispatch = false
      let releaseFresh: (() => boolean) | undefined
      let waitingForCommit = false
      let waitingForFinal = false
      let commitTask: MessageChannel | undefined
      const clearCommit = () => {
        const task = commitTask
        commitTask = undefined
        if (!task) return
        task.port1.onmessage = null
        task.port1.close()
        task.port2.close()
      }
      // The original budget includes the desktop round trip. No message renews it.
      const fresh = () => requestedAt !== undefined && performance.now() < deadline
        && performance.now() - requestedAt < 4000 && Date.now() >= requestedWall && Date.now() - requestedWall < 4000
      const finish = (command: unknown) => {
        if (terminal) return
        terminal = true
        clearCommit()
        let outcome: Outcome = 'cancelled'
        try {
          const permit = paired ? command === 'commit' && waitingForCommit
            && (!finalCheck || waitingForFinal) : command === 'dispatch'
          if (permit && !localWithdrawal && awaitingDispatch && chrome.runtime.id && current() && fresh()
            && (!paired || releaseFresh?.())) {
            world.interpreterElements = undefined
            outcome = 'unknown'
            if (request.kind === 'back' && back) {
              back.apply()
              outcome = 'backed' // Accepted by the history API; load still needs a fresh read.
            } else if (request.kind === 'scroll' && root && start !== undefined) {
              root.scrollBy({ top: request.delta_y, behavior: 'instant' })
              if ((root.scrollTop - start) * request.delta_y > 0) outcome = 'scrolled'
            } else if (request.kind === 'click' && element) {
              element.click()
              if (!toggle || (sameDocument() && toggle.isConnected && sameGroup() && fieldKind(toggle) === stored?.fieldKind
                && toggle.checked === toggleAfter && !toggle.indeterminate
                && (toggle.type !== 'radio' || group.every(peer => peer.checked === (peer === toggle))))) outcome = 'clicked'
            } else if ('text' in request && field && expected !== undefined) {
              field.value = expected
              field.dispatchEvent(new window.Event('input', { bubbles: true, composed: true }))
              const verified = () => sameDocument() && field.isConnected && plainField(field)
                && fieldKind(field) === stored?.fieldKind && field.value === expected
              if (verified() && (field.type === 'date' || field.type === 'time')) {
                field.dispatchEvent(new window.Event('change', { bubbles: true }))
              }
              if (verified()) {
                outcome = request.kind === 'append' ? 'appended' : request.kind === 'replace' ? 'replaced' : 'typed'
              }
            } else if (request.kind === 'select' && choice) {
              const select = element as HTMLSelectElement
              select.selectedIndex = choice.index
              select.dispatchEvent(new window.Event('change', { bubbles: true }))
              if (select.isConnected && plainSelect(select) && select.options[select.selectedIndex] === choice
                && choice.label.trim() === request.option) outcome = 'selected'
            } else if (request.kind === 'key' && element && keyPlan) {
              const shiftKey = request.key === 'Shift+Tab'
              const event = new window.KeyboardEvent('keydown', {
                key: shiftKey ? 'Tab' : request.key, shiftKey, bubbles: true, cancelable: true,
              })
              const accepted = element.dispatchEvent(event)
              // Respect an observed handler effect or veto. Revalidate before
              // applying a local default, never attempt a second target.
              if (!localWithdrawal && !keyPlan.changed() && accepted
                && describe(element) === stored?.label && keyPlan.valid()
                && chrome.runtime.id && sameDocument() && fresh() && (!paired || releaseFresh?.())) keyPlan.apply()
              if (keyPlan.changed()) outcome = 'keyed'
            }
          }
        } catch { /* Dispatch exceptions may follow a partial effect. */ }
        clearTimeout(timer)
        window.removeEventListener('pagehide', cancel)
        if (paired) {
          document.removeEventListener('visibilitychange', cancel)
          document.removeEventListener('freeze', cancel)
          navigation?.removeEventListener('currententrychange', cancel)
        }
        chrome.runtime.onMessage.removeListener(withdraw)
        if (paired) {
          // Keep the exact target's result available even if script completion
          // is delayed. The worker closes the port after terminal settlement.
          try { port.postMessage({ outcome }) } catch { /* Return the script result as well. */ }
        }
        resolve({ outcome })
        if (!paired) {
          try { port.disconnect() } catch { /* Context lost. */ }
        }
      }
      const cancel = () => {
        // A local lifecycle event may occur synchronously inside a page's
        // keydown handler. Retire its remaining default even after invocation
        // has begun. Preserve the effect already observed from the handler.
        if (paired) localWithdrawal = true
        finish('cancel')
      }
      const withdraw = (msg: unknown, sender: chrome.runtime.MessageSender) => {
        if (sender.id === chrome.runtime.id && !sender.tab && typeof msg === 'object' && msg
          && 'withdraw' in msg && msg.withdraw === nonce) cancel()
      }
      chrome.runtime.onMessage.addListener(withdraw)
      const timer = setTimeout(cancel, 8000)
      window.addEventListener('pagehide', cancel, { once: true })
      if (paired) {
        document.addEventListener('visibilitychange', cancel, { once: true })
        document.addEventListener('freeze', cancel, { once: true })
        navigation?.addEventListener('currententrychange', cancel, { once: true })
      }
      port.onDisconnect.addListener(cancel)
      // Neither preparation message can mutate the page. A stalled renderer
      // must ask the desktop for the final live decision after it resumes.
      port.onMessage.addListener(command => {
        if (terminal) return
        if (command === 'veto') return cancel()
        try {
          if (awaitingDispatch) {
            // In paired mode the first delivery can only ask the live owner.
            if (!paired) return finish(command)
            if (command === 'apply' && releaseFresh) {
              if (waitingForCommit) return
              if (!chrome.runtime.id || !current() || !fresh() || !releaseFresh()) return cancel()
              // A message delayed on the worker-to-document port has no
              // authority to mutate. Ask the worker again after delivery.
              waitingForCommit = true
              port.postMessage('commit-ready')
              return
            }
            if (finalCheck && command === 'commit') return waitingForFinal ? finish(command) : cancel()
            if ((finalCheck ? command === 'commit-offer' : command === 'commit') && waitingForCommit) {
              if (commitTask || waitingForFinal) return
              if (!chrome.runtime.id || !current() || !fresh() || !releaseFresh?.()) return cancel()
              // Keep this exact commit withdrawable in the document until
              // its one-shot task starts. Neither task ordering nor browser
              // dispatch can be controlled once the final DOM call is issued.
              const task = commitTask = new MessageChannel()
              task.port1.onmessage = () => {
                if (terminal || commitTask !== task) return
                if (!finalCheck) return finish('commit')
                clearCommit()
                if (!chrome.runtime.id || !current() || !fresh() || !releaseFresh?.()) return cancel()
                waitingForFinal = true
                try { port.postMessage('final-ready') } catch { cancel() }
              }
              task.port2.postMessage(null)
              return
            }
            if (command !== 'dispatch' || releaseFresh) return cancel()
            if (!chrome.runtime.id || !current() || !fresh()) return cancel()
            const start = performance.now()
            const wall = Date.now()
            releaseFresh = () => performance.now() - start < 2000 && Date.now() >= wall && Date.now() - wall < 2000
            port.postMessage('take')
            return
          }
          if (!chrome.runtime.id || !current() || performance.now() >= deadline) return cancel()
          if (command === 'probe' && requestedAt === undefined) {
            requestedAt = performance.now()
            requestedWall = Date.now()
            port.postMessage('confirm')
            return
          }
          if (command !== 'check' || !fresh()) return cancel()
          const blank = request.kind === 'click' && element?.closest('a[href]')?.getAttribute('target')?.toLowerCase() === '_blank'
          awaitingDispatch = true
          port.postMessage(blank ? 'ready-blank' : 'ready')
        } catch { cancel() }
      })
    })
  }
  const anchor = page.cursor ? resume?.node.deref() : undefined
  if (page.cursor && (!anchor || page.cursor !== resume?.token || !document.body?.contains(anchor))) return null
  const entries = retain ? new Map<string, Entry>() : undefined
  world.interpreterElements = entries
  const elements = []
  const named = new Map<HTMLElement, string>()
  for (const el of document.querySelectorAll<HTMLElement>(
    'a[href],button,input,textarea,select,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[onclick]',
  )) {
    const name = describe(el)
    if (name === undefined) continue
    // HTTP documents may lack randomUUID in their isolated world.
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 15) | 64
    bytes[8] = (bytes[8] & 63) | 128
    const hex = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
    const ref_id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
    const writable = retain && !!name && plainField(el) && el.value === ''
    const selectable = retain && !!name && plainSelect(el)
    const editable = retain && !!name && plainField(el)
    entries?.set(ref_id, { node: new WeakRef(el), label: name, href: linkState(el), fieldKind: fieldKind(el), writable, selectable, editable })
    elements.push({ ref_id, name, writable, selectable, editable })
    named.set(el, name)
    if (elements.length === 80) break
  }
  // Read the visible text as it is. Never serialize markup, field values or link targets.
  const text: string[] = []
  if (document.body) {
    const walker = document.createTreeWalker(document.body, window.NodeFilter.SHOW_TEXT)
    // Keep no text snapshot between calls. A one-use cursor addresses only
    // the next live text node and position within this isolated document.
    if (anchor) walker.currentNode = anchor
    const pause = (node: Node, line: number, offset: number) => {
      if (page.token) world.interpreterPage = { token: page.token, node: new WeakRef(node), line, offset }
    }
    scan: for (let i = 0; ; i++) {
      const node = i === 0 && anchor ? anchor : walker.nextNode()
      if (!node) break
      if (i === 1500) { pause(node, 0, 0); break }
      const el = node.parentElement
      if (!el || el.closest('script,style,noscript,template,svg,[role="textbox"],'
        + editing + ',' + privateArea + ',' + sensitive)) continue
      if (el !== document.body && (el.querySelector(sensitive)
        || el.parentElement !== document.body && el.parentElement?.querySelector(sensitive))) continue
      if (!node.nodeValue?.trim()) continue
      if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue
      const style = getComputedStyle(el)
      if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      if (!Array.from(range.getClientRects()).some(r => r.width > 0 && r.height > 0)) continue
      const control = el.closest<HTMLElement>('a,button')
      const lines = node.nodeValue.split(/\r?\n/)
      for (let j = node === anchor && resume ? resume.line : 0; j < lines.length; j++) {
        const line = lines[j].normalize('NFKC').replace(/[\p{C}\s]+/gu, ' ').trim()
        // The name of a listed link or button already carries its text.
        if (!line || (control && named.get(control)?.includes(line))) continue
        // Long lines continue in the next entry. Split at a space where there
        // is one, so that a number stays whole, and never inside a surrogate pair.
        let offset = node === anchor && resume && resume.line === j ? resume.offset : 0
        while (offset < line.length) {
          if (text.length === 12) { pause(node, j, offset); break scan }
          let end = Math.min(offset + 96, line.length)
          const space = end < line.length ? line.lastIndexOf(' ', end - 1) : -1
          if (space > offset) end = space + 1
          if (end < line.length && /[\uD800-\uDBFF]/.test(line.charAt(end - 1))) end--
          text.push(line.slice(offset, end))
          offset = end
        }
      }
    }
  }
  return { elements, text, next_cursor: (world.interpreterPage as Position | undefined)?.token ?? null }
}

export function chromeControl(send: (msg: Wire) => void, connected: () => boolean, sensitive: string,
  canClick: boolean, retired: Set<string>) {
  let session: string | undefined
  let serial = 0
  let closed = false
  let pending: Operation | undefined
  let tabs = new Map<string, Target>()
  const visited = new WeakSet<Target>()
  const departing = new Map<number, string>()
  let requireInspection = false
  let targetOffer: string | undefined
  let finalOffer: string | undefined
  let loadOffer: string | undefined
  let paired = false
  let finalCheck = false
  // The desktop already bounds admitted items in a turn. Retain only their
  // request numbers in this guarded connection/session, never proofs or data.
  const admitted = new Set<number>()
  let loadEnabled = false
  const loadRefs = new Map<string, LoadTarget>()
  // Only a newly listed active tab is eligible. A switch away and back
  // retires the witness even if the top document has not changed.
  let visibleOffer: string | undefined
  let visibleSession = false
  const visibleRefs = new Set<string>()
  let activation = 0
  function switched() {
    activation++
    visibleRefs.clear()
    if (pending?.request.kind === 'screenshot') withdraw()
  }
  // Only defer the next explicit list. This is a loading hint, never a
  // creation receipt or a way to choose the next action target.
  let opening: { complete: Promise<void>; clear: () => void } | undefined
  function observeOpening(target: Target) {
    opening?.clear()
    let created: number | undefined
    let release!: () => void
    const complete = new Promise<void>(resolve => { release = resolve })
    const clear = () => {
      if (opening?.complete !== complete) return
      opening = undefined
      clearTimeout(timer)
      chrome.tabs.onCreated.removeListener(onCreated)
      chrome.tabs.onUpdated.removeListener(onUpdated)
      chrome.tabs.onRemoved.removeListener(onRemoved)
      release()
    }
    const onCreated = (tab: chrome.tabs.Tab) => {
      if (tab.windowId !== target.window || tab.incognito !== false || !tab.id
        || (tab.openerTabId !== undefined && tab.openerTabId !== target.tab)) return
      if (created !== undefined || eligible(tab)) return clear()
      created = tab.id
    }
    const onUpdated = (id: number, change: chrome.tabs.TabChangeInfo) => {
      if (id === created && change.status === 'complete') clear()
    }
    const onRemoved = (id: number) => { if (id === created) clear() }
    const timer = setTimeout(clear, 3000)
    opening = { complete, clear }
    chrome.tabs.onCreated.addListener(onCreated)
    chrome.tabs.onUpdated.addListener(onUpdated)
    chrome.tabs.onRemoved.addListener(onRemoved)
  }
  const live = (op: Operation) => !closed && connected() && !op.cancelled
    && op === pending && session === op.session
  // Bound both native transit and the final browser checks. This deadline
  // cannot attest cancellation. It only prevents issuing an expired decision.
  function requestRelease(op: Operation) {
    if (!live(op) || op.phase !== 'staged' || !op.timely?.()) return reject(op)
    op.phase = 'waiting'
    const original = op.timely
    const start = performance.now()
    const wall = Date.now()
    op.timely = () => original() && performance.now() - start < 2000 && Date.now() >= wall && Date.now() - wall < 2000
    send({ session: op.session, id: op.id, method: 'target-ready' })
  }
  function startDispatchWindow(op: Operation) {
    const start = performance.now()
    const wall = Date.now()
    op.timely = () => performance.now() - start < 4000 && Date.now() >= wall && Date.now() - wall < 4000
  }
  function settle(op: Operation, outcome: Outcome) {
    if (op !== pending) return
    if (outcome !== 'clicked' && outcome !== 'opened') opening?.clear()
    if (outcome === 'backed' && op.backFrom && op.session === session) {
      departing.set(op.backFrom.tab, op.backFrom.document)
      requireInspection = true
      tabs.clear()
    }
    pending = undefined
    op.detach?.()
    try { op.port?.disconnect() } catch { /* Already disconnected. */ }
    if (!closed && connected()) send({ session: op.session, id: op.id, method: 'settled', outcome })
  }
  function withdraw() {
    const op = pending
    if (!op || op.cancelled) return
    op.cancelled = true
    opening?.clear()
    if (!effect(op.request)) { pending = undefined; op.detach?.(); return }
    // No execute was issued. Removing the sole listener makes even a late
    // injection inert. After dispatch only the document can attest the outcome.
    if (!op.issued) return settle(op, 'cancelled')
    // An independent document-targeted veto can overtake a queued port
    // delivery. Neither sending it nor closing the port proves cancellation.
    op.veto?.()
    try {
      if (op.paired && op.port) op.port.postMessage('veto')
      else op.port?.disconnect()
    } catch { /* Await the matching script result. */ }
  }
  function reset() {
    if (session) retired.add(session)
    session = undefined
    paired = false
    targetOffer = undefined
    finalOffer = undefined
    loadOffer = undefined
    finalCheck = false
    admitted.clear()
    loadEnabled = false
    loadRefs.clear()
    visibleOffer = undefined
    if (visibleSession) chrome.tabs.onActivated.removeListener(switched)
    visibleSession = false
    visibleRefs.clear()
    tabs.clear()
    departing.clear()
    requireInspection = false
    opening?.clear()
    withdraw()
  }
  function reject(op: Operation) {
    if (op !== pending) return
    if (effect(op.request)) return withdraw()
    pending = undefined
    send({ session: op.session, id: op.id, result: null })
  }
  function invalidate(id: number, loss?: LoadFailure) {
    if (loss) {
      for (const target of loadRefs.values()) if (target.tab === id) target.failure ??= loss
      if (pending?.loadTarget?.tab === id) pending.loadTarget.failure ??= loss
    }
    if (pending?.request.kind === 'list') (pending.changed ??= new Set()).add(id)
    for (const [ref, target] of tabs) {
      if (target.tab !== id) continue
      tabs.delete(ref)
      if (pending && 'tab_ref' in pending.request && pending.request.tab_ref === ref) reject(pending)
    }
  }
  async function documentFor(tab: chrome.tabs.Tab, op: Operation, allowLoading = false) {
    if (!eligible(tab, allowLoading) || !live(op)) return
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: tab.id!, frameIds: [0] }, func: () => null,
      ...(allowLoading ? { injectImmediately: true } : {}),
    })
    if (live(op) && frame?.frameId === 0 && frame.documentId) return frame.documentId
  }
  async function observeLoading(tab: chrome.tabs.Tab, op: Operation): Promise<LoadTarget | undefined> {
    // Bound the metadata probe itself as well as the later explicit wait.
    let timer: ReturnType<typeof setTimeout> | undefined
    const document = await Promise.race([
      documentFor(tab, op, true).catch(() => undefined),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 150) }),
    ]).finally(() => clearTimeout(timer))
    if (!document || !live(op) || op.changed?.has(tab.id!)) return
    const latest = await chrome.tabs.get(tab.id!)
    if (!live(op) || op.changed?.has(tab.id!) || latest.id !== tab.id || latest.windowId !== tab.windowId
      || latest.url !== tab.url || !eligible(latest, true)) return
    return { tab: tab.id!, window: tab.windowId, document }
  }
  async function waitForLoad(op: Operation) {
    const bound = op.loadTarget
    if (!bound || bound.failure || !op.loadClock) return bound?.failure ?? 'not_ready'
    const { mono, wall } = op.loadClock
    const budget = () => Math.min(5000 - (performance.now() - mono), 5000 - (Date.now() - wall))
    const timely = () => budget() > 0 && performance.now() >= mono && Date.now() >= wall
    if (!timely()) return 'timeout'
    return await new Promise<LoadFailure | 'ready' | undefined>(resolve => {
      let terminal = false
      let inProbe = false
      let revision = 0
      const complete = (outcome?: LoadFailure | 'ready') => {
        if (terminal) return
        terminal = true
        clearTimeout(timer)
        chrome.tabs.onUpdated.removeListener(updated)
        chrome.tabs.onRemoved.removeListener(removed)
        chrome.tabs.onReplaced.removeListener(replaced)
        chrome.tabs.onDetached.removeListener(detached)
        if (!outcome || !live(op)) return resolve(undefined)
        resolve(outcome === 'ready' && !timely() ? 'timeout' : outcome)
      }
      const check = async () => {
        if (terminal || inProbe) return
        if (!live(op)) return complete()
        if (!timely()) return complete('timeout')
        const observed = revision
        inProbe = true
        const current = () => !terminal && live(op) && timely() && revision === observed
        try {
          const tab = await chrome.tabs.get(bound.tab)
          if (!current()) return
          if (tab.id !== bound.tab || tab.windowId !== bound.window || !eligible(tab, true)) return complete('not_ready')
          const first = await documentFor(tab, op, true)
          if (!current()) return
          if (first && first !== bound.document) return complete('document_changed')
          if (!first) return complete('not_ready')
          const latest = await chrome.tabs.get(bound.tab)
          if (!current()) return
          if (latest.id !== bound.tab || latest.windowId !== bound.window
            || latest.url !== tab.url || !eligible(latest, true)) return complete('not_ready')
          if (latest.status !== 'complete') return
          const finalDocument = await documentFor(latest, op, true)
          if (!current()) return
          if (finalDocument && finalDocument !== bound.document) return complete('document_changed')
          return complete(finalDocument === bound.document ? 'ready' : 'not_ready')
        } catch {
          if (current()) complete('not_ready')
        } finally {
          inProbe = false
          if (!terminal && !timely()) complete('timeout')
          else if (!terminal && revision !== observed) void check()
        }
      }
      const updated = (id: number, change: chrome.tabs.TabChangeInfo) => {
        if (id === bound.tab && (change.status !== undefined || change.url !== undefined || change.discarded !== undefined)) {
          revision++
          void check()
        }
      }
      const removed = (id: number) => { if (id === bound.tab) complete('disappeared') }
      const replaced = (_next: number, id: number) => { if (id === bound.tab) complete('document_changed') }
      const detached = (id: number) => { if (id === bound.tab) complete('not_ready') }
      const timer = setTimeout(() => complete('timeout'), Math.max(0, budget()))
      op.detach = () => complete()
      chrome.tabs.onUpdated.addListener(updated)
      chrome.tabs.onRemoved.addListener(removed)
      chrome.tabs.onReplaced.addListener(replaced)
      chrome.tabs.onDetached.addListener(detached)
      void check()
    })
  }
  async function recheck(op: Operation, ref: string) {
    const target = tabs.get(ref)
    if (!target || !live(op)) return
    const tab = await chrome.tabs.get(target.tab)
    if (!live(op) || tab.id !== target.tab || tab.windowId !== target.window || !eligible(tab)) return
    const window = await chrome.windows.get(target.window)
    if (!live(op) || window.id !== target.window || window.type !== 'normal' || window.incognito !== false) return
    if (await documentFor(tab, op) !== target.document || !live(op) || tabs.get(ref) !== target) return
    return target
  }
  async function arm(op: Operation, target: Target, request: DocumentEffect) {
    const nonce = crypto.randomUUID()
    if (request.kind === 'back') op.backFrom = target
    const ready = (port: chrome.runtime.Port) => {
      if (port.name !== nonce) return
      const sender = port.sender
      if (!live(op) || op.port || sender?.id !== chrome.runtime.id || sender.frameId !== 0
        || sender.documentId !== target.document || sender.documentLifecycle !== 'active'
        || sender.tab?.id !== target.tab || sender.tab.windowId !== target.window
        || sender.tab.incognito !== false) return port.disconnect()
      op.port = port
      let expect: 'confirm' | 'ready' | undefined
      port.onMessage.addListener(message => {
        if (op !== pending || op.port !== port) return
        // Port admission already checked the live top document and nonce.
        // Terminal receipts remain valid for this operation after withdrawal.
        if (op.paired && exact(message, 'outcome')) {
          const outcome = message.outcome
          if (!op.issued) return
          if (outcome === 'cancelled' || outcome === 'unknown') settle(op, outcome)
          else if (outcome === effects[request.kind]) settle(op, effects[request.kind])
          return
        }
        if (!live(op) || op.issued) return
        if (message === 'take') return requestRelease(op)
        if (message === 'final-ready') {
          if (!op.finalCheck || op.phase !== 'document-queued' || !op.timely?.()) return reject(op)
          op.phase = 'checking'
          void recheck(op, request.tab_ref).then(checked => {
            if (checked !== target || !live(op) || op.port !== port || !op.timely?.()) return reject(op)
            op.finalCommit = async () => {
              if (await recheck(op, request.tab_ref) !== target || !live(op) || op.port !== port
                || !op.timely?.()) return reject(op)
              if (op.blank) observeOpening(target)
              if (!live(op) || !op.timely()) return reject(op)
              op.issued = true
              try { port.postMessage('commit') } catch { settle(op, 'unknown') }
            }
            op.phase = 'awaiting-final'
            send({ session: op.session, id: op.id, method: 'dispatch-ready' })
          }).catch(() => reject(op))
          return
        }
        if (message === 'commit-ready') {
          if (!op.paired || op.phase !== 'offered' || !op.timely?.()) return reject(op)
          op.phase = 'checking'
          void recheck(op, request.tab_ref).then(checked => {
            if (checked !== target || !live(op) || op.port !== port || !op.timely?.()) return reject(op)
            if (op.finalCheck) {
              op.phase = 'document-queued'
              port.postMessage('commit-offer')
              return
            }
            if (op.blank) observeOpening(target)
            if (!live(op) || !op.timely()) return reject(op)
            op.issued = true
            try { port.postMessage('commit') } catch { settle(op, 'unknown') }
          }).catch(() => reject(op))
          return
        }
        const blank = message === 'ready-blank' && request.kind === 'click'
        if (!expect || (message !== expect && !(blank && expect === 'ready'))) return reject(op)
        const confirmed = expect === 'confirm'
        expect = undefined
        if (!confirmed) {
          // Preserve the original id and owner. A late readiness reply
          // cannot authorize itself, including when the caller has disappeared.
          if (!op.timely?.()) return reject(op)
          op.blank = blank
          op.prepared = true
          send({ session: op.session, id: op.id, method: paired ? 'stage-ready' : 'document-ready' })
          return
        }
        void recheck(op, request.tab_ref).then(checked => {
          if (!live(op) || checked !== target || op.port !== port) return reject(op)
          expect = 'ready'
          port.postMessage('check')
        }).catch(() => reject(op))
      })
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError
        if (!op.issued && op === pending) settle(op, 'cancelled')
      })
      void recheck(op, request.tab_ref).then(checked => {
        if (!live(op) || checked !== target) return reject(op)
        startDispatchWindow(op)
        expect = 'confirm'
        port.postMessage('probe')
      }).catch(() => reject(op))
    }
    const activated = ({ windowId }: chrome.tabs.TabActiveInfo) => {
      if (windowId === target.window && live(op)) withdraw()
    }
    const removed = chrome.permissions?.onRemoved
    const permissionRemoved = () => { if (live(op)) withdraw() }
    chrome.runtime.onConnect.addListener(ready)
    if (op.paired) {
      chrome.tabs.onActivated.addListener(activated)
      removed?.addListener(permissionRemoved)
    }
    op.detach = () => {
      chrome.runtime.onConnect.removeListener(ready)
      if (op.paired) {
        chrome.tabs.onActivated.removeListener(activated)
        removed?.removeListener(permissionRemoved)
      }
    }
    op.veto = () => {
      try {
        void chrome.tabs.sendMessage(target.tab, { withdraw: nonce }, { documentId: target.document }).catch(() => {})
      } catch { /* Port cancellation remains active. */ }
    }
    try {
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId: target.tab, documentIds: [target.document] },
        func: pageOperation, args: [sensitive, { request, nonce, paired: op.paired, finalCheck: op.finalCheck }, { retain: false }],
      })
      if (op !== pending) return
      const result = frame?.result
      if (!op.issued) return settle(op, 'cancelled')
      if (frame?.documentId !== target.document || frame.frameId !== 0 || !result
        || !('outcome' in result) || (result.outcome !== effects[request.kind] && result.outcome !== 'cancelled')) {
        return settle(op, 'unknown')
      }
      settle(op, result.outcome)
    } catch { settle(op, op.issued ? 'unknown' : 'cancelled') }
  }
  async function execute(op: Operation) {
    const request = op.request
    if (request.kind === 'wait') {
      const outcome = await waitForLoad(op)
      return outcome === 'ready' && live(op) ? { kind: 'read', load_ref: request.load_ref, ready: true } : null
    }
    if (request.kind === 'list') {
      if (opening && !loadEnabled) {
        await opening.complete
        if (!live(op)) return
        op.changed = undefined // The snapshot starts after the load event.
      }
      const snapshot = activation
      const list = await chrome.tabs.query({ windowType: 'normal' })
      const result = []
      const next = new Map<string, Target>()
      const loading: { load_ref: string; active: boolean }[] = []
      loadRefs.clear()
      let loadProbes = 0
      for (const tab of list) {
        if (!live(op)) return
        if (op.changed?.has(tab.id!)) continue
        if (!eligible(tab)) {
          if (loadEnabled && eligible(tab, true) && loadProbes++ < 16) {
            let target: LoadTarget | undefined
            try { target = await observeLoading(tab, op) } catch { /* No ticket without proof. */ }
            if (target && live(op) && !op.changed?.has(target.tab)) {
              const load_ref = crypto.randomUUID()
              loadRefs.set(load_ref, target)
              loading.push({ load_ref, active: tab.active })
            }
          }
          continue
        }
        let doc
        try { doc = await documentFor(tab, op) } catch { continue }
        if (!doc || !live(op) || op.changed?.has(tab.id!)) continue
        // Retire a departed top document even if Chrome still reports complete
        // for it while accepting a navigation. Never reuse a pre-load reference.
        if (departing.get(tab.id!) === doc) continue
        departing.delete(tab.id!)
        const prior = [...tabs].find(([, t]) => t.tab === tab.id && t.document === doc && t.window === tab.windowId)
        const tab_ref = prior?.[0] ?? crypto.randomUUID()
        next.set(tab_ref, prior?.[1] ?? { tab: tab.id!, window: tab.windowId, document: doc })
        result.push({ tab_ref, active: tab.active })
      }
      if (!live(op)) return
      for (const [ref, target] of next) if (op.changed?.has(target.tab)) next.delete(ref)
      tabs = next
      visibleRefs.clear()
      if (visibleSession && activation === snapshot) {
        for (const entry of result) if (entry.active && next.has(entry.tab_ref)) visibleRefs.add(entry.tab_ref)
      }
      const authorized = result.filter(t => next.has(t.tab_ref))
      const loadingEntries = loading.filter(t => {
        const target = loadRefs.get(t.load_ref)
        if (target && !op.changed?.has(target.tab)) return true
        loadRefs.delete(t.load_ref)
        return false
      })
      return { kind: 'list', can_type: canClick, ops: canClick ? ['open', 'navigate', 'back', 'switch', 'close', 'scroll', 'key', 'select', 'append', 'replace', ...(visibleSession ? ['screenshot'] : [])] : [],
        tabs: [...authorized, ...loadingEntries], ...(op.finalCheck ? { last_dispatch: true } : {}) }
    }
    if (request.kind !== 'read') return
    const target = await recheck(op, request.tab_ref)
    if (!target || !live(op)) return
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: target.tab, documentIds: [target.document] },
      func: pageOperation, args: [sensitive, null, { retain: canClick, token: crypto.randomUUID(), ...(request.cursor ? { cursor: request.cursor } : {}) }],
    })
    if (!live(op) || frame?.documentId !== target.document || frame.frameId !== 0 || !frame.result || !('elements' in frame.result)) return
    if (await recheck(op, request.tab_ref) !== target || !live(op)) return
    target.cursor = frame.result.next_cursor ?? undefined
    visited.add(target)
    return { kind: 'read', tab_ref: request.tab_ref, elements: frame.result.elements, text: frame.result.text, next_cursor: frame.result.next_cursor }
  }
  async function receive(msg: unknown) {
    if (closed || !connected()) return
    if (exact(msg, 'method session') && (msg.method === 'last-dispatch-v1' || msg.method === 'load-check-v1')) {
      if (canClick && !session && !pending && valid(msg.session) && !retired.has(msg.session)) {
        if (msg.method === 'last-dispatch-v1') finalOffer = msg.session
        else loadOffer = msg.session
      }
      return
    }
    if (exact(msg, 'method session') && msg.method === 'target-check-v1') {
      if (canClick && !session && !pending && valid(msg.session) && !retired.has(msg.session)) targetOffer = msg.session
      return
    }
    if (exact(msg, 'method session') && msg.method === 'visible-check-v1') {
      if (canClick && !session && !pending && valid(msg.session) && !retired.has(msg.session)) visibleOffer = msg.session
      return
    }
    if (exact(msg, 'method session') && msg.method === 'end' && valid(msg.session)) {
      retired.add(msg.session)
      if (msg.session === session) reset()
      return
    }
    if (!msg || typeof msg !== 'object') return
    const { method, session: key, id } = msg as Wire
    if (!valid(key) || typeof id !== 'number' || !Number.isSafeInteger(id)) return
    if (method === 'prepare' && exact(msg, 'method session id request')) {
      if (retired.has(key) || id <= serial || pending || (session && session !== key)) return
      const request = decode(msg.request)
      if (!request || (!session && request.kind !== 'list') || (request.kind === 'wait' && !loadEnabled)) {
        send({ session: key, id, result: null })
        return
      }
      if (!session) {
        if ((finalOffer === key || loadOffer === key) && targetOffer !== key) {
          send({ session: key, id, result: null })
          return
        }
        paired = targetOffer === key && canClick
        finalCheck = paired && finalOffer === key
        loadEnabled = paired && loadOffer === key
        targetOffer = undefined
        finalOffer = undefined
        loadOffer = undefined
        if (visibleOffer === key && canClick && visibleSupported()) {
          chrome.tabs.onActivated.addListener(switched)
          visibleSession = true
        }
        visibleOffer = undefined
      }
      serial = id
      session = key
      if (finalCheck) admitted.add(id)
      const op: Operation = { id, session, request, paired, finalCheck, prepared: false, executing: false }
      if (request.kind === 'wait') {
        op.loadTarget = loadRefs.get(request.load_ref)
        op.loadClock = { mono: performance.now(), wall: Date.now() }
        loadRefs.delete(request.load_ref)
      }
      pending = op
      try {
        if (effect(request) && !canClick) return reject(op)
        if ('tab_ref' in request) {
          const bound = tabs.get(request.tab_ref)
          if (request.kind === 'read' && request.cursor && request.cursor !== bound?.cursor) return reject(op)
          if (bound) delete bound.cursor
          const target = await recheck(op, request.tab_ref)
          if (!target || !live(op)) return reject(op)
          if (effect(request) && requireInspection && !visited.has(target)) return reject(op)
          if (request.kind === 'screenshot' && (!visibleSession || !visibleRefs.has(request.tab_ref))) return reject(op)
          if (navigation(request) || request.kind === 'screenshot') {
            startDispatchWindow(op)
            op.prepared = true
            send({ session, id, method: paired ? 'stage-ready' : 'document-ready' })
            return
          }
          if (effect(request)) return await arm(op, target, request)
        }
        if (!live(op)) return
        op.prepared = true
        send({ session, id, method: 'prepared' })
      } catch { reject(op) }
      return
    }
    // Cancel in the guarded mode retires this exact admitted session before
    // accepting more work. A terminal receipt can beat cancellation and a
    // sibling prepare can already be buffered ahead of the ordinary end frame.
    if (method === 'cancel' && finalCheck && session === key && admitted.has(id)
      && exact(msg, 'method session id')) {
      reset()
      return
    }
    const op = pending
    if (!op || op.id !== id || session !== key || !exact(msg, 'method session id')) return
    if (method === 'cancel') { withdraw(); return }
    if (!op.prepared || !live(op) || op.issued) return
    if (method === 'dispatch-commit') {
      if (!op.finalCheck || op.phase !== 'awaiting-final' || !op.timely?.()) return reject(op)
      op.phase = 'final-checking'
      if (navigation(op.request)) await dispatch(op)
      else if (!op.finalCommit) reject(op)
      else try { await op.finalCommit() } catch { reject(op) }
      return
    }
    if (method === 'release') {
      if (!paired || op.phase !== 'waiting') return reject(op)
      op.phase = 'released'
    } else {
      if (method !== 'execute' || op.executing) return reject(op)
      op.executing = true
    }
    if (method === 'release' && navigation(op.request)) {
      // Let cancellation delivered to this worker retire the queued issue.
      // Every target probe follows this queue. None follows the final live check.
      const queued = setTimeout(() => { void dispatch(op) }, 0)
      const detach = op.detach
      op.detach = () => { clearTimeout(queued); detach?.() }
      return
    }
    await dispatch(op)
  }
  async function dispatch(op: Operation) {
    if (!live(op)) return
    if (op.timely && !op.timely()) return reject(op)
    try {
      if (effect(op.request)) {
        // The desktop execute may have waited in the host. Check the bound
        // document again. Withdrawal during this probe must retire the slot.
        const target = tabs.get(op.request.tab_ref)
        if (!target) return reject(op)
        if (op.request.kind === 'close') {
          const siblings = await chrome.tabs.query({ windowId: target.window, windowType: 'normal' })
          if (!live(op) || !siblings.some(t => t.windowId === target.window && t.incognito === false
            && t.id !== undefined && t.id > 0 && t.id !== target.tab)) return reject(op)
        }
        if (op.paired && op.phase === 'released' && !navigation(op.request) && op.request.kind !== 'screenshot') {
          // No executable message is sent on this turn of the worker. The
          // last target probe will run after the document returns commit-ready.
          op.phase = 'offered'
          op.port!.postMessage('apply')
          return
        }
        if (await recheck(op, op.request.tab_ref) !== target || !live(op) || !op.timely?.()) return reject(op)
        if (op.paired && op.phase !== 'released' && op.phase !== 'final-checking') {
          op.phase = 'staged'
          if (navigation(op.request) || op.request.kind === 'screenshot') return requestRelease(op)
          op.port!.postMessage('dispatch')
          return
        }
        if (op.request.kind === 'screenshot') {
          const ref = op.request.tab_ref
          const control = new AbortController()
          op.veto = op.detach = () => control.abort()
          const current = () => live(op) && op.prepared && op.executing && tabs.get(ref) === target
            && visibleRefs.has(ref) && (op.issued === true || op.timely?.() === true)
          let matched = false
          try {
            matched = await checkVisible(target, sensitive, current, async () => await recheck(op, ref) === target,
              control.signal, () => { op.issued = true })
          } catch { /* No retry or image release. */ }
          if (pending !== op) return
          const confirmed = matched && current()
          if (op.issued) { requireInspection = true; tabs.clear(); visibleRefs.clear() }
          settle(op, confirmed ? effects.screenshot : op.issued ? 'unknown' : 'cancelled')
          return
        }
        if (navigation(op.request)) {
          if (op.finalCheck && op.phase !== 'final-checking') {
            op.phase = 'awaiting-final'
            send({ session: op.session, id: op.id, method: 'dispatch-ready' })
            return
          }
          if (op.request.kind === 'open') observeOpening(target)
          if (!live(op) || !op.timely()) return reject(op)
          op.issued = true
          // The host outcome confirms acceptance only. Require a fresh complete
          // list plus a read of the intended current document before acting again.
          const kind = op.request.kind
          try {
            const accepted = await issue(op.request, target)
            if (accepted && op === pending && op.session === session) {
              if (kind === 'navigate') departing.set(target.tab, target.document)
              requireInspection = true
              tabs.clear()
            }
            settle(op, accepted ? effects[kind] : 'cancelled')
          } catch { settle(op, 'unknown') }
          return
        }
        // The desktop has just rechecked the owner. No await from the final
        // tab/document check above to the single browser dispatch below.
        if (op.blank) observeOpening(target)
        op.issued = true
        try { op.port!.postMessage('dispatch') } catch { settle(op, 'unknown') }
        return
      }
      const result = await execute(op)
      if (!live(op)) return
      pending = undefined
      send({ session: op.session, id: op.id, result: result ?? null })
    } catch { reject(op) }
  }
  return { receive, invalidate, hasSession: () => !!session, close() {
    closed = true
    reset()
    if (pending) settle(pending, 'unknown')
  } }
}
