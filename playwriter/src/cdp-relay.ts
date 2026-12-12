import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { serve } from '@hono/node-server'
import { getConnInfo } from '@hono/node-server/conninfo'
import { createNodeWebSocket } from '@hono/node-ws'
import type { WSContext } from 'hono/ws'
import type { Protocol } from './cdp-types.js'
import type { CDPCommand, CDPResponseBase, CDPEventBase, CDPEventFor, RelayServerEvents } from './cdp-types.js'
import type {
  ExtensionMessage,
  ExtensionEventMessage,
} from './protocol.js'
import pc from 'picocolors'
import util from 'node:util'
import crypto from 'node:crypto'

// Prevent Buffers from dumping hex bytes in util.inspect output.
Buffer.prototype[util.inspect.custom] = function () {
  return `<Buffer ${this.length} bytes>`
}

import { EventEmitter } from 'node:events'
import { VERSION, EXTENSION_IDS } from './utils.js'
import { createCdpLogger, type CdpLogEntry, type CdpLogger } from './cdp-log.js'
import { appendSessionToWsUrl } from './chrome-discovery.js'
import * as relayState from './relay-state.js'
import {
  doesBrowserAccessPolicyAllowUrl,
  formatBrowserAccessPolicyErrorMessage,
  type BrowserAccessPermissionKind,
  type BrowserAccessPolicy,
} from './browser-access-policy.js'

/**
 * Checks if a target should be filtered out (not exposed to Playwright).
 * Filters extension pages, service workers, and other restricted targets,
 * but allows our own extension pages for debugging purposes.
 */
function isRestrictedTarget(targetInfo: Protocol.Target.TargetInfo): boolean {
  const { url, type } = targetInfo

  // Filter by type - allow pages and iframe targets (OOPIFs)
  if (type !== 'page' && type !== 'iframe') {
    return true
  }

  // Filter by URL - block extension and chrome internal pages
  if (!url) {
    return false
  }

  // Allow our own extension pages
  if (url.startsWith('chrome-extension://')) {
    const extensionId = url.replace('chrome-extension://', '').split('/')[0]
    if (EXTENSION_IDS.includes(extensionId)) {
      return false
    }
    return true
  }

  // Block other restricted URLs
  const blockedPrefixes = ['chrome://', 'devtools://', 'edge://']
  return blockedPrefixes.some((prefix) => url.startsWith(prefix))
}

export type WebClipRect = {
  x: number
  y: number
  width: number
  height: number
}

export type WebClipViewport = {
  width: number
  height: number
  scrollX: number
  scrollY: number
  devicePixelRatio: number
}

export type WebClipInfo = {
  clipId: string
  extensionId: string
  chromeTabId: number
  sessionId?: string
  url: string
  title: string
  selector?: string
  rect: WebClipRect | null
  viewport: WebClipViewport
  transport: 'webrtc' | 'screencast'
  captureId?: string
  latestFrame?: {
    dataUrl: string
    timestamp: number
    rect: WebClipRect | null
    viewport: WebClipViewport
  }
}

export type WebClipEvent =
  | {
      type: 'frame'
      dataUrl: string
      timestamp: number
      rect: WebClipRect | null
      viewport: WebClipViewport
    }
  | {
      type: 'rect'
      rect: WebClipRect | null
      viewport: WebClipViewport
    }
  | {
      type: 'stopped'
      reason?: string
    }

export type WebClipInputEvent =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle' }
  | { type: 'move'; x: number; y: number }
  | { type: 'wheel'; x: number; y: number; deltaX?: number; deltaY?: number }

export type RelayServer = {
  close(): void
  on<K extends keyof RelayServerEvents>(event: K, listener: RelayServerEvents[K]): void
  off<K extends keyof RelayServerEvents>(event: K, listener: RelayServerEvents[K]): void
  listTabCaptures(): Array<{
    captureId: string
    tabId: number
    title: string
    offerSdp: string
    createdAt: number
    cropRect?: WebClipRect
  }>
  answerTabCapture(captureId: string, answerSdp: string): boolean
  stopTabCapture(captureId: string): boolean
  startWebClip(options: {
    extensionId?: string
    chromeTabId?: number
    url?: string
    selector?: string
    rect?: WebClipRect
    quality?: number
    maxWidth?: number
    maxHeight?: number
  }): Promise<WebClipInfo>
  getWebClip(clipId: string): WebClipInfo | null
  subscribeWebClip(clipId: string, listener: (event: WebClipEvent) => void): () => void
  dispatchWebClipInput(clipId: string, input: WebClipInputEvent): Promise<void>
  stopWebClip(clipId: string): Promise<boolean>
}

export async function startPlayWriterCDPRelayServer({
  port = 19988,
  host = '127.0.0.1',
  token,
  logger,
  cdpLogger,
  enableCliRoutes = false,
  getAccessPolicy,
}: {
  port?: number
  host?: string
  token?: string
  logger?: { log(...args: any[]): void; error(...args: any[]): void }
  cdpLogger?: CdpLogger
  enableCliRoutes?: boolean
  getAccessPolicy?: () => BrowserAccessPolicy
} = {}): Promise<RelayServer> {
  const emitter = new EventEmitter()
  const store = relayState.createRelayStore()
  const extensionDownloadBehavior = new Map<string, Protocol.Browser.SetDownloadBehaviorRequest>()
  const runtimeEnableWaiters = new Map<string, Set<() => void>>()
  const tabCaptures = new Map<string, {
    extensionId: string
    captureId: string
    tabId: number
    title: string
    offerSdp: string
    createdAt: number
    cropRect?: WebClipRect
  }>()
  type ActiveWebClip = WebClipInfo & {
    listeners: Set<(event: WebClipEvent) => void>
    refreshTimer?: ReturnType<typeof setInterval>
    cdpHandler?: (payload: { event: CDPEventBase; sessionId?: string }) => void
    lastAckSeq?: number
  }
  const webClips = new Map<string, ActiveWebClip>()
  const currentTabCaptures = () => {
    const now = Date.now()
    for (const [id, capture] of tabCaptures) {
      if (now - capture.createdAt > 10 * 60_000) tabCaptures.delete(id)
    }
    return Array.from(tabCaptures.values())
  }

  const resolvedCdpLogger = cdpLogger || createCdpLogger()
  const logCdpJson = (entry: CdpLogEntry) => {
    resolvedCdpLogger.log(entry)
  }

  const getDefaultExtensionId = (): string | null => {
    return store.getState().extensions.keys().next().value || null
  }

  const getCurrentAccessPolicy = (): BrowserAccessPolicy | null => {
    return getAccessPolicy?.() ?? null
  }

  const isTargetAllowedByPolicy = (
    targetInfo: Protocol.Target.TargetInfo,
    policyProfileId?: string | null,
    permissionKind: BrowserAccessPermissionKind = 'read',
  ): boolean => {
    const currentPolicy = getCurrentAccessPolicy()
    if (!targetInfo.url) {
      return false
    }
    return doesBrowserAccessPolicyAllowUrl(currentPolicy, targetInfo.url, policyProfileId, permissionKind)
  }

  const isTargetVisibleToPlaywright = (
    targetInfo: Protocol.Target.TargetInfo,
    policyProfileId?: string | null,
  ): boolean => {
    return !isRestrictedTarget(targetInfo) && isTargetAllowedByPolicy(targetInfo, policyProfileId, 'read')
  }

  const getBlockedSessionTarget = (
    connectedTargets: Map<string, relayState.ConnectedTarget>,
    currentSessionId: string | undefined,
    policyProfileId?: string | null,
    permissionKind: BrowserAccessPermissionKind = 'read',
  ): relayState.ConnectedTarget | null => {
    if (!currentSessionId) {
      return null
    }
    const target = connectedTargets.get(currentSessionId)
    if (!target) {
      return null
    }
    return isTargetAllowedByPolicy(target.targetInfo, policyProfileId, permissionKind) ? null : target
  }

  const assertAllowedUrlForPolicy = ({
    attemptedUrl,
    action,
    currentUrl,
    policyProfileId,
    permissionKind = 'read',
  }: {
    attemptedUrl: string
    action: 'open' | 'navigate' | 'use'
    currentUrl?: string | null
    policyProfileId?: string | null
    permissionKind?: BrowserAccessPermissionKind
  }): void => {
    const currentPolicy = getCurrentAccessPolicy()
    if (doesBrowserAccessPolicyAllowUrl(currentPolicy, attemptedUrl, policyProfileId, permissionKind)) {
      return
    }
    throw new Error(
      formatBrowserAccessPolicyErrorMessage({
        policy: currentPolicy,
        attemptedUrl,
        action,
        currentUrl,
        permissionKind,
      }),
    )
  }

  /**
   * Resolve an extension by ID, stableKey, or fallback.
   * Returns the unified ExtensionEntry which includes both state and I/O.
   */
  const getExtensionConnection = (
    extensionId?: string | null,
    options: { allowFallback?: boolean } = {},
  ): relayState.ExtensionEntry | null => {
    const currentRelayState = store.getState()
    const { extensions } = currentRelayState

    if (extensionId) {
      const direct = extensions.get(extensionId)
      if (direct?.ws) {
        return direct
      }
      // Try stableKey lookup.
      const byKey = relayState.findExtensionByStableKey(currentRelayState, extensionId)
      if (byKey) {
        const candidates = Array.from(extensions.values())
          .filter((ext) => ext.stableKey === byKey.stableKey)
          .reverse()
        for (const candidate of candidates) {
          if (candidate.ws) {
            return candidate
          }
        }
      }
      return null
    }

    if (!options.allowFallback) {
      return null
    }

    // Single extension — use it directly
    if (extensions.size === 1) {
      const fallbackId = getDefaultExtensionId()
      if (fallbackId) {
        const ext = extensions.get(fallbackId)
        if (ext?.ws) {
          return ext
        }
      }
    }

    // Multiple extensions — auto-select if exactly one has active targets.
    // This handles the common case of multiple Chrome profiles with the extension
    // installed, where only one profile has playwriter-enabled tabs. (#52)
    if (extensions.size > 1) {
      const activeExtensions = Array.from(extensions.values()).filter((ext) => {
        return ext.connectedTargets.size > 0
      })
      if (activeExtensions.length === 1 && activeExtensions[0].ws) {
        return activeExtensions[0]
      }
    }

    return null
  }

  const buildStableExtensionKey = (info: relayState.ExtensionInfo, connectionId: string): string => {
    if (info.installId) {
      return `install:${info.installId}`
    }
    if (info.browser) {
      return `browser:${info.browser}`
    }
    return `connection:${connectionId}`
  }

  const normalizeSessionId = (value: string | number | null | undefined): string | null => {
    if (value === undefined || value === null) {
      return null
    }
    const normalized = String(value)
    return normalized ? normalized : null
  }

  const addRuntimeEnableWaiter = (sessionId: string, onReady: () => void): (() => void) => {
    const waiters = runtimeEnableWaiters.get(sessionId) ?? new Set<() => void>()
    waiters.add(onReady)
    runtimeEnableWaiters.set(sessionId, waiters)

    return () => {
      const current = runtimeEnableWaiters.get(sessionId)
      if (!current) {
        return
      }
      current.delete(onReady)
      if (current.size === 0) {
        runtimeEnableWaiters.delete(sessionId)
      }
    }
  }

  const maybeResolveRuntimeEnableWaiters = (event: CDPEventBase): void => {
    if (event.method !== 'Runtime.executionContextCreated' || !event.sessionId) {
      return
    }
    const params = event.params as Protocol.Runtime.ExecutionContextCreatedEvent | undefined
    if (params?.context?.auxData?.isDefault !== true) {
      return
    }

    const waiters = runtimeEnableWaiters.get(event.sessionId)
    if (!waiters || waiters.size === 0) {
      return
    }

    for (const resolve of Array.from(waiters)) {
      resolve()
    }
    runtimeEnableWaiters.delete(event.sessionId)
  }

  type BrowserTabInventory = {
    windows: Array<{
      windowId: number
      focused: boolean
      type: string
      state: string
      bounds?: {
        left: number
        top: number
        width: number
        height: number
      }
      tabs: Array<{
        chromeTabId: number
        windowId: number
        index: number
        active: boolean
        highlighted: boolean
        pinned: boolean
        title: string
        url: string
        status: string
        controlState?: 'observable' | 'controllable'
        controlStateDetail?: string
        shared: boolean
        shareState?: string
        targetId?: string
        sessionId?: string
      }>
    }>
  }

  type PageElementInventory = {
    success: boolean
    error?: string
    chromeTabId?: number
    frames?: Array<{
      frameId: number
      url: string
      documentRevision: string
      viewport: {
        width: number
        height: number
        scrollX: number
        scrollY: number
        devicePixelRatio: number
        screenBounds?: {
          x: number
          y: number
          width: number
          height: number
        } | null
      }
      selectionText?: string
      elements: Array<{
        refId: string
        index: number
        tagName: string
        role: string
        name: string
        text: string
        value: string | null
        inputType: string | null
        checked: boolean | null
        disabled: boolean
        editable: boolean
        clickable: boolean
        bounds: {
          x: number
          y: number
          width: number
          height: number
        }
      }>
    }>
  }

  type PageTraceResult = {
    success: boolean
    error?: string
    chromeTabId?: number
    frameId?: number
    refId?: string | null
    bounds?: {
      x: number
      y: number
      width: number
      height: number
    }
  }

  type PageClickResult = {
    success: boolean
    error?: string
    chromeTabId?: number
    frameId?: number
    refId?: string
    bounds?: {
      x: number
      y: number
      width: number
      height: number
    }
  }

  type PageTypeResult = {
    success: boolean
    error?: string
    chromeTabId?: number
    frameId?: number
    refId?: string
    value?: string
    bounds?: {
      x: number
      y: number
      width: number
      height: number
    }
  }

  type PageSelectResult = {
    success: boolean
    error?: string
    chromeTabId?: number
    frameId?: number
    refId?: string
    value?: string
    bounds?: {
      x: number
      y: number
      width: number
      height: number
    }
  }

  type PageScrollResult = {
    success: boolean
    error?: string
    chromeTabId?: number
    frameId?: number
    refId?: string
    scrollX?: number
    scrollY?: number
    viewport?: {
      width: number
      height: number
    }
  }

  async function getBrowserTabInventory(extensionId: string): Promise<BrowserTabInventory> {
    try {
      const result = await sendToExtension({
        extensionId,
        method: 'listBrowserTabs',
        timeout: 5_000,
      })
      if (!result || typeof result !== 'object' || !Array.isArray((result as { windows?: unknown }).windows)) {
        return { windows: [] }
      }
      return result as BrowserTabInventory
    } catch (error) {
      logger?.error('Failed to list browser tabs:', error)
      return { windows: [] }
    }
  }

  function filterBrowserTabInventoryByPolicy(
    inventory: BrowserTabInventory,
    policyProfileId: string | null | undefined,
    permissionKind: BrowserAccessPermissionKind,
  ): BrowserTabInventory {
    return {
      windows: inventory.windows
        .map((window) => ({
          ...window,
          tabs: window.tabs.filter((tab) => (
            doesBrowserAccessPolicyAllowUrl(getCurrentAccessPolicy(), tab.url, policyProfileId, permissionKind)
          )),
        }))
        .filter((window) => window.tabs.length > 0),
    }
  }

  const getPageTargetForFrameId = ({
    extensionState,
    frameId,
  }: {
    extensionState: relayState.ExtensionEntry
    frameId: string
  }): relayState.ConnectedTarget | undefined => {
    return Array.from(extensionState.connectedTargets.values()).find((target) => {
      return target.targetInfo.type === 'page' && target.frameIds.has(frameId)
    })
  }

  store.subscribe(() => {
    emitter.emit('state:changed')
  })

  const startExtensionPing = (extensionId: string): void => {
    const ext = store.getState().extensions.get(extensionId)
    if (!ext) {
      return
    }
    if (ext.pingInterval) {
      clearInterval(ext.pingInterval)
    }

    const pingInterval = setInterval(() => {
      const latestExt = store.getState().extensions.get(extensionId)
      latestExt?.ws?.send(JSON.stringify({ method: 'ping' }))
    }, 5000)

    store.setState((s) => relayState.updateExtensionIO(s, { extensionId, pingInterval }))
  }

  const stopExtensionPing = (extensionId: string): void => {
    const ext = store.getState().extensions.get(extensionId)
    if (!ext || !ext.pingInterval) {
      return
    }
    clearInterval(ext.pingInterval)
    store.setState((s) => relayState.updateExtensionIO(s, { extensionId, pingInterval: null }))
  }

  function logCdpMessage({
    direction,
    clientId,
    method,
    sessionId,
    params,
    id,
    source,
  }: {
    direction: 'to-playwright' | 'from-playwright' | 'from-extension'
    clientId?: string
    method: string
    sessionId?: string
    params?: any
    id?: number
    source?: 'extension' | 'server'
  }) {
    const noisyEvents = [
      'Network.requestWillBeSentExtraInfo',
      'Network.responseReceived',
      'Network.responseReceivedExtraInfo',
      'Network.dataReceived',
      'Network.requestWillBeSent',
      'Network.loadingFinished',
    ]

    if (noisyEvents.includes(method)) {
      return
    }

    const details: string[] = []

    if (id !== undefined) {
      details.push(`id=${id}`)
    }

    if (sessionId) {
      details.push(`sessionId=${sessionId}`)
    }

    if (params) {
      if (params.targetId) {
        details.push(`targetId=${params.targetId}`)
      }
      if (params.targetInfo?.targetId) {
        details.push(`targetId=${params.targetInfo.targetId}`)
      }
      if (params.sessionId && params.sessionId !== sessionId) {
        details.push(`sessionId=${params.sessionId}`)
      }
    }

    const detailsStr = details.length > 0 ? ` ${pc.gray(details.join(', '))}` : ''

    if (direction === 'from-playwright') {
      const clientLabel = clientId ? pc.blue(`[${clientId}]`) : ''
      logger?.log(pc.cyan('← Playwright'), clientLabel + ':', method + detailsStr)
    } else if (direction === 'from-extension') {
      logger?.log(pc.yellow('← Extension:'), method + detailsStr)
    } else if (direction === 'to-playwright') {
      const color = source === 'server' ? pc.magenta : pc.green
      const sourceLabel = source === 'server' ? pc.gray(' (server-generated)') : ''
      const clientLabel = clientId ? pc.blue(`[${clientId}]`) : pc.blue('[ALL]')
      logger?.log(color('→ Playwright'), clientLabel + ':', method + detailsStr + sourceLabel)
    }
  }

  function sendToPlaywright({
    message,
    clientId,
    source = 'extension',
    extensionId,
  }: {
    message: CDPResponseBase | CDPEventBase
    clientId?: string
    source?: 'extension' | 'server'
    extensionId?: string | null
  }) {
    const messageToSend = source === 'server' && 'method' in message ? { ...message, __serverGenerated: true } : message

    logCdpJson({
      timestamp: new Date().toISOString(),
      direction: 'to-playwright',
      clientId,
      source,
      message: messageToSend,
    })

    if ('method' in message) {
      logCdpMessage({
        direction: 'to-playwright',
        clientId,
        method: message.method,
        sessionId: 'sessionId' in message ? message.sessionId : undefined,
        params: 'params' in message ? message.params : undefined,
        source,
      })
    }

    const messageStr = JSON.stringify(messageToSend)

    // Helper to safely send to a WebSocket, catching errors from closing connections.
    // When a Playwright client closes its WebSocket, there's a race window where:
    // 1. Playwright's _onClose runs (clears callbacks map)
    // 2. We might still have messages in flight or try to send
    // This can cause "Assertion error" in Playwright's crConnection.js if a response
    // arrives after callbacks were cleared. We wrap in try-catch to handle this gracefully.
    const safeSend = (client: relayState.PlaywrightClient) => {
      try {
        client.ws.send(messageStr)
      } catch (e) {
        // WebSocket might be closing/closed - this is expected during disconnect
        logger?.log(pc.gray(`[Relay] Skipped sending to closing client ${client.id}: ${(e as Error).message}`))
      }
    }

    if (clientId) {
      const client = store.getState().playwrightClients.get(clientId)
      if (client) {
        safeSend(client)
      }
    } else {
      const { playwrightClients } = store.getState()
      for (const client of playwrightClients.values()) {
        if (extensionId && client.extensionId !== extensionId) {
          continue
        }
        safeSend(client)
      }
    }
  }

  type ForwardCdpParams = {
    method: string
    sessionId?: string
    params?: unknown
  }

  function getForwardCdpParams(value: unknown): ForwardCdpParams | undefined {
    if (!value || typeof value !== 'object') {
      return undefined
    }
    const record = value as { method?: unknown; sessionId?: unknown; params?: unknown }
    if (typeof record.method !== 'string') {
      return undefined
    }
    const sessionId = typeof record.sessionId === 'string' ? record.sessionId : undefined
    return { method: record.method, sessionId, params: record.params }
  }

  async function sendToExtension({
    extensionId,
    method,
    params,
    timeout = 30000,
  }: {
    extensionId?: string | null
    method: string
    params?: unknown
    timeout?: number
  }): Promise<unknown> {
    const conn = getExtensionConnection(extensionId)
    if (!conn) {
      throw new Error('Extension not connected')
    }
    const resolvedExtensionId = conn.id

    let id = 0
    store.setState((s) => {
      const ext = s.extensions.get(resolvedExtensionId)
      if (!ext) {
        return s
      }
      id = ext.messageId + 1
      const newExtensions = new Map(s.extensions)
      newExtensions.set(resolvedExtensionId, { ...ext, messageId: id })
      return { ...s, extensions: newExtensions }
    })

    if (!id) {
      throw new Error('Extension not connected')
    }

    const message = { id, method, params }

    const forwardCdpParams = method === 'forwardCDPCommand' ? getForwardCdpParams(params) : undefined
    if (forwardCdpParams) {
      logCdpJson({
        timestamp: new Date().toISOString(),
        direction: 'to-extension',
        message: {
          method: forwardCdpParams.method,
          sessionId: forwardCdpParams.sessionId,
          params: forwardCdpParams.params,
        },
      })
    }

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        store.setState((s) =>
          relayState.removeExtensionPendingRequest(s, {
            extensionId: resolvedExtensionId,
            requestId: id,
          }),
        )
        reject(new Error(`Extension request timeout after ${timeout}ms: ${method}`))
      }, timeout)

      const pendingRequest = {
        resolve: (result) => {
          clearTimeout(timeoutId)
          resolve(result)
        },
        reject: (error) => {
          clearTimeout(timeoutId)
          reject(error)
        },
      }

      store.setState((s) =>
        relayState.addExtensionPendingRequest(s, {
          extensionId: resolvedExtensionId,
          requestId: id,
          pendingRequest,
        }),
      )

      const latestExt = store.getState().extensions.get(resolvedExtensionId)
      if (!latestExt?.ws) {
        clearTimeout(timeoutId)
        store.setState((s) =>
          relayState.removeExtensionPendingRequest(s, {
            extensionId: resolvedExtensionId,
            requestId: id,
          }),
        )
        reject(new Error('Extension not connected'))
        return
      }

      try {
        latestExt.ws.send(JSON.stringify(message))
      } catch (error) {
        clearTimeout(timeoutId)
        store.setState((s) =>
          relayState.removeExtensionPendingRequest(s, {
            extensionId: resolvedExtensionId,
            requestId: id,
          }),
        )
        const sendError = error instanceof Error ? error : new Error(String(error))
        reject(new Error(`Extension send failed: ${method}`, { cause: sendError }))
      }
    })
  }

  // Auto-create initial tab when PLAYWRITER_AUTO_ENABLE is set and no targets exist.
  // This allows Playwright to connect and immediately have a page to work with.
  async function maybeAutoCreateInitialTab(extensionId: string): Promise<void> {
    if (!process.env.PLAYWRITER_AUTO_ENABLE) {
      return
    }
    const conn = getExtensionConnection(extensionId)
    if (!conn) {
      return
    }
    if (conn.connectedTargets.size > 0) {
      return
    }

    try {
      logger?.log(pc.blue('Auto-creating initial tab for Playwright client'))
      const result = (await sendToExtension({ extensionId, method: 'createInitialTab', timeout: 10000 })) as {
        success: boolean
        tabId: number
        sessionId: string
        targetInfo: Protocol.Target.TargetInfo
      }
      if (result.success && result.sessionId && result.targetInfo) {
        store.setState((s) =>
          relayState.addTarget(s, {
            extensionId,
            sessionId: result.sessionId,
            targetId: result.targetInfo.targetId,
            targetInfo: result.targetInfo,
            shareSource: 'auto-created',
          }),
        )
        const updatedTargets = store.getState().extensions.get(extensionId)?.connectedTargets.size || 0
        logger?.log(
          pc.blue(`Auto-created tab, now have ${updatedTargets} targets, url: ${result.targetInfo.url}`),
        )
      }
    } catch (e) {
      logger?.error('Failed to auto-create initial tab:', e)
    }
  }

  function getPageTargetSessionIds({ extensionId }: { extensionId: string }): string[] {
    const extensionState = store.getState().extensions.get(extensionId)
    if (!extensionState) {
      return []
    }
    return Array.from(extensionState.connectedTargets.values())
      .filter((target) => {
        return target.targetInfo.type === 'page'
      })
      .map((target) => {
        return target.sessionId
      })
  }

  function maybeEmitBrowserDownloadCompatEvent({
    method,
    params,
    extensionId,
  }: {
    method: string
    params: unknown
    extensionId: string
  }): void {
    const browserEventMethod =
      method === 'Page.downloadWillBegin'
        ? 'Browser.downloadWillBegin'
        : method === 'Page.downloadProgress'
          ? 'Browser.downloadProgress'
          : null
    if (!browserEventMethod) {
      return
    }
    sendToPlaywright({
      message: {
        method: browserEventMethod,
        params,
      } as CDPEventBase,
      source: 'server',
      extensionId,
    })
  }

  async function applyDownloadBehaviorToTargets({
    extensionId,
    behavior,
    source,
    targetSessionIds,
  }: {
    extensionId: string
    behavior: Protocol.Browser.SetDownloadBehaviorRequest
    source?: CDPCommand['source']
    targetSessionIds?: string[]
  }): Promise<void> {
    const pageBehavior: Protocol.Page.SetDownloadBehaviorRequest['behavior'] =
      behavior.behavior === 'allowAndName' ? 'allow' : behavior.behavior
    const pageParams: Protocol.Page.SetDownloadBehaviorRequest = (() => {
      if (pageBehavior === 'allow' && behavior.downloadPath) {
        return { behavior: pageBehavior, downloadPath: behavior.downloadPath }
      }
      return { behavior: pageBehavior }
    })()
    const sessions = targetSessionIds || getPageTargetSessionIds({ extensionId })
    if (sessions.length === 0) {
      return
    }
    await Promise.all(
      sessions.map(async (targetSessionId) => {
        try {
          await sendToExtension({
            extensionId,
            method: 'forwardCDPCommand',
            params: {
              sessionId: targetSessionId,
              method: 'Page.setDownloadBehavior',
              params: pageParams,
              source,
            },
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          logger?.log(pc.yellow(`[Server] Failed to apply Page.setDownloadBehavior to ${targetSessionId}: ${message}`))
        }
      }),
    )
  }

  async function routeCdpCommand({
    extensionId,
    method,
    params,
    sessionId,
    source,
  }: {
    extensionId: string | null
    method: CDPCommand['method'] | (string & {})
    params: CDPCommand['params']
    sessionId?: CDPCommand['sessionId']
    source?: CDPCommand['source']
  }) {
    const conn = getExtensionConnection(extensionId)
    const connectedTargets = conn?.connectedTargets || new Map<string, relayState.ConnectedTarget>()
    const resolvedExtensionId = conn?.id || extensionId
    const policyProfileId = conn?.stableKey ?? conn?.id ?? extensionId
    const sessionPermissionKind: BrowserAccessPermissionKind = method === 'Page.navigate'
      ? 'write'
      : 'action'
    const blockedSessionTarget = getBlockedSessionTarget(
      connectedTargets,
      sessionId,
      policyProfileId,
      sessionPermissionKind,
    )

    if (blockedSessionTarget && method !== 'Page.navigate' && method !== 'Target.detachFromTarget') {
      throw new Error(
        formatBrowserAccessPolicyErrorMessage({
          policy: getCurrentAccessPolicy(),
          attemptedUrl: blockedSessionTarget.targetInfo.url || 'this page',
          action: 'use',
          currentUrl: blockedSessionTarget.targetInfo.url || null,
          permissionKind: sessionPermissionKind,
        }),
      )
    }

    switch (method) {
      case 'Browser.getVersion': {
        return {
          protocolVersion: '1.3',
          product: 'Chrome/Extension-Bridge',
          revision: '1.0.0',
          userAgent: 'CDP-Bridge-Server/1.0.0',
          jsVersion: 'V8',
        } satisfies Protocol.Browser.GetVersionResponse
      }

      case 'Browser.setDownloadBehavior': {
        const downloadBehaviorParams = params as Protocol.Browser.SetDownloadBehaviorRequest | undefined
        if (!downloadBehaviorParams?.behavior) {
          throw new Error('behavior is required for Browser.setDownloadBehavior')
        }
        if (resolvedExtensionId) {
          extensionDownloadBehavior.set(resolvedExtensionId, downloadBehaviorParams)
          await applyDownloadBehaviorToTargets({
            extensionId: resolvedExtensionId,
            behavior: downloadBehaviorParams,
            source,
          })
        }
        return {}
      }

      // Target.setAutoAttach is a CDP command Playwright sends on first connection.
      // We use it as the hook to auto-create an initial tab. If Playwright changes
      // its initialization sequence in the future, this could be moved to a different command.
      case 'Target.setAutoAttach': {
        if (sessionId) {
          break
        }
        if (conn) {
          await maybeAutoCreateInitialTab(conn.id)
        }
        // Forward auto-attach so Chrome emits iframe Target.attachedToTarget events.
        // Playwright relies on these (with parentFrameId) when reconnecting over CDP.
        await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'forwardCDPCommand',
          params: { method, params, source },
        })
        return {}
      }

      case 'Target.setDiscoverTargets': {
        return {}
      }

      case 'Target.attachToTarget': {
        const attachParams = params as Protocol.Target.AttachToTargetRequest
        if (!attachParams?.targetId) {
          throw new Error('targetId is required for Target.attachToTarget')
        }

        for (const target of connectedTargets.values()) {
          if (target.targetId === attachParams.targetId) {
            if (isRestrictedTarget(target.targetInfo) || !isTargetAllowedByPolicy(target.targetInfo, policyProfileId, 'action')) {
              throw new Error(
                formatBrowserAccessPolicyErrorMessage({
                  policy: getCurrentAccessPolicy(),
                  attemptedUrl: target.targetInfo.url || 'this page',
                  action: 'use',
                  currentUrl: target.targetInfo.url || null,
                  permissionKind: 'action',
                }),
              )
            }
            return { sessionId: target.sessionId } satisfies Protocol.Target.AttachToTargetResponse
          }
        }

        throw new Error(`Target ${attachParams.targetId} not found in connected targets`)
      }

      case 'Target.getTargetInfo': {
        const infoReqParams = params as Protocol.Target.GetTargetInfoRequest | undefined
        const targetId = infoReqParams?.targetId

        if (targetId) {
          for (const target of connectedTargets.values()) {
            if (target.targetId === targetId) {
              if (!isTargetVisibleToPlaywright(target.targetInfo, policyProfileId)) {
                throw new Error(
                  formatBrowserAccessPolicyErrorMessage({
                    policy: getCurrentAccessPolicy(),
                    attemptedUrl: target.targetInfo.url || 'this page',
                    action: 'use',
                    currentUrl: target.targetInfo.url || null,
                    permissionKind: 'read',
                  }),
                )
              }
              return { targetInfo: target.targetInfo }
            }
          }
        }

        if (sessionId) {
          const target = connectedTargets.get(sessionId)
          if (target) {
            return { targetInfo: target.targetInfo }
          }
        }

        const firstTarget = Array.from(connectedTargets.values()).find((target) => (
          isTargetVisibleToPlaywright(target.targetInfo, policyProfileId)
        ))
        return { targetInfo: firstTarget?.targetInfo }
      }

      case 'Target.getTargets': {
        return {
          targetInfos: Array.from(connectedTargets.values())
            .filter((t) => isTargetVisibleToPlaywright(t.targetInfo, policyProfileId))
            .map((t) => ({
              ...t.targetInfo,
              attached: true,
            })),
        }
      }

      case 'Target.createTarget': {
        const createTargetParams = params as Protocol.Target.CreateTargetRequest | undefined
        const targetUrl = createTargetParams?.url || 'about:blank'
        assertAllowedUrlForPolicy({
          attemptedUrl: targetUrl,
          action: 'open',
          policyProfileId,
          permissionKind: 'write',
        })
        return await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'forwardCDPCommand',
          params: { method, params, source },
        })
      }

      case 'Target.closeTarget': {
        const closeTargetParams = params as Protocol.Target.CloseTargetRequest | undefined
        const target = Array.from(connectedTargets.values()).find((entry) => entry.targetId === closeTargetParams?.targetId)
        if (target) {
          assertAllowedUrlForPolicy({
            attemptedUrl: target.targetInfo.url || 'this page',
            action: 'use',
            currentUrl: target.targetInfo.url || null,
            policyProfileId,
            permissionKind: 'action',
          })
        }
        return await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'forwardCDPCommand',
          params: { method, params, source },
        })
      }

      // Ghost Browser API - forward to extension for chrome.ghostPublicAPI/ghostProxies/projects
      case 'ghost-browser': {
        return await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'ghost-browser',
          params,
        })
      }

      case 'Runtime.enable': {
        if (!sessionId) {
          break
        }

        let cancelContextCreatedWait: (() => void) | undefined
        const contextCreatedPromise = new Promise<void>((resolve) => {
          let settled = false
          const finish = () => {
            if (settled) {
              return
            }
            settled = true
            clearTimeout(timeout)
            cleanup()
            resolve()
          }
          const cleanup = addRuntimeEnableWaiter(sessionId, finish)
          cancelContextCreatedWait = () => {
            if (settled) {
              return
            }
            settled = true
            clearTimeout(timeout)
            cleanup()
            resolve()
          }
          const timeout = setTimeout(() => {
            if (settled) {
              return
            }
            settled = true
            cleanup()
            logger?.log(
              pc.yellow(
                `IMPORTANT: Runtime.enable timed out waiting for main frame executionContextCreated (sessionId: ${sessionId}). This may cause pages to not be visible immediately.`,
              ),
            )
            resolve()
          }, 3000)
        })

        try {
          const result = await sendToExtension({
            extensionId: resolvedExtensionId,
            method: 'forwardCDPCommand',
            params: { sessionId, method, params, source },
          })

          await contextCreatedPromise

          return result
        } catch (error) {
          if (cancelContextCreatedWait) {
            cancelContextCreatedWait()
          }
          await contextCreatedPromise
          throw error
        }
      }

      case 'Page.navigate': {
        const navigateParams = params as Protocol.Page.NavigateRequest | undefined
        const destinationUrl = navigateParams?.url
        if (!destinationUrl) {
          throw new Error('url is required for Page.navigate')
        }
        assertAllowedUrlForPolicy({
          attemptedUrl: destinationUrl,
          action: 'navigate',
          currentUrl: blockedSessionTarget?.targetInfo.url || connectedTargets.get(sessionId || '')?.targetInfo.url || null,
          policyProfileId,
          permissionKind: 'write',
        })
        return await sendToExtension({
          extensionId: resolvedExtensionId,
          method: 'forwardCDPCommand',
          params: { sessionId, method, params, source },
        })
      }
    }

    return await sendToExtension({
      extensionId: resolvedExtensionId,
      method: 'forwardCDPCommand',
      params: { sessionId, method, params, source },
    })
  }

  const isOurExtensionOrigin = (origin: string | undefined): boolean => {
    if (!origin?.startsWith('chrome-extension://')) {
      return false
    }
    return EXTENSION_IDS.includes(origin.slice('chrome-extension://'.length))
  }

  const isTokenEqual = (candidate: string | null): boolean => {
    if (!token || candidate === null) {
      return false
    }
    const expected = Buffer.from(token)
    const actual = Buffer.from(candidate)
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
  }

  const hasValidToken = (c: { req: { header: (name: string) => string | undefined; url: string } }): boolean => {
    const authHeader = c.req.header('authorization') || ''
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
    const queryToken = new URL(c.req.url, 'http://localhost').searchParams.get('token')
    return isTokenEqual(bearerToken) || isTokenEqual(queryToken)
  }

  const app = new Hono()
  // CORS middleware for HTTP endpoints - only allows our specific extension IDs.
  // This prevents other extensions from reading responses via fetch/XHR.
  // WebSocket connections have their own separate origin validation.
  app.use(
    '*',
    cors({
      origin: (origin) => {
        return isOurExtensionOrigin(origin) ? origin : null
      },
      allowMethods: ['GET', 'POST', 'HEAD', 'OPTIONS'],
    }),
  )
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app })

  const getCdpWsUrl = (c: {
    req: {
      header: (name: string) => string | undefined
      url: string
    }
  }) => {
    const hostHeader = c.req.header('host') || `${host}:${port}`
    const requestUrl = new URL(c.req.url, `http://${hostHeader}`)
    const clientId = crypto.randomUUID()
    const params = new URLSearchParams()
    const tokenParam = requestUrl.searchParams.get('token')
    const extensionIdParam = requestUrl.searchParams.get('extensionId')
    if (tokenParam) {
      params.set('token', tokenParam)
    }
    if (extensionIdParam) {
      params.set('extensionId', extensionIdParam)
    }
    const query = params.toString()
    return `ws://${hostHeader}/cdp/${clientId}${query ? `?${query}` : ''}`
  }

  app.get('/', (c) => {
    return c.text('OK')
  })

  app.get('/version', (c) => {
    return c.json({ version: VERSION })
  })

  app.get('/extension/status', async (c) => {
    const defaultExtension = getExtensionConnection(null, { allowFallback: true })
    const connected = store.getState().extensions.size > 0
    const visibleTargets = defaultExtension
      ? Array.from(defaultExtension.connectedTargets.values())
          .filter((target) => isTargetVisibleToPlaywright(target.targetInfo, defaultExtension.stableKey))
      : []
    const activeTargets = visibleTargets.length
    const info = defaultExtension?.info
    const targets = visibleTargets.map((target) => ({
          targetId: target.targetId,
          type: target.targetInfo.type,
          title: target.targetInfo.title || '',
          url: target.targetInfo.url || '',
          shareSource: target.shareSource || null,
        }))
    const browserTabs = defaultExtension
      ? filterBrowserTabInventoryByPolicy(
        await getBrowserTabInventory(defaultExtension.id),
        defaultExtension.stableKey,
        'read',
      )
      : { windows: [] }

    return c.json({
      connected,
      activeTargets,
      browser: info?.browser || null,
      playwriterVersion: info?.version || null,
      targets,
      browserTabs,
    })
  })

  app.get('/extensions/status', async (c) => {
    const extensions = await Promise.all(Array.from(store.getState().extensions.values()).map(async (ext) => {
      const visibleTargets = Array.from(ext.connectedTargets.values())
        .filter((target) => isTargetVisibleToPlaywright(target.targetInfo, ext.stableKey))
      return {
        extensionId: ext.id,
        stableKey: ext.stableKey,
        browser: ext.info.browser || null,
        activeTargets: visibleTargets.length,
        playwriterVersion: ext.info?.version || null,
        targets: visibleTargets.map((target) => ({
          targetId: target.targetId,
          type: target.targetInfo.type,
          title: target.targetInfo.title || '',
          url: target.targetInfo.url || '',
          shareSource: target.shareSource || null,
        })),
        browserTabs: filterBrowserTabInventoryByPolicy(
          await getBrowserTabInventory(ext.id),
          ext.stableKey,
          'read',
        ),
      }
    }))
    return c.json({ extensions })
  })

  app.post('/extension/arrange-window', async (c) => {
    try {
      const body = (await c.req.json()) as {
        extensionId?: string
        targetId?: string
        bounds?: {
          left?: number
          top?: number
          width?: number
          height?: number
        }
      }
      const { extensionId, targetId, bounds } = body
      if (!targetId || !bounds) {
        return c.json({ success: false, error: 'targetId and bounds are required' }, 400)
      }
      const extension = getExtensionConnection(extensionId)
      const target = Array.from(extension?.connectedTargets.values() ?? [])
        .find((entry) => entry.targetId === targetId)
      if (target && !doesBrowserAccessPolicyAllowUrl(getCurrentAccessPolicy(), target.targetInfo.url || '', extension?.stableKey, 'action')) {
        return c.json({
          success: false,
          error: formatBrowserAccessPolicyErrorMessage({
            policy: getCurrentAccessPolicy(),
            attemptedUrl: target.targetInfo.url || 'this page',
            action: 'use',
            currentUrl: target.targetInfo.url || null,
            permissionKind: 'action',
          }),
        }, 403)
      }

      const result = await sendToExtension({
        extensionId,
        method: 'arrangeWindowForTarget',
        params: { targetId, bounds },
        timeout: 5_000,
      }) as { success?: boolean; error?: string }

      return c.json({
        success: result.success === true,
        error: result.error,
      })
    } catch (error: any) {
      logger?.error('Arrange window endpoint error:', error)
      return c.json({ success: false, error: error.message || String(error) }, 500)
    }
  })

  app.post('/extension/activate-tab', async (c) => {
    try {
      const body = (await c.req.json()) as {
        extensionId?: string
        chromeTabId?: number
        windowId?: number
      }
      const { extensionId, chromeTabId, windowId } = body
      if (typeof chromeTabId !== 'number' || !Number.isInteger(chromeTabId) || chromeTabId < 1) {
        return c.json({ success: false, error: 'chromeTabId is required' }, 400)
      }
      const extension = getExtensionConnection(extensionId)
      if (!extension) {
        return c.json({ success: false, error: 'Extension not connected' }, 400)
      }
      const browserTabs = await getBrowserTabInventory(extension.id)
      const browserTab = browserTabs.windows
        .flatMap((window) => window.tabs)
        .find((tab) => tab.chromeTabId === chromeTabId)
      if (!browserTab) {
        return c.json({ success: false, error: 'Browser tab not found' }, 404)
      }

      const result = await sendToExtension({
        extensionId: extension.id,
        method: 'activateBrowserTab',
        params: { chromeTabId, windowId },
        timeout: 5_000,
      }) as { success?: boolean; error?: string }

      return c.json({
        success: result.success === true,
        error: result.error,
      })
    } catch (error: any) {
      logger?.error('Activate tab endpoint error:', error)
      return c.json({ success: false, error: error.message || String(error) }, 500)
    }
  })

  app.post('/extension/claim-tab', async (c) => {
    try {
      const body = (await c.req.json()) as {
        extensionId?: string
        chromeTabId?: number
      }
      const { extensionId, chromeTabId } = body
      if (typeof chromeTabId !== 'number' || !Number.isInteger(chromeTabId) || chromeTabId < 1) {
        return c.json({ success: false, error: 'chromeTabId is required' }, 400)
      }

      const extension = getExtensionConnection(extensionId)
      if (!extension) {
        return c.json({ success: false, error: 'Extension not connected' }, 400)
      }
      const browserTabs = await getBrowserTabInventory(extension.id)
      const browserTab = browserTabs.windows
        .flatMap((window) => window.tabs)
        .find((tab) => tab.chromeTabId === chromeTabId)
      if (!browserTab) {
        return c.json({ success: false, error: 'Browser tab not found' }, 404)
      }
      if (!doesBrowserAccessPolicyAllowUrl(getCurrentAccessPolicy(), browserTab.url, extension.stableKey, 'action')) {
        return c.json({
          success: false,
          error: formatBrowserAccessPolicyErrorMessage({
            policy: getCurrentAccessPolicy(),
            attemptedUrl: browserTab.url,
            action: 'use',
            currentUrl: browserTab.url,
            permissionKind: 'action',
          }),
        }, 403)
      }

      const result = await sendToExtension({
        extensionId: extension.id,
        method: 'claimBrowserTab',
        params: { chromeTabId },
        timeout: 10_000,
      }) as {
        success?: boolean
        error?: string
        chromeTabId?: number
        targetId?: string
        sessionId?: string
      }

      return c.json({
        success: result.success === true,
        error: result.error,
        chromeTabId: result.chromeTabId ?? chromeTabId,
        targetId: result.targetId,
        sessionId: result.sessionId,
      }, result.success === true ? 200 : 500)
    } catch (error: any) {
      logger?.error('Claim tab endpoint error:', error)
      return c.json({ success: false, error: error.message || String(error) }, 500)
    }
  })

  app.post('/extension/page-elements', async (c) => {
    try {
      const body = (await c.req.json()) as {
        extensionId?: string
        chromeTabId?: number
        maxElements?: number
      }
      const { extensionId, chromeTabId, maxElements } = body
      if (typeof chromeTabId !== 'number' || !Number.isInteger(chromeTabId) || chromeTabId < 1) {
        return c.json({ success: false, error: 'chromeTabId is required' }, 400)
      }
      if (maxElements !== undefined && (!Number.isInteger(maxElements) || maxElements < 1)) {
        return c.json({ success: false, error: 'maxElements must be a positive integer' }, 400)
      }

      const extension = getExtensionConnection(extensionId)
      if (!extension) {
        return c.json({ success: false, error: 'Extension not connected' }, 400)
      }
      const browserTabs = await getBrowserTabInventory(extension.id)
      const browserTab = browserTabs.windows
        .flatMap((window) => window.tabs)
        .find((tab) => tab.chromeTabId === chromeTabId)
      if (!browserTab) {
        return c.json({ success: false, error: 'Browser tab not found' }, 404)
      }
      if (!doesBrowserAccessPolicyAllowUrl(getCurrentAccessPolicy(), browserTab.url, extension.stableKey, 'read')) {
        return c.json({
          success: false,
          error: formatBrowserAccessPolicyErrorMessage({
            policy: getCurrentAccessPolicy(),
            attemptedUrl: browserTab.url,
            action: 'use',
            currentUrl: browserTab.url,
            permissionKind: 'read',
          }),
        }, 403)
      }

      const result = await sendToExtension({
        extensionId: extension.id,
        method: 'getPageElementInventory',
        params: { chromeTabId, maxElements },
        timeout: 5_000,
      }) as PageElementInventory

      if (result.success !== true) {
        return c.json({
          success: false,
          error: result.error || 'Page element inventory failed',
        }, 400)
      }

      return c.json({
        success: true,
        chromeTabId: result.chromeTabId ?? chromeTabId,
        frames: result.frames ?? [],
      })
    } catch (error: any) {
      logger?.error('Page elements endpoint error:', error)
      return c.json({ success: false, error: error.message || String(error) }, 500)
    }
  })

  app.post('/extension/page-trace', async (c) => {
    try {
      const body = (await c.req.json()) as {
        extensionId?: string
        chromeTabId?: number
        frameId?: number
        refId?: string
        bounds?: {
          x?: number
          y?: number
          width?: number
          height?: number
        }
        durationMs?: number
      }
      const { extensionId, chromeTabId, frameId, refId, bounds, durationMs } = body
      if (typeof chromeTabId !== 'number' || !Number.isInteger(chromeTabId) || chromeTabId < 1) {
        return c.json({ success: false, error: 'chromeTabId is required' }, 400)
      }
      if (frameId !== undefined && (!Number.isInteger(frameId) || frameId < 0)) {
        return c.json({ success: false, error: 'frameId must be a non-negative integer' }, 400)
      }
      const hasRef = typeof refId === 'string' && refId.trim().length > 0
      const hasBounds = Boolean(
        bounds
          && Number.isFinite(bounds.x)
          && Number.isFinite(bounds.y)
          && Number.isFinite(bounds.width)
          && Number.isFinite(bounds.height)
          && bounds.width! > 0
          && bounds.height! > 0,
      )
      if (!hasRef && !hasBounds) {
        return c.json({ success: false, error: 'refId or bounds is required' }, 400)
      }
      if (durationMs !== undefined && (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 10_000)) {
        return c.json({ success: false, error: 'durationMs must be an integer from 100 to 10000' }, 400)
      }

      const extension = getExtensionConnection(extensionId)
      if (!extension) {
        return c.json({ success: false, error: 'Extension not connected' }, 400)
      }
      const browserTabs = await getBrowserTabInventory(extension.id)
      const browserTab = browserTabs.windows
        .flatMap((window) => window.tabs)
        .find((tab) => tab.chromeTabId === chromeTabId)
      if (!browserTab) {
        return c.json({ success: false, error: 'Browser tab not found' }, 404)
      }
      if (!doesBrowserAccessPolicyAllowUrl(getCurrentAccessPolicy(), browserTab.url, extension.stableKey, 'action')) {
        return c.json({
          success: false,
          error: formatBrowserAccessPolicyErrorMessage({
            policy: getCurrentAccessPolicy(),
            attemptedUrl: browserTab.url,
            action: 'use',
            currentUrl: browserTab.url,
            permissionKind: 'action',
          }),
        }, 403)
      }

      const result = await sendToExtension({
        extensionId: extension.id,
        method: 'drawPageTrace',
        params: { chromeTabId, frameId, refId, bounds, durationMs },
        timeout: 5_000,
      }) as PageTraceResult

      if (result.success !== true) {
        return c.json({
          success: false,
          error: result.error || 'Page trace failed',
        }, 400)
      }

      return c.json({
        success: true,
        chromeTabId: result.chromeTabId ?? chromeTabId,
        frameId: result.frameId ?? frameId ?? 0,
        refId: result.refId ?? null,
        bounds: result.bounds,
      })
    } catch (error: any) {
      logger?.error('Page trace endpoint error:', error)
      return c.json({ success: false, error: error.message || String(error) }, 500)
    }
  })

  app.post('/extension/page-click', async (c) => {
    try {
      const body = (await c.req.json()) as {
        extensionId?: string
        chromeTabId?: number
        frameId?: number
        refId?: string
        durationMs?: number
      }
      const { extensionId, chromeTabId, frameId, refId, durationMs } = body
      if (typeof chromeTabId !== 'number' || !Number.isInteger(chromeTabId) || chromeTabId < 1) {
        return c.json({ success: false, error: 'chromeTabId is required' }, 400)
      }
      if (frameId !== undefined && (!Number.isInteger(frameId) || frameId < 0)) {
        return c.json({ success: false, error: 'frameId must be a non-negative integer' }, 400)
      }
      if (typeof refId !== 'string' || refId.trim().length === 0) {
        return c.json({ success: false, error: 'refId is required' }, 400)
      }
      if (durationMs !== undefined && (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 10_000)) {
        return c.json({ success: false, error: 'durationMs must be an integer from 100 to 10000' }, 400)
      }

      const extension = getExtensionConnection(extensionId)
      if (!extension) {
        return c.json({ success: false, error: 'Extension not connected' }, 400)
      }
      const browserTabs = await getBrowserTabInventory(extension.id)
      const browserTab = browserTabs.windows
        .flatMap((window) => window.tabs)
        .find((tab) => tab.chromeTabId === chromeTabId)
      if (!browserTab) {
        return c.json({ success: false, error: 'Browser tab not found' }, 404)
      }
      if (!doesBrowserAccessPolicyAllowUrl(getCurrentAccessPolicy(), browserTab.url, extension.stableKey, 'action')) {
        return c.json({
          success: false,
          error: formatBrowserAccessPolicyErrorMessage({
            policy: getCurrentAccessPolicy(),
            attemptedUrl: browserTab.url,
            action: 'use',
            currentUrl: browserTab.url,
            permissionKind: 'action',
          }),
        }, 403)
      }

      const result = await sendToExtension({
        extensionId: extension.id,
        method: 'clickPageElement',
        params: { chromeTabId, frameId, refId, durationMs },
        timeout: 5_000,
      }) as PageClickResult

      if (result.success !== true) {
        return c.json({
          success: false,
          error: result.error || 'Page click failed',
        }, 400)
      }

      return c.json({
        success: true,
        chromeTabId: result.chromeTabId ?? chromeTabId,
        frameId: result.frameId ?? frameId ?? 0,
        refId: result.refId ?? refId,
        bounds: result.bounds,
      })
    } catch (error: any) {
      logger?.error('Page click endpoint error:', error)
      return c.json({ success: false, error: error.message || String(error) }, 500)
    }
  })

  app.post('/extension/page-type', async (c) => {
    try {
      const body = (await c.req.json()) as {
        extensionId?: string
        chromeTabId?: number
        frameId?: number
        refId?: string
        text?: string
        durationMs?: number
      }
      const { extensionId, chromeTabId, frameId, refId, text, durationMs } = body
      if (typeof chromeTabId !== 'number' || !Number.isInteger(chromeTabId) || chromeTabId < 1) {
        return c.json({ success: false, error: 'chromeTabId is required' }, 400)
      }
      if (frameId !== undefined && (!Number.isInteger(frameId) || frameId < 0)) {
        return c.json({ success: false, error: 'frameId must be a non-negative integer' }, 400)
      }
      if (typeof refId !== 'string' || refId.trim().length === 0) {
        return c.json({ success: false, error: 'refId is required' }, 400)
      }
      if (typeof text !== 'string') {
        return c.json({ success: false, error: 'text is required' }, 400)
      }
      if (durationMs !== undefined && (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 10_000)) {
        return c.json({ success: false, error: 'durationMs must be an integer from 100 to 10000' }, 400)
      }

      const extension = getExtensionConnection(extensionId)
      if (!extension) {
        return c.json({ success: false, error: 'Extension not connected' }, 400)
      }
      const browserTabs = await getBrowserTabInventory(extension.id)
      const browserTab = browserTabs.windows
        .flatMap((window) => window.tabs)
        .find((tab) => tab.chromeTabId === chromeTabId)
      if (!browserTab) {
        return c.json({ success: false, error: 'Browser tab not found' }, 404)
      }
      if (!doesBrowserAccessPolicyAllowUrl(getCurrentAccessPolicy(), browserTab.url, extension.stableKey, 'write')) {
        return c.json({
          success: false,
          error: formatBrowserAccessPolicyErrorMessage({
            policy: getCurrentAccessPolicy(),
            attemptedUrl: browserTab.url,
            action: 'use',
            currentUrl: browserTab.url,
            permissionKind: 'write',
          }),
        }, 403)
      }

      const result = await sendToExtension({
        extensionId: extension.id,
        method: 'typePageElement',
        params: { chromeTabId, frameId, refId, text, durationMs },
        timeout: 5_000,
      }) as PageTypeResult

      if (result.success !== true) {
        return c.json({
          success: false,
          error: result.error || 'Page type failed',
        }, 400)
      }

      return c.json({
        success: true,
        chromeTabId: result.chromeTabId ?? chromeTabId,
        frameId: result.frameId ?? frameId ?? 0,
        refId: result.refId ?? refId,
        value: result.value ?? text,
        bounds: result.bounds,
      })
    } catch (error: any) {
      logger?.error('Page type endpoint error:', error)
      return c.json({ success: false, error: error.message || String(error) }, 500)
    }
  })

  app.post('/extension/page-select', async (c) => {
    try {
      const body = (await c.req.json()) as {
        extensionId?: string
        chromeTabId?: number
        frameId?: number
        refId?: string
        value?: string
        durationMs?: number
      }
      const { extensionId, chromeTabId, frameId, refId, value, durationMs } = body
      if (typeof chromeTabId !== 'number' || !Number.isInteger(chromeTabId) || chromeTabId < 1) {
        return c.json({ success: false, error: 'chromeTabId is required' }, 400)
      }
      if (frameId !== undefined && (!Number.isInteger(frameId) || frameId < 0)) {
        return c.json({ success: false, error: 'frameId must be a non-negative integer' }, 400)
      }
      if (typeof refId !== 'string' || refId.trim().length === 0) {
        return c.json({ success: false, error: 'refId is required' }, 400)
      }
      if (typeof value !== 'string') {
        return c.json({ success: false, error: 'value is required' }, 400)
      }
      if (durationMs !== undefined && (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 10_000)) {
        return c.json({ success: false, error: 'durationMs must be an integer from 100 to 10000' }, 400)
      }

      const extension = getExtensionConnection(extensionId)
      if (!extension) {
        return c.json({ success: false, error: 'Extension not connected' }, 400)
      }
      const browserTabs = await getBrowserTabInventory(extension.id)
      const browserTab = browserTabs.windows
        .flatMap((window) => window.tabs)
        .find((tab) => tab.chromeTabId === chromeTabId)
      if (!browserTab) {
        return c.json({ success: false, error: 'Browser tab not found' }, 404)
      }
      if (!doesBrowserAccessPolicyAllowUrl(getCurrentAccessPolicy(), browserTab.url, extension.stableKey, 'write')) {
        return c.json({
          success: false,
          error: formatBrowserAccessPolicyErrorMessage({
            policy: getCurrentAccessPolicy(),
            attemptedUrl: browserTab.url,
            action: 'use',
            currentUrl: browserTab.url,
            permissionKind: 'write',
          }),
        }, 403)
      }

      const result = await sendToExtension({
        extensionId: extension.id,
        method: 'selectPageElement',
        params: { chromeTabId, frameId, refId, value, durationMs },
        timeout: 5_000,
      }) as PageSelectResult

      if (result.success !== true) {
        return c.json({
          success: false,
          error: result.error || 'Page select failed',
        }, 400)
      }

      return c.json({
        success: true,
        chromeTabId: result.chromeTabId ?? chromeTabId,
        frameId: result.frameId ?? frameId ?? 0,
        refId: result.refId ?? refId,
        value: result.value ?? value,
        bounds: result.bounds,
      })
    } catch (error: any) {
      logger?.error('Page select endpoint error:', error)
      return c.json({ success: false, error: error.message || String(error) }, 500)
    }
  })

  app.post('/extension/page-scroll', async (c) => {
    try {
      const body = (await c.req.json()) as {
        extensionId?: string
        chromeTabId?: number
        frameId?: number
        refId?: string
        deltaX?: number
        deltaY?: number
      }
      const { extensionId, chromeTabId, frameId, refId, deltaX, deltaY } = body
      if (typeof chromeTabId !== 'number' || !Number.isInteger(chromeTabId) || chromeTabId < 1) {
        return c.json({ success: false, error: 'chromeTabId is required' }, 400)
      }
      if (frameId !== undefined && (!Number.isInteger(frameId) || frameId < 0)) {
        return c.json({ success: false, error: 'frameId must be a non-negative integer' }, 400)
      }
      const scrollDeltaX = Number.isFinite(deltaX) ? deltaX! : 0
      const scrollDeltaY = Number.isFinite(deltaY) ? deltaY! : 0
      if (scrollDeltaX === 0 && scrollDeltaY === 0) {
        return c.json({ success: false, error: 'deltaX or deltaY is required' }, 400)
      }

      const extension = getExtensionConnection(extensionId)
      if (!extension) {
        return c.json({ success: false, error: 'Extension not connected' }, 400)
      }
      const browserTabs = await getBrowserTabInventory(extension.id)
      const browserTab = browserTabs.windows
        .flatMap((window) => window.tabs)
        .find((tab) => tab.chromeTabId === chromeTabId)
      if (!browserTab) {
        return c.json({ success: false, error: 'Browser tab not found' }, 404)
      }
      if (!doesBrowserAccessPolicyAllowUrl(getCurrentAccessPolicy(), browserTab.url, extension.stableKey, 'action')) {
        return c.json({
          success: false,
          error: formatBrowserAccessPolicyErrorMessage({
            policy: getCurrentAccessPolicy(),
            attemptedUrl: browserTab.url,
            action: 'use',
            currentUrl: browserTab.url,
            permissionKind: 'action',
          }),
        }, 403)
      }

      const result = await sendToExtension({
        extensionId: extension.id,
        method: 'scrollPage',
        params: { chromeTabId, frameId, refId, deltaX: scrollDeltaX, deltaY: scrollDeltaY },
        timeout: 5_000,
      }) as PageScrollResult

      if (result.success !== true) {
        return c.json({
          success: false,
          error: result.error || 'Page scroll failed',
        }, 400)
      }

      return c.json({
        success: true,
        chromeTabId: result.chromeTabId ?? chromeTabId,
        frameId: result.frameId ?? frameId ?? 0,
        refId: result.refId,
        scrollX: result.scrollX ?? 0,
        scrollY: result.scrollY ?? 0,
        viewport: result.viewport,
      })
    } catch (error: any) {
      logger?.error('Page scroll endpoint error:', error)
      return c.json({ success: false, error: error.message || String(error) }, 500)
    }
  })

  app.post('/extension/page-region-rect', async (c) => {
    try {
      const body = (await c.req.json()) as {
        extensionId?: string
        chromeTabId?: number
        frameId?: number
        selector?: string
        scrollIntoView?: boolean
      }
      const { extensionId, chromeTabId, frameId, selector, scrollIntoView } = body
      if (typeof chromeTabId !== 'number' || !Number.isInteger(chromeTabId) || chromeTabId < 1) {
        return c.json({ success: false, error: 'chromeTabId is required' }, 400)
      }
      const extension = getExtensionConnection(extensionId, { allowFallback: !extensionId })
      if (!extension) {
        return c.json({ success: false, error: 'Extension not connected' }, 400)
      }
      const browserTabs = await getBrowserTabInventory(extension.id)
      const browserTab = browserTabs.windows
        .flatMap((window) => window.tabs)
        .find((tab) => tab.chromeTabId === chromeTabId)
      if (!browserTab) {
        return c.json({ success: false, error: 'Browser tab not found' }, 404)
      }
      if (!doesBrowserAccessPolicyAllowUrl(getCurrentAccessPolicy(), browserTab.url, extension.stableKey, 'read')) {
        return c.json({
          success: false,
          error: formatBrowserAccessPolicyErrorMessage({
            policy: getCurrentAccessPolicy(),
            attemptedUrl: browserTab.url,
            action: 'use',
            currentUrl: browserTab.url,
            permissionKind: 'read',
          }),
        }, 403)
      }

      const result = await sendToExtension({
        extensionId: extension.id,
        method: 'getPageRegionRect',
        params: { chromeTabId, frameId, selector, scrollIntoView },
        timeout: 5_000,
      }) as Record<string, unknown>

      return c.json(result, result.success === true ? 200 : 400)
    } catch (error: any) {
      logger?.error('Page region rect endpoint error:', error)
      return c.json({ success: false, error: error.message || String(error) }, 500)
    }
  })

  app.post('/extension/page-eval', async (c) => {
    try {
      const body = (await c.req.json()) as {
        extensionId?: string
        chromeTabId?: number
        expression?: string
        returnByValue?: boolean
        awaitPromise?: boolean
      }
      const { extensionId, chromeTabId, expression, returnByValue = true, awaitPromise = true } = body
      if (typeof chromeTabId !== 'number' || !Number.isInteger(chromeTabId) || chromeTabId < 1) {
        return c.json({ success: false, error: 'chromeTabId is required' }, 400)
      }
      if (typeof expression !== 'string' || expression.trim().length === 0) {
        return c.json({ success: false, error: 'expression is required' }, 400)
      }
      const extension = getExtensionConnection(extensionId, { allowFallback: !extensionId })
      if (!extension) {
        return c.json({ success: false, error: 'Extension not connected' }, 400)
      }
      const browserTabs = await getBrowserTabInventory(extension.id)
      const browserTab = browserTabs.windows
        .flatMap((window) => window.tabs)
        .find((tab) => tab.chromeTabId === chromeTabId)
      if (!browserTab) {
        return c.json({ success: false, error: 'Browser tab not found' }, 404)
      }
      if (!doesBrowserAccessPolicyAllowUrl(getCurrentAccessPolicy(), browserTab.url, extension.stableKey, 'action')) {
        return c.json({
          success: false,
          error: formatBrowserAccessPolicyErrorMessage({
            policy: getCurrentAccessPolicy(),
            attemptedUrl: browserTab.url,
            action: 'use',
            currentUrl: browserTab.url,
            permissionKind: 'action',
          }),
        }, 403)
      }

      let sessionId = browserTab.sessionId
      if (!sessionId) {
        const claimed = await sendToExtension({
          extensionId: extension.id,
          method: 'claimBrowserTab',
          params: { chromeTabId },
          timeout: 10_000,
        }) as { success?: boolean; sessionId?: string; error?: string }
        if (claimed.success !== true || !claimed.sessionId) {
          return c.json({ success: false, error: claimed.error || 'Failed to claim Chrome tab' }, 500)
        }
        sessionId = claimed.sessionId
      }

      const evalResult = await sendToExtension({
        extensionId: extension.id,
        method: 'forwardCDPCommand',
        params: {
          sessionId,
          method: 'Runtime.evaluate',
          params: {
            expression,
            returnByValue,
            awaitPromise,
            userGesture: true,
          },
          source: 'playwriter',
        },
        timeout: 15_000,
      }) as {
        result?: { type?: string; value?: unknown; description?: string }
        exceptionDetails?: { text?: string; exception?: { description?: string } }
      }

      if (evalResult?.exceptionDetails) {
        const errText =
          evalResult.exceptionDetails.exception?.description ||
          evalResult.exceptionDetails.text ||
          'Evaluation threw an exception'
        return c.json({
          success: false,
          chromeTabId,
          sessionId,
          error: errText,
          exceptionDetails: evalResult.exceptionDetails,
        }, 400)
      }

      return c.json({
        success: true,
        chromeTabId,
        sessionId,
        type: evalResult?.result?.type,
        value: evalResult?.result?.value,
        description: evalResult?.result?.description,
      })
    } catch (error: any) {
      logger?.error('Page eval endpoint error:', error)
      return c.json({ success: false, error: error.message || String(error) }, 500)
    }
  })

  // CDP Discovery Endpoints - Standard Chrome DevTools Protocol HTTP API
  // Allows tools like Playwright to discover the WebSocket URL via http://host:port
  // Spec: https://chromium.googlesource.com/chromium/src/+/main/content/browser/devtools/devtools_http_handler.cc

  app
    .on(['GET', 'PUT'], '/json/version', (c) => {
      return c.json({
        Browser: `InterpreterChromeExtension/${VERSION}`,
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: getCdpWsUrl(c),
      })
    })
    .on(['GET', 'PUT'], '/json/version/', (c) => {
      return c.json({
        Browser: `InterpreterChromeExtension/${VERSION}`,
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: getCdpWsUrl(c),
      })
    })
    .on(['GET', 'PUT'], '/json/list', (c) => {
      const wsUrl = getCdpWsUrl(c)
      const defaultExtension = getExtensionConnection(null, { allowFallback: true })
      const defaultTargets = defaultExtension?.connectedTargets || new Map()
      return c.json(
        Array.from(defaultTargets.values())
          .filter((target) => isTargetVisibleToPlaywright(target.targetInfo, defaultExtension?.stableKey))
          .map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
          })),
      )
    })
    .on(['GET', 'PUT'], '/json/list/', (c) => {
      const wsUrl = getCdpWsUrl(c)
      const defaultExtension = getExtensionConnection(null, { allowFallback: true })
      const defaultTargets = defaultExtension?.connectedTargets || new Map()
      return c.json(
        Array.from(defaultTargets.values())
          .filter((target) => isTargetVisibleToPlaywright(target.targetInfo, defaultExtension?.stableKey))
          .map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
          })),
      )
    })
    .on(['GET', 'PUT'], '/json', (c) => {
      const wsUrl = getCdpWsUrl(c)
      const defaultExtension = getExtensionConnection(null, { allowFallback: true })
      const defaultTargets = defaultExtension?.connectedTargets || new Map()
      return c.json(
        Array.from(defaultTargets.values())
          .filter((target) => isTargetVisibleToPlaywright(target.targetInfo, defaultExtension?.stableKey))
          .map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
          })),
      )
    })
    .on(['GET', 'PUT'], '/json/', (c) => {
      const wsUrl = getCdpWsUrl(c)
      const defaultExtension = getExtensionConnection(null, { allowFallback: true })
      const defaultTargets = defaultExtension?.connectedTargets || new Map()
      return c.json(
        Array.from(defaultTargets.values())
          .filter((target) => isTargetVisibleToPlaywright(target.targetInfo, defaultExtension?.stableKey))
          .map((t) => ({
          id: t.targetId,
          type: t.targetInfo.type,
          title: t.targetInfo.title,
          description: t.targetInfo.title,
          url: t.targetInfo.url,
          webSocketDebuggerUrl: wsUrl,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=${wsUrl.replace('ws://', '')}`,
          })),
      )
    })

  app.post('/mcp-log', async (c) => {
    try {
      const { level, args } = await c.req.json()
      const logFn = (logger as any)?.[level] || logger?.log
      const prefix = pc.red(`[MCP] [${level.toUpperCase()}]`)
      logFn?.(prefix, ...args)
      return c.json({ ok: true })
    } catch {
      return c.json({ ok: false }, 400)
    }
  })

  // Validate Origin header for WebSocket connections to prevent cross-origin attacks.
  // Browsers always send Origin header for WebSocket connections, but Node.js clients don't.
  // We only allow our specific extension IDs to prevent malicious websites or extensions
  // from connecting to the local WebSocket server.
  app.get(
    '/cdp/:clientId?',
    (c, next) => {
      const origin = c.req.header('origin')

      // Validate Origin header if present (Node.js clients don't send it)
      if (origin && !isOurExtensionOrigin(origin)) {
        logger?.log(pc.red(`Rejecting /cdp WebSocket from origin: ${origin}`))
        return c.text('Forbidden', 403)
      }

      if (token && !hasValidToken(c)) {
        return c.text('Unauthorized', 401)
      }
      return next()
    },
    upgradeWebSocket((c) => {
      const clientId = c.req.param('clientId') || 'default'
      const url = new URL(c.req.url, 'http://localhost')
      const requestedExtensionId = url.searchParams.get('extensionId')
      // When extensionId is explicit, resolve directly. Otherwise use fallback which
      // handles single-extension and uniquely-active-extension cases (#52).
      const resolvedExtension = requestedExtensionId
        ? getExtensionConnection(requestedExtensionId)
        : getExtensionConnection(null, { allowFallback: true })
      const clientExtensionId = resolvedExtension?.id || null

      const getBoundExtensionIdForClient = (): string | null => {
        const client = store.getState().playwrightClients.get(clientId)
        return client?.extensionId || null
      }

      return {
        async onOpen(_event, ws) {
          if (store.getState().playwrightClients.has(clientId)) {
            logger?.log(pc.yellow(`Rejecting duplicate Playwright clientId: ${clientId}`))
            ws.close(4004, 'Duplicate Playwright clientId')
            return
          }

          if (!clientExtensionId) {
            const reason = requestedExtensionId
              ? `Unknown extensionId: ${requestedExtensionId}`
              : 'Multiple extensions connected. Specify extensionId.'
            logger?.log(pc.yellow(`Rejecting Playwright client ${clientId}: ${reason}`))
            ws.close(4003, reason)
            return
          }

          // Add client first so it can receive Target.attachedToTarget events
          store.setState((s) => {
            return relayState.addPlaywrightClient(s, { id: clientId, extensionId: clientExtensionId, ws })
          })
          const extensionConnection = getExtensionConnection(clientExtensionId)
          const targetCount = extensionConnection?.connectedTargets.size || 0
          logger?.log(
            pc.green(
              `Playwright client connected: ${clientId} (${store.getState().playwrightClients.size} total) (extension? ${!!extensionConnection}) (${targetCount} pages)`,
            ),
          )
        },

        async onMessage(event, ws) {
          let message: CDPCommand

          try {
            message = JSON.parse(event.data.toString())
          } catch {
            return
          }

          const { id, sessionId, method, params, source } = message

          logCdpJson({
            timestamp: new Date().toISOString(),
            direction: 'from-playwright',
            clientId,
            message,
          })

          logCdpMessage({
            direction: 'from-playwright',
            clientId,
            method,
            sessionId,
            id,
          })

          emitter.emit('cdp:command', { clientId, command: message })

          const boundExtensionId = getBoundExtensionIdForClient()
          const extensionConn = getExtensionConnection(boundExtensionId)
          if (!extensionConn) {
            sendToPlaywright({
              message: {
                id,
                sessionId,
                error: { message: 'Extension not connected' },
              },
              clientId,
            })
            return
          }

          try {
            const result = await routeCdpCommand({
              extensionId: extensionConn.id,
              method,
              params,
              sessionId,
              source,
            })

            if (method === 'Target.setAutoAttach' && !sessionId) {
              // Re-read state after async routeCdpCommand — targets may have changed
              const freshExt = store.getState().extensions.get(extensionConn.id)
              const freshTargets = freshExt?.connectedTargets || new Map()
              for (const target of freshTargets.values()) {
                // Skip restricted or policy-blocked targets.
                if (!isTargetVisibleToPlaywright(target.targetInfo, freshExt?.stableKey)) {
                  continue
                }
                const attachedPayload = {
                  method: 'Target.attachedToTarget',
                  params: {
                    sessionId: target.sessionId,
                    targetInfo: {
                      ...target.targetInfo,
                      attached: true,
                    },
                    waitingForDebugger: false,
                  },
                } satisfies CDPEventFor<'Target.attachedToTarget'>
                if (!target.targetInfo.url) {
                  logger?.error(
                    pc.red('[Server] WARNING: Target.attachedToTarget sent with empty URL!'),
                    JSON.stringify(attachedPayload),
                  )
                }
                logger?.log(
                  pc.magenta('[Server] Target.attachedToTarget full payload:'),
                  JSON.stringify(attachedPayload),
                )
                sendToPlaywright({
                  message: attachedPayload,
                  clientId,
                  source: 'server',
                })
              }
            }

            if (method === 'Target.setDiscoverTargets' && (params as Protocol.Target.SetDiscoverTargetsRequest)?.discover) {
              const freshExt2 = store.getState().extensions.get(extensionConn.id)
              const freshTargets2 = freshExt2?.connectedTargets || new Map()
              for (const target of freshTargets2.values()) {
                // Skip restricted or policy-blocked targets.
                if (!isTargetVisibleToPlaywright(target.targetInfo, freshExt2?.stableKey)) {
                  continue
                }
                const targetCreatedPayload = {
                  method: 'Target.targetCreated',
                  params: {
                    targetInfo: {
                      ...target.targetInfo,
                      attached: true,
                    },
                  },
                } satisfies CDPEventFor<'Target.targetCreated'>
                if (!target.targetInfo.url) {
                  logger?.error(
                    pc.red('[Server] WARNING: Target.targetCreated sent with empty URL!'),
                    JSON.stringify(targetCreatedPayload),
                  )
                }
                logger?.log(
                  pc.magenta('[Server] Target.targetCreated full payload:'),
                  JSON.stringify(targetCreatedPayload),
                )
                sendToPlaywright({
                  message: targetCreatedPayload,
                  clientId,
                  source: 'server',
                })
              }
            }

            if (method === 'Target.attachToTarget') {
              const attachResponse = result as Protocol.Target.AttachToTargetResponse | undefined
              const attachRequestParams = params as Protocol.Target.AttachToTargetRequest | undefined
              if (attachResponse?.sessionId) {
                const freshExt3 = store.getState().extensions.get(extensionConn.id)
                const freshTargets3 = freshExt3?.connectedTargets || new Map()
                const target = Array.from(freshTargets3.values()).find((t) => {
                  return t.targetId === attachRequestParams?.targetId
                })
                if (target) {
                  const attachedPayload = {
                    method: 'Target.attachedToTarget',
                    params: {
                      sessionId: attachResponse.sessionId,
                      targetInfo: {
                        ...target.targetInfo,
                        attached: true,
                      },
                      waitingForDebugger: false,
                    },
                  } satisfies CDPEventFor<'Target.attachedToTarget'>
                  if (!target.targetInfo.url) {
                    logger?.error(
                      pc.red('[Server] WARNING: Target.attachedToTarget (from attachToTarget) sent with empty URL!'),
                      JSON.stringify(attachedPayload),
                    )
                  }
                  logger?.log(
                    pc.magenta('[Server] Target.attachedToTarget (from attachToTarget) payload:'),
                    JSON.stringify(attachedPayload),
                  )
                  sendToPlaywright({
                    message: attachedPayload,
                    clientId,
                    source: 'server',
                  })
                }
              }
            }

            const response: CDPResponseBase = { id, sessionId, result }
            sendToPlaywright({ message: response, clientId })
            emitter.emit('cdp:response', { clientId, response, command: message })
          } catch (e) {
            logger?.error('Error handling CDP command:', method, params, e)
            const errorResponse: CDPResponseBase = {
              id,
              sessionId,
              error: { message: (e as Error).message },
            }
            sendToPlaywright({ message: errorResponse, clientId })
            emitter.emit('cdp:response', { clientId, response: errorResponse, command: message })
          }
        },

        onClose() {
          store.setState((s) => relayState.removePlaywrightClient(s, { clientId }))
          logger?.log(pc.yellow(`Playwright client disconnected: ${clientId} (${store.getState().playwrightClients.size} remaining)`))
        },

        onError(event) {
          logger?.error(`Playwright WebSocket error [${clientId}]:`, event)
        },
      }
    }),
  )

  const getExtensionInfoFromRequest = (c: {
    req: { query: (name: string) => string | undefined }
  }): relayState.ExtensionInfo => {
    const browser = c.req.query('browser')
    const installId = c.req.query('installId')
    const version = c.req.query('v')
    return {
      browser: browser || undefined,
      installId: installId || undefined,
      version: version || undefined,
    }
  }

  app.get(
    '/extension',
    (c, next) => {
      // 1. Host Validation: The extension endpoint must ONLY be accessed from localhost.
      // This prevents attackers on the network from hijacking the browser session
      // even if the server is exposed via 0.0.0.0.
      const info = getConnInfo(c)
      const remoteAddress = info.remote.address
      const isLocalhost = remoteAddress === '127.0.0.1' || remoteAddress === '::1'

      if (!isLocalhost) {
        logger?.log(pc.red(`Rejecting /extension WebSocket from remote IP: ${remoteAddress}`))
        return c.text('Forbidden - Extension must be local', 403)
      }

      // 2. Origin Validation: Prevent browser-based attacks (CSRF).
      // Browsers cannot spoof the Origin header, so this ensures the connection
      // is coming from our specific Chrome Extension, not a malicious website.
      const origin = c.req.header('origin')
      if (!isOurExtensionOrigin(origin)) {
        logger?.log(pc.red(`Rejecting /extension WebSocket from invalid origin: ${origin || 'none'}`))
        return c.text('Forbidden', 403)
      }

      return next()
    },
    upgradeWebSocket((c) => {
      const incomingExtensionInfo = getExtensionInfoFromRequest(c)
      const connectionId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      return {
        onOpen(_event, ws) {
          const stableKey = buildStableExtensionKey(incomingExtensionInfo, connectionId)

          // Check for existing connection with same stableKey and close it
          const existingExt = relayState.findExtensionByStableKey(store.getState(), stableKey)
          if (existingExt && existingExt.id !== connectionId) {
            logger?.log(pc.yellow(`Replacing extension connection for ${stableKey} (${existingExt.id} -> ${connectionId})`))
            if (existingExt.ws) {
              existingExt.ws.close(4001, 'Extension Replaced')
            }
          }

          // State transition: add extension with ws handle included.
          // Existing same-stableKey entry stays until old socket onClose.
          store.setState((s) => {
            return relayState.addExtension(s, { id: connectionId, info: incomingExtensionInfo, stableKey, ws })
          })

          startExtensionPing(connectionId)
          logger?.log(`Extension connected (${connectionId})`)
        },

        async onMessage(event, ws) {
          const ext = store.getState().extensions.get(connectionId)
          if (!ext) {
            ws.close(1000, 'Extension not registered')
            return
          }

          let message: ExtensionMessage

          try {
            message = JSON.parse(event.data.toString())
          } catch {
            ws.close(1000, 'Invalid JSON')
            return
          }

          if (message.method === 'tabCaptureOffer') {
            const { captureId, tabId, title, offerSdp, cropRect } = message.params
            if (typeof captureId === 'string' && /^[a-zA-Z0-9_-]{16,80}$/.test(captureId)
              && typeof tabId === 'number' && Number.isSafeInteger(tabId) && tabId > 0
              && typeof offerSdp === 'string' && offerSdp.length > 20 && offerSdp.length <= 200_000) {
              tabCaptures.set(captureId, {
                extensionId: connectionId, captureId, tabId,
                title: typeof title === 'string' ? title.slice(0, 200) : 'Shared Chrome tab',
                offerSdp, createdAt: Date.now(),
                ...(cropRect && typeof cropRect === 'object' ? { cropRect } : {}),
              })
              emitter.emit('tab-capture:changed')
            }
            return
          }
          if (message.method === 'tabCaptureStopped') {
            const captureId = message.params.captureId
            if (tabCaptures.get(captureId)?.extensionId === connectionId) {
              tabCaptures.delete(captureId)
              emitter.emit('tab-capture:changed')
            }
            return
          }

          if (message.id !== undefined) {
            const pending = (() => {
              let pendingRequest: relayState.ExtensionPendingRequest | null = null

              store.setState((s) => {
                const extensionEntry = s.extensions.get(connectionId)
                if (!extensionEntry) {
                  return s
                }

                const nextPendingRequest = extensionEntry.pendingRequests.get(message.id)
                if (!nextPendingRequest) {
                  return s
                }

                pendingRequest = nextPendingRequest
                return relayState.removeExtensionPendingRequest(s, {
                  extensionId: connectionId,
                  requestId: message.id,
                })
              })

              return pendingRequest
            })() as relayState.ExtensionPendingRequest | null

            if (!pending) {
              logger?.log('Unexpected response with id:', message.id)
              return
            }

            if (message.error) {
              pending.reject(new Error(message.error))
            } else {
              pending.resolve(message.result)
            }
          } else if (message.method === 'pong') {
            // Keep-alive response, nothing to do
          } else if (message.method === 'log') {
            const { level, args } = message.params
            const logFn = (logger as Record<string, unknown>)?.[level] as ((...args: unknown[]) => void) | undefined
            const logFunc = logFn || logger?.log
            const prefix = pc.yellow(`[Extension] [${level.toUpperCase()}]`)
            logFunc?.(prefix, ...args)
          } else {
            const extensionEvent = message as ExtensionEventMessage

            if (extensionEvent.method !== 'forwardCDPEvent') {
              return
            }

            const { method, params, sessionId } = extensionEvent.params

            logCdpJson({
              timestamp: new Date().toISOString(),
              direction: 'from-extension',
              message: { method, params, sessionId },
            })

            logCdpMessage({
              direction: 'from-extension',
              method,
              sessionId,
              params,
            })

            const cdpEvent: CDPEventBase = { method, sessionId, params }
            maybeResolveRuntimeEnableWaiters(cdpEvent)
            emitter.emit('cdp:event', { event: cdpEvent, sessionId })

            maybeEmitBrowserDownloadCompatEvent({ method, params, extensionId: connectionId })

            if (method === 'Target.attachedToTarget') {
              const targetParams = params as Protocol.Target.AttachedToTargetEvent
              const incomingSessionId = sessionId
              const iframeParentFrameId = targetParams.targetInfo.parentFrameId
              // Read current extension state for iframe parent lookup
              const currentExtState = store.getState().extensions.get(connectionId)
              const iframeOwnerSessionId =
                targetParams.targetInfo.type === 'iframe' && iframeParentFrameId && currentExtState
                  ? getPageTargetForFrameId({ extensionState: currentExtState, frameId: iframeParentFrameId })?.sessionId
                  : undefined

              const restrictedTarget = isRestrictedTarget(targetParams.targetInfo)
              const visibleTarget = !restrictedTarget && isTargetAllowedByPolicy(
                targetParams.targetInfo,
                currentExtState?.stableKey ?? connectionId,
              )

              // Keep policy-blocked page targets in relay state so they can become visible
              // again if the user loosens the policy or the page navigates back into scope.
              if (restrictedTarget || !visibleTarget) {
                if (targetParams.waitingForDebugger && targetParams.sessionId) {
                  void sendToExtension({
                    extensionId: connectionId,
                    method: 'forwardCDPCommand',
                    params: {
                      sessionId: targetParams.sessionId,
                      method: 'Runtime.runIfWaitingForDebugger',
                      params: {},
                      source: 'server',
                    },
                  }).catch((error) => {
                    const msg = error instanceof Error ? error.message : String(error)
                    logger?.log(pc.yellow('[Server] Failed to resume restricted target:'), msg)
                  })
                }
                logger?.log(
                  pc.gray(
                    `[Server] Ignoring unavailable target: ${targetParams.targetInfo.type} (${targetParams.targetInfo.url})`,
                  ),
                )
                if (!restrictedTarget) {
                  store.setState((s) =>
                    relayState.addTarget(s, {
                      extensionId: connectionId,
                      sessionId: targetParams.sessionId,
                      targetId: targetParams.targetInfo.targetId,
                      targetInfo: targetParams.targetInfo,
                      shareSource: (targetParams.targetInfo as Protocol.Target.TargetInfo & {
                        interpreterShareSource?: relayState.ConnectedTarget['shareSource']
                      }).interpreterShareSource,
                    }),
                  )
                }
                return
              }

              if (!targetParams.targetInfo.url) {
                logger?.error(
                  pc.red('[Extension] WARNING: Target.attachedToTarget received with empty URL!'),
                  JSON.stringify({ method, params: targetParams, sessionId }),
                )
              }
              logger?.log(
                pc.yellow('[Extension] Target.attachedToTarget full payload:'),
                JSON.stringify({ method, params: targetParams, sessionId }),
              )

              // Check if we already sent this target to clients (e.g., from Target.setAutoAttach response)
              const alreadyConnected = currentExtState?.connectedTargets.has(targetParams.sessionId) ?? false

              // State transition: add/update target
              store.setState((s) =>
                relayState.addTarget(s, {
                  extensionId: connectionId,
                  sessionId: targetParams.sessionId,
                  targetId: targetParams.targetInfo.targetId,
                  targetInfo: targetParams.targetInfo,
                  shareSource: (targetParams.targetInfo as Protocol.Target.TargetInfo & {
                    interpreterShareSource?: relayState.ConnectedTarget['shareSource']
                  }).interpreterShareSource,
                }),
              )

              const cachedDownloadBehavior = extensionDownloadBehavior.get(connectionId)
              if (cachedDownloadBehavior && targetParams.targetInfo.type === 'page') {
                void applyDownloadBehaviorToTargets({
                  extensionId: connectionId,
                  behavior: cachedDownloadBehavior,
                  targetSessionIds: [targetParams.sessionId],
                })
              }

              // Only forward to Playwright if this is a new target to avoid duplicates
              if (!alreadyConnected) {
                sendToPlaywright({
                  message: {
                    // Iframe targets must be routed to the parent page sessionId so Playwright attaches them under the right page.
                    // - iframeOwnerSessionId: derived parent session via parentFrameId -> page sessionId (frameId tracking).
                    // - incomingSessionId: extension event sessionId for the parent tab.
                    // The frameId mapping is racy: Target.attachedToTarget can arrive before Page.frameAttached/Page.frameNavigated populate frameIds.
                    // When iframeOwnerSessionId is missing we must fall back to incomingSessionId, otherwise Playwright receives the attach on the root
                    // session, detaches it, and the iframe stays paused (waitingForDebugger) which can hang navigations.
                    sessionId: iframeOwnerSessionId ?? incomingSessionId,
                    method: 'Target.attachedToTarget',
                    params: targetParams,
                  } as CDPEventBase,
                  source: 'extension',
                  extensionId: connectionId,
                })
              }
            } else if (method === 'Target.detachedFromTarget') {
              const detachParams = params as Protocol.Target.DetachedFromTargetEvent
              store.setState((s) =>
                relayState.removeTarget(s, { extensionId: connectionId, sessionId: detachParams.sessionId }),
              )

              sendToPlaywright({
                message: {
                  method: 'Target.detachedFromTarget',
                  params: detachParams,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            } else if (method === 'Target.targetCrashed') {
              const crashParams = params as Protocol.Target.TargetCrashedEvent
              store.setState((s) =>
                relayState.removeTargetByCrash(s, { extensionId: connectionId, targetId: crashParams.targetId }),
              )
              logger?.log(pc.red('[Server] Target crashed, removing:'), crashParams.targetId)

              sendToPlaywright({
                message: {
                  method: 'Target.targetCrashed',
                  params: crashParams,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            } else if (method === 'Target.targetInfoChanged') {
              const infoParams = params as Protocol.Target.TargetInfoChangedEvent
              store.setState((s) =>
                relayState.updateTargetInfo(s, { extensionId: connectionId, targetInfo: infoParams.targetInfo }),
              )

              sendToPlaywright({
                message: {
                  method: 'Target.targetInfoChanged',
                  params: infoParams,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            } else if (method === 'Page.frameAttached') {
              const frameParams = params as Protocol.Page.FrameAttachedEvent
              if (sessionId) {
                store.setState((s) =>
                  relayState.addFrameId(s, { extensionId: connectionId, sessionId, frameId: frameParams.frameId }),
                )
              }

              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            } else if (method === 'Page.frameDetached') {
              const frameParams = params as Protocol.Page.FrameDetachedEvent
              store.setState((s) =>
                relayState.removeFrameId(s, { extensionId: connectionId, frameId: frameParams.frameId }),
              )

              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            } else if (method === 'Page.frameNavigated') {
              const frameParams = params as Protocol.Page.FrameNavigatedEvent
              if (sessionId) {
                store.setState((s) =>
                  relayState.addFrameId(s, { extensionId: connectionId, sessionId, frameId: frameParams.frame.id }),
                )
              }
              if (!frameParams.frame.parentId && sessionId) {
                store.setState((s) =>
                  relayState.updateTargetUrl(s, {
                    extensionId: connectionId,
                    sessionId,
                    url: frameParams.frame.url,
                    title: frameParams.frame.name || undefined,
                  }),
                )
                logger?.log(
                  pc.magenta('[Server] Updated target URL from Page.frameNavigated:'),
                  frameParams.frame.url,
                )
              }

              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            } else if (method === 'Page.navigatedWithinDocument') {
              const navParams = params as Protocol.Page.NavigatedWithinDocumentEvent
              if (sessionId) {
                store.setState((s) =>
                  relayState.updateTargetUrl(s, { extensionId: connectionId, sessionId, url: navParams.url }),
                )
                logger?.log(
                  pc.magenta('[Server] Updated target URL from Page.navigatedWithinDocument:'),
                  navParams.url,
                )
              }

              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            } else {
              sendToPlaywright({
                message: {
                  sessionId,
                  method,
                  params,
                } as CDPEventBase,
                source: 'extension',
                extensionId: connectionId,
              })
            }
          }
        },

        onClose(event) {
          for (const [id, capture] of tabCaptures) {
            if (capture.extensionId === connectionId) tabCaptures.delete(id)
          }
          emitter.emit('tab-capture:changed')
          logger?.log(`Extension disconnected: code=${event.code} reason=${event.reason || 'none'} (${connectionId})`)

          // Reject all pending I/O requests (state cleanup happens in removeExtension below)
          const closingExt = store.getState().extensions.get(connectionId)
          if (closingExt) {
            stopExtensionPing(connectionId)
            for (const pending of closingExt.pendingRequests.values()) {
              pending.reject(new Error('Extension connection closed'))
            }
          }

          const currentRelayState = store.getState()
          const closingExtension = currentRelayState.extensions.get(connectionId)
          const successorCandidates = closingExtension
            ? Array.from(currentRelayState.extensions.values())
                .reverse()
                .filter((ext) => {
                  return ext.id !== connectionId && ext.stableKey === closingExtension.stableKey && Boolean(ext.ws)
                })
            : []
          const successorExtension = closingExtension
            ? successorCandidates[0]
            : undefined

          if (successorExtension) {
            logger?.log(
              pc.yellow(
                `Rebinding clients from ${connectionId} to ${successorExtension.id} (stableKey: ${successorExtension.stableKey})`,
              ),
            )
            store.setState((s) => {
              return relayState.rebindClientsToExtension(s, {
                fromExtensionId: connectionId,
                toExtensionId: successorExtension.id,
              })
            })
          }

          // Close playwright clients bound to this extension when no successor exists.
          if (!successorExtension) {
            const { playwrightClients } = store.getState()
            for (const client of playwrightClients.values()) {
              if (client.extensionId === connectionId) {
                client.ws.close(1000, 'Extension disconnected')
              }
            }
          }

          // State transition: remove extension + its bound clients atomically
          store.setState((s) => relayState.removeExtension(s, { extensionId: connectionId }))
        },

        onError(event) {
          logger?.error('Extension WebSocket error:', event)
        },
      }
    }),
  )

  if (enableCliRoutes) {
    // ============================================================================
    // CLI Execute Endpoints - For stateful code execution via CLI
    // ============================================================================

    // Session counter for suggesting next session number
    let nextSessionNumber = 1

    // Lazy-load ExecutorManager to avoid circular imports and only when needed
    let executorManager: import('./executor.js').ExecutorManager | null = null

    const getExecutorManager = async () => {
      if (!executorManager) {
        const { ExecutorManager } = await import('./executor.js')
        // Pass config instead of URL so executor can generate unique client IDs for each connection
        executorManager = new ExecutorManager({
          cdpConfig: { host: '127.0.0.1', port },
          logger: logger || { log: console.error, error: console.error },
        })
      }
      return executorManager
    }

    // ============================================================================
    // Security middleware for privileged HTTP routes (/cli/*)
    //
    // CORS alone does NOT prevent cross-origin POST attacks. Browsers skip the
    // preflight for "simple" requests (POST + Content-Type: text/plain), so a
    // malicious website can fire-and-forget a POST to localhost:19988/cli/execute
    // and the code executes before CORS even enters the picture.
    //
    // Two layers of defense:
    // 1. Sec-Fetch-Site: browsers set this forbidden header on every request.
    //    If present and not "same-origin"/"none", it's a cross-origin browser
    //    request → reject. Node.js clients don't send it → unaffected.
    // 2. Content-Type must be application/json on POST. This forces a CORS
    //    preflight as a fallback, which our CORS policy already blocks.
    // 3. When token mode is enabled (remote access), require the token.
    // ============================================================================
    const privilegedRouteMiddleware = async (
      c: Parameters<Parameters<typeof app.use>[1]>[0],
      next: () => Promise<void>,
    ) => {
      // Block cross-origin browser requests via Sec-Fetch-Site header.
      // Browsers always set this forbidden header; it cannot be spoofed.
      // Non-browser clients (Node.js, curl, MCP) don't send it.
      const secFetchSite = c.req.header('sec-fetch-site')
      if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        logger?.log(pc.red(`Rejecting ${c.req.path}: cross-origin browser request (Sec-Fetch-Site: ${secFetchSite})`))
        return c.text('Forbidden - Cross-origin requests not allowed', 403)
      }

      // Require application/json on POST to force CORS preflight as backup defense.
      // Compare exact media type so `text/plain;x=application/json` (which skips preflight) is rejected.
      if (c.req.method === 'POST') {
        const contentType = c.req.header('content-type') || ''
        if (contentType.split(';')[0].trim().toLowerCase() !== 'application/json') {
          logger?.log(pc.red(`Rejecting ${c.req.path}: Content-Type must be application/json, got: ${contentType}`))
          return c.text('Content-Type must be application/json', 415)
        }
      }

      // When token mode is enabled (remote/serve mode), require authentication.
      if (token && !hasValidToken(c)) {
        logger?.log(pc.red(`Rejecting ${c.req.path}: invalid or missing token`))
        return c.text('Unauthorized', 401)
      }

      return next()
    }

    app.use('/cli/*', privilegedRouteMiddleware)

    app.post('/cli/execute', async (c) => {
      try {
        const body = (await c.req.json()) as { sessionId: string | number; code: string; timeout?: number }
        const sessionId = normalizeSessionId(body.sessionId)
        const { code, timeout = 10000 } = body

        if (!sessionId || !code) {
          return c.json({ error: 'sessionId and code are required' }, 400)
        }

        const manager = await getExecutorManager()
        const existingExecutor = manager.getSession(sessionId)
        if (!existingExecutor) {
          return c.json(
            { text: `Session ${sessionId} not found. Run 'playwriter session new' first.`, images: [], screenshots: [], isError: true },
            404,
          )
        }
        const result = await existingExecutor.execute(code, timeout)

        return c.json(result)
      } catch (error: any) {
        logger?.error('Execute endpoint error:', error)
        return c.json({ text: `Server error: ${error.message}`, images: [], screenshots: [], isError: true }, 500)
      }
    })

    app.post('/cli/reset', async (c) => {
      try {
        const body = (await c.req.json()) as { sessionId: string | number }
        const sessionId = normalizeSessionId(body.sessionId)

        if (!sessionId) {
          return c.json({ error: 'sessionId is required' }, 400)
        }

        const manager = await getExecutorManager()
        const existingExecutor = manager.getSession(sessionId)
        if (!existingExecutor) {
          return c.json({ error: `Session ${sessionId} not found. Run 'playwriter session new' first.` }, 404)
        }
        const { page, context } = await existingExecutor.reset()

        return c.json({
          success: true,
          pageUrl: page.url(),
          pagesCount: context.pages().length,
        })
      } catch (error: any) {
        logger?.error('Reset endpoint error:', error)
        return c.json({ error: error.message }, 500)
      }
    })

    app.get('/cli/sessions', async (c) => {
      const manager = await getExecutorManager()
      return c.json({ sessions: manager.listSessions() })
    })

    app.get('/cli/session/suggest', (c) => {
      return c.json({ next: nextSessionNumber })
    })

    app.post('/cli/session/new', async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as {
        extensionId?: string | null
        cwd?: string
        /** Direct CDP WebSocket URL — bypasses extension, connects straight to Chrome */
        cdpEndpoint?: string
        /** Browser name from discovery (e.g. "Chrome", "Brave") */
        browser?: string
        /** Profile info from discovery */
        profiles?: Array<{ name: string; email: string }>
      }
      const sessionId = String(nextSessionNumber++)
      const cwd = body.cwd

      // Direct CDP mode: skip extension lookup, pass direct WebSocket URL to executor
      if (body.cdpEndpoint) {
        if (!body.cdpEndpoint.startsWith('ws://') && !body.cdpEndpoint.startsWith('wss://')) {
          return c.json({ error: `Invalid cdpEndpoint: must start with ws:// or wss:// (got: ${body.cdpEndpoint})` }, 400)
        }
        // Use first profile from discovery for session metadata (if available)
        const firstProfile = body.profiles?.[0]
        const manager = await getExecutorManager()
        const executor = manager.getExecutor({
          sessionId,
          cwd,
          cdpConfig: { directCdpUrl: appendSessionToWsUrl(body.cdpEndpoint, sessionId) },
          sessionMetadata: {
            extensionId: null,
            browser: body.browser || null,
            profile: firstProfile ? { email: firstProfile.email, id: firstProfile.name } : null,
          },
        })
        const metadata = executor.getSessionMetadata()
        return c.json({
          id: sessionId,
          mode: 'direct' as const,
          extensionId: metadata.extensionId,
          browser: metadata.browser,
          profile: metadata.profile,
        })
      }

      // Extension mode (existing behavior)
      const extensionId = body.extensionId || null
      const allowDefault = !extensionId && store.getState().extensions.size === 1
      const conn = getExtensionConnection(extensionId, { allowFallback: allowDefault })
      if (!conn) {
        const error = extensionId
          ? `Extension not connected: ${extensionId}`
          : 'Multiple extensions connected. Specify extensionId.'
        return c.json({ error }, 404)
      }
      const manager = await getExecutorManager()
      const executor = manager.getExecutor({
        sessionId,
        cwd,
        sessionMetadata: {
          extensionId: conn.stableKey,
          browser: conn.info.browser || null,
          profile: null,
        },
      })
      const metadata = executor.getSessionMetadata()
      return c.json({
        id: sessionId,
        mode: 'extension' as const,
        extensionId: metadata.extensionId,
        browser: metadata.browser,
        profile: metadata.profile,
      })
    })

    app.get('/cli/session/:id', async (c) => {
      const sessionId = c.req.param('id')
      const manager = await getExecutorManager()
      const executor = manager.getSession(sessionId)
      if (!executor) {
        return c.json({ error: 'not found' }, 404)
      }
      return c.json(executor.getSessionInfo({ id: sessionId }))
    })

    app.post('/cli/session/delete', async (c) => {
      try {
        const body = (await c.req.json()) as { sessionId: string | number }
        const sessionId = normalizeSessionId(body.sessionId)

        if (!sessionId) {
          return c.json({ error: 'sessionId is required' }, 400)
        }

        const manager = await getExecutorManager()
        const deleted = manager.deleteExecutor(sessionId)

        if (!deleted) {
          return c.json({ error: `Session ${sessionId} not found` }, 404)
        }
        return c.json({ success: true })
      } catch (error: any) {
        logger?.error('Delete session endpoint error:', error)
        return c.json({ error: error.message }, 500)
      }
    })
  }

  const server = serve({ fetch: app.fetch, port, hostname: host })
  injectWebSocket(server)

  const wsHost = `ws://${host}:${port}`
  const cdpEndpoint = `${wsHost}/cdp`
  const extensionEndpoint = `${wsHost}/extension`

  logger?.log('CDP relay server started')
  logger?.log('Host:', host)
  logger?.log('Port:', port)
  logger?.log('Extension endpoint:', extensionEndpoint)
  logger?.log('CDP endpoint:', cdpEndpoint)

  const serializeWebClip = (clip: ActiveWebClip): WebClipInfo => ({
    clipId: clip.clipId,
    extensionId: clip.extensionId,
    chromeTabId: clip.chromeTabId,
    sessionId: clip.sessionId,
    url: clip.url,
    title: clip.title,
    selector: clip.selector,
    rect: clip.rect,
    viewport: clip.viewport,
    transport: clip.transport,
    captureId: clip.captureId,
    latestFrame: clip.latestFrame,
  })

  const webClipOpQueues = new Map<string, Promise<unknown>>()
  const runSerializedWebClipOp = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = webClipOpQueues.get(key) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(fn)
    webClipOpQueues.set(key, next)
    try {
      return await next
    } finally {
      if (webClipOpQueues.get(key) === next) {
        webClipOpQueues.delete(key)
      }
    }
  }

  const cleanupWebClipInternal = async (clipId: string, reason?: string): Promise<boolean> => {
    const clip = webClips.get(clipId)
    if (!clip) return false
    webClips.delete(clipId)
    if (clip.refreshTimer) clearInterval(clip.refreshTimer)
    if (clip.cdpHandler) emitter.off('cdp:event', clip.cdpHandler)
    for (const listener of Array.from(clip.listeners)) {
      try { listener({ type: 'stopped', reason }) } catch {}
    }
    clip.listeners.clear()
    if (clip.transport === 'screencast' && clip.sessionId) {
      const stillUsingSession = Array.from(webClips.values()).some(
        (other) => other.extensionId === clip.extensionId && other.sessionId === clip.sessionId && other.transport === 'screencast',
      )
      if (!stillUsingSession) {
        await sendToExtension({
          extensionId: clip.extensionId,
          method: 'forwardCDPCommand',
          params: { sessionId: clip.sessionId, method: 'Page.stopScreencast', source: 'playwriter' },
          timeout: 3_000,
        }).catch(() => {})
      }
    }
    return true
  }

  const cleanupWebClip = async (clipId: string, reason?: string): Promise<boolean> => {
    const clip = webClips.get(clipId)
    if (!clip) return false
    return await runSerializedWebClipOp(`${clip.extensionId}:${clip.chromeTabId}`, () =>
      cleanupWebClipInternal(clipId, reason),
    )
  }

  return {
    listTabCaptures() {
      return currentTabCaptures().map(({ captureId, tabId, title, offerSdp, createdAt, cropRect }) => ({
        captureId, tabId, title, offerSdp, createdAt, ...(cropRect ? { cropRect } : {}),
      }))
    },
    answerTabCapture(captureId, answerSdp) {
      if (typeof answerSdp !== 'string' || answerSdp.length < 20 || answerSdp.length > 200_000) return false
      const capture = currentTabCaptures().find((entry) => entry.captureId === captureId)
      const extension = capture && store.getState().extensions.get(capture.extensionId)
      if (!extension?.ws) return false
      extension.ws.send(JSON.stringify({ method: 'tabCaptureAnswer', params: { captureId, answerSdp } }))
      return true
    },
    stopTabCapture(captureId) {
      const capture = tabCaptures.get(captureId)
      if (!capture) return false
      tabCaptures.delete(captureId)
      const extension = store.getState().extensions.get(capture.extensionId)
      extension?.ws?.send(JSON.stringify({ method: 'tabCaptureStop', params: { captureId } }))
      emitter.emit('tab-capture:changed')
      return true
    },
    async startWebClip(options) {
      const extension = getExtensionConnection(options.extensionId, { allowFallback: !options.extensionId })
      if (!extension) {
        throw new Error('Chrome extension is not connected')
      }
      const inventory = await getBrowserTabInventory(extension.id)
      const allTabs = inventory.windows.flatMap((w) => w.tabs.map((t) => ({ win: w, tab: t })))
      let matched = options.chromeTabId
        ? allTabs.find((entry) => entry.tab.chromeTabId === options.chromeTabId)?.tab
        : undefined
      if (!matched && options.url) {
        matched =
          allTabs.find((entry) => entry.tab.url === options.url)?.tab ??
          allTabs.find((entry) => entry.tab.url.startsWith(options.url!))?.tab
      }
      if (!matched && !options.url) {
        const focusedWin = inventory.windows.find((w) => w.focused) ?? inventory.windows[0]
        matched = focusedWin?.tabs.find((t) => t.active) ?? focusedWin?.tabs[0] ?? allTabs[0]?.tab
      }

      if (!matched && options.url) {
        assertAllowedUrlForPolicy({
          attemptedUrl: options.url,
          action: 'open',
          policyProfileId: extension.stableKey,
          permissionKind: 'write',
        })
        await sendToExtension({
          extensionId: extension.id,
          method: 'forwardCDPCommand',
          params: { method: 'Target.createTarget', params: { url: options.url }, source: 'playwriter' },
          timeout: 10_000,
        })
        await new Promise((r) => setTimeout(r, 900))
        const updated = await getBrowserTabInventory(extension.id)
        const updatedTabs = updated.windows.flatMap((w) => w.tabs)
        matched = updatedTabs.find((t) => t.url === options.url || t.url.startsWith(options.url!)) ?? updatedTabs[updatedTabs.length - 1]
      }

      if (!matched) {
        throw new Error('Matching Chrome tab not found')
      }
      assertAllowedUrlForPolicy({
        attemptedUrl: matched.url || options.url || 'this page',
        action: 'use',
        currentUrl: matched.url,
        policyProfileId: extension.stableKey,
        permissionKind: 'read',
      })

      const chromeTabId = matched.chromeTabId
      return await runSerializedWebClipOp(`${extension.id}:${chromeTabId}`, async () => {
        for (const [existingId, existingClip] of Array.from(webClips.entries())) {
          if (existingClip.extensionId === extension.id && existingClip.chromeTabId === chromeTabId) {
            await cleanupWebClipInternal(existingId, 'replaced')
          }
        }

        let sessionId = matched.sessionId
        const existingCapture = currentTabCaptures().find(
          (cap) => cap.extensionId === extension.id && cap.tabId === chromeTabId,
        )
        if (!sessionId && !existingCapture) {
          const claimed = await sendToExtension({
            extensionId: extension.id,
            method: 'claimBrowserTab',
            params: { chromeTabId },
            timeout: 10_000,
          }) as { success?: boolean; sessionId?: string; error?: string }
          if (claimed.success !== true || !claimed.sessionId) {
            throw new Error(claimed.error || 'Unable to claim Chrome tab for live region capture')
          }
          sessionId = claimed.sessionId
        }

        let rect: WebClipRect | null = options.rect ?? null
        let viewport: WebClipViewport = { width: 1280, height: 800, scrollX: 0, scrollY: 0, devicePixelRatio: 1 }
        let resolvedUrl = matched.url
        let resolvedTitle = matched.title || 'Chrome WebClip'
        try {
          const regionRes = await sendToExtension({
            extensionId: extension.id,
            method: 'getPageRegionRect',
            params: { chromeTabId, selector: options.selector, scrollIntoView: Boolean(options.selector) },
            timeout: 5_000,
          }) as {
            success?: boolean
            rect?: WebClipRect | null
            viewport?: WebClipViewport
            url?: string
            title?: string
          }
          if (regionRes.viewport) viewport = regionRes.viewport
          if (regionRes.url) resolvedUrl = regionRes.url
          if (regionRes.title) resolvedTitle = regionRes.title
          if (!rect && regionRes.rect) rect = regionRes.rect
        } catch {
          // Use fallback viewport/rect if scripting fails transiently.
        }

        const clipId = `webclip_${crypto.randomUUID()}`
        const clip: ActiveWebClip = {
          clipId,
          extensionId: extension.id,
          chromeTabId,
          sessionId,
          url: resolvedUrl,
          title: resolvedTitle,
          selector: options.selector,
          rect,
          viewport,
          transport: existingCapture ? 'webrtc' : 'screencast',
          captureId: existingCapture?.captureId,
          listeners: new Set(),
        }
        webClips.set(clipId, clip)

        if (clip.transport === 'screencast' && sessionId) {
          const onCdpEvent = ({ event, sessionId: eventSessionId }: { event: CDPEventBase; sessionId?: string }) => {
            if (event.method !== 'Page.screencastFrame' || eventSessionId !== sessionId) return
            const frame = event.params as {
              data?: string
              sessionId?: number
              metadata?: { timestamp?: number; deviceWidth?: number; deviceHeight?: number; scrollOffsetX?: number; scrollOffsetY?: number; pageScaleFactor?: number }
            } | undefined
            if (!frame?.data) return
            if (typeof frame.sessionId === 'number') {
              void sendToExtension({
                extensionId: extension.id,
                method: 'forwardCDPCommand',
                params: {
                  sessionId,
                  method: 'Page.screencastFrameAck',
                  params: { sessionId: frame.sessionId },
                  source: 'playwriter',
                },
                timeout: 2_000,
              }).catch(() => {})
            }
            const dataUrl = `data:image/jpeg;base64,${frame.data}`
            const ts = frame.metadata?.timestamp ? frame.metadata.timestamp * 1000 : Date.now()
            if (frame.metadata?.deviceWidth && frame.metadata?.deviceHeight) {
              clip.viewport = {
                ...clip.viewport,
                width: frame.metadata.deviceWidth,
                height: frame.metadata.deviceHeight,
                scrollX: frame.metadata.scrollOffsetX ?? clip.viewport.scrollX,
                scrollY: frame.metadata.scrollOffsetY ?? clip.viewport.scrollY,
              }
            }
            clip.latestFrame = { dataUrl, timestamp: ts, rect: clip.rect, viewport: clip.viewport }
            for (const listener of Array.from(clip.listeners)) {
              try { listener({ type: 'frame', ...clip.latestFrame }) } catch {}
            }
          }
          clip.cdpHandler = onCdpEvent
          emitter.on('cdp:event', onCdpEvent)

          const stopScreencastCommand = () => sendToExtension({
            extensionId: extension.id,
            method: 'forwardCDPCommand',
            params: { sessionId, method: 'Page.stopScreencast', source: 'playwriter' },
            timeout: 2_000,
          }).catch(() => {})

          const startScreencastCommand = () => sendToExtension({
            extensionId: extension.id,
            method: 'forwardCDPCommand',
            params: {
              sessionId,
              method: 'Page.startScreencast',
              params: {
                format: 'jpeg',
                quality: options.quality ?? 85,
                maxWidth: options.maxWidth ?? 1600,
                maxHeight: options.maxHeight ?? 1200,
                everyNthFrame: 1,
              },
              source: 'playwriter',
            },
            timeout: 5_000,
          })

          await stopScreencastCommand()
          try {
            await startScreencastCommand()
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error)
            if (!/already active/i.test(msg)) {
              throw error
            }
            await new Promise((resolve) => setTimeout(resolve, 100))
            await stopScreencastCommand()
            await startScreencastCommand()
          }

          try {
            const shot = await sendToExtension({
              extensionId: extension.id,
              method: 'forwardCDPCommand',
              params: {
                sessionId,
                method: 'Page.captureScreenshot',
                params: { format: 'jpeg', quality: options.quality ?? 85 },
                source: 'playwriter',
              },
              timeout: 2_500,
            }) as { data?: string } | undefined
            if (shot?.data && !clip.latestFrame) {
              clip.latestFrame = {
                dataUrl: `data:image/jpeg;base64,${shot.data}`,
                timestamp: Date.now(),
                rect: clip.rect,
                viewport: clip.viewport,
              }
            }
          } catch {
            // Live screencast frames will still arrive once page paints.
          }
        }

        if (options.selector) {
          clip.refreshTimer = setInterval(async () => {
            if (!webClips.has(clipId) || clip.listeners.size === 0) return
            try {
              const regionRes = await sendToExtension({
                extensionId: extension.id,
                method: 'getPageRegionRect',
                params: { chromeTabId, selector: options.selector, scrollIntoView: false },
                timeout: 2_000,
              }) as { success?: boolean; rect?: WebClipRect | null; viewport?: WebClipViewport }
              if (regionRes.viewport) clip.viewport = regionRes.viewport
              if (regionRes.rect) clip.rect = regionRes.rect
              for (const listener of Array.from(clip.listeners)) {
                try { listener({ type: 'rect', rect: clip.rect, viewport: clip.viewport }) } catch {}
              }
            } catch {}
          }, 1_000)
          clip.refreshTimer.unref?.()
        }

        return serializeWebClip(clip)
      })
    },
    getWebClip(clipId) {
      const clip = webClips.get(clipId)
      return clip ? serializeWebClip(clip) : null
    },
    subscribeWebClip(clipId, listener) {
      const clip = webClips.get(clipId)
      if (!clip) {
        listener({ type: 'stopped', reason: 'not_found' })
        return () => {}
      }
      clip.listeners.add(listener)
      if (clip.latestFrame) {
        listener({ type: 'frame', ...clip.latestFrame })
      }
      return () => {
        clip.listeners.delete(listener)
      }
    },
    async dispatchWebClipInput(clipId, input) {
      const clip = webClips.get(clipId)
      if (!clip) throw new Error('WebClip not found')
      const extEntry = getExtensionConnection(clip.extensionId)
      if (!extEntry) throw new Error('Extension disconnected')
      let sessionId = clip.sessionId
      if (!sessionId) {
        const claimed = await sendToExtension({
          extensionId: clip.extensionId,
          method: 'claimBrowserTab',
          params: { chromeTabId: clip.chromeTabId },
          timeout: 10_000,
        }) as { success?: boolean; sessionId?: string }
        sessionId = claimed.sessionId
        clip.sessionId = sessionId
      }
      if (!sessionId) throw new Error('Tab session unavailable')
      assertAllowedUrlForPolicy({
        attemptedUrl: clip.url || 'this page',
        action: 'use',
        currentUrl: clip.url,
        policyProfileId: extEntry.stableKey,
        permissionKind: 'action',
      })
      const baseX = clip.rect?.x ?? 0
      const baseY = clip.rect?.y ?? 0
      const pageX = Math.round(baseX + input.x)
      const pageY = Math.round(baseY + input.y)
      if (input.type === 'click') {
        const button = input.button ?? 'left'
        for (const type of ['mousePressed', 'mouseReleased'] as const) {
          await sendToExtension({
            extensionId: clip.extensionId,
            method: 'forwardCDPCommand',
            params: {
              sessionId,
              method: 'Input.dispatchMouseEvent',
              params: { type, x: pageX, y: pageY, button, clickCount: 1 },
              source: 'playwriter',
            },
            timeout: 3_000,
          })
        }
      } else if (input.type === 'move') {
        await sendToExtension({
          extensionId: clip.extensionId,
          method: 'forwardCDPCommand',
          params: {
            sessionId,
            method: 'Input.dispatchMouseEvent',
            params: { type: 'mouseMoved', x: pageX, y: pageY },
            source: 'playwriter',
          },
          timeout: 3_000,
        })
      } else if (input.type === 'wheel') {
        await sendToExtension({
          extensionId: clip.extensionId,
          method: 'forwardCDPCommand',
          params: {
            sessionId,
            method: 'Input.dispatchMouseEvent',
            params: { type: 'mouseWheel', x: pageX, y: pageY, deltaX: input.deltaX ?? 0, deltaY: input.deltaY ?? 0 },
            source: 'playwriter',
          },
          timeout: 3_000,
        })
      }
    },
    stopWebClip(clipId) {
      return cleanupWebClip(clipId, 'stopped')
    },
    close() {
      for (const clipId of Array.from(webClips.keys())) {
        void cleanupWebClip(clipId, 'server_closed')
      }
      tabCaptures.clear()
      const { extensions, playwrightClients } = store.getState()

      for (const client of playwrightClients.values()) {
        client.ws.close(1000, 'Server stopped')
      }

      for (const ext of extensions.values()) {
        if (ext.pingInterval) {
          clearInterval(ext.pingInterval)
        }
        ext.ws?.close(1000, 'Server stopped')
      }

      // Reset store state
      store.setState({
        extensions: new Map(),
        playwrightClients: new Map(),
      })
      server.close()
      emitter.removeAllListeners()
    },
    on<K extends keyof RelayServerEvents>(event: K, listener: RelayServerEvents[K]) {
      emitter.on(event, listener as (...args: unknown[]) => void)
    },
    off<K extends keyof RelayServerEvents>(event: K, listener: RelayServerEvents[K]) {
      emitter.off(event, listener as (...args: unknown[]) => void)
    },
  }
}
