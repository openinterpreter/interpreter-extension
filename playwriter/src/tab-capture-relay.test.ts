import { afterEach, expect, it } from 'vitest'
import WebSocket from 'ws'
import { createServer } from 'node:net'
import { startPlayWriterCDPRelayServer, type RelayServer } from './cdp-relay.js'

async function unusedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

let relay: RelayServer | null = null
let socket: WebSocket | null = null
afterEach(() => {
  socket?.close()
  relay?.close()
  socket = null
  relay = null
})

it('accepts only extension-origin tab offers and relays answer and stop', async () => {
  const port = await unusedPort()
  relay = await startPlayWriterCDPRelayServer({
    port,
    host: '127.0.0.1',
    getAccessPolicy: () => ({
      permissions: {
        read: { mode: 'all', allowedPatterns: [] },
        write: { mode: 'all', allowedPatterns: [] },
        action: { mode: 'all', allowedPatterns: [] },
      },
    }),
  })
  socket = new WebSocket(`ws://127.0.0.1:${port}/extension?browser=Chrome&installId=test`, {
    origin: 'chrome-extension://pebbngnfojnignonigcnkdilknapkgid',
  })
  await new Promise<void>((resolve, reject) => {
    socket!.once('open', resolve)
    socket!.once('error', reject)
  })
  socket.send(JSON.stringify({ method: 'tabCaptureOffer', params: {
    captureId: 'capture_test_12345678', tabId: 42, title: 'Test tab', offerSdp: 'v=0\r\nmock-local-offer-1234567890',
  } }))
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(relay.listTabCaptures()).toMatchObject([{
    captureId: 'capture_test_12345678', tabId: 42, title: 'Test tab',
  }])
  const answer = new Promise<Record<string, unknown>>((resolve) => socket!.once('message', (data) => resolve(JSON.parse(String(data)))))
  expect(relay.answerTabCapture('capture_test_12345678', 'v=0\r\nmock-local-answer-1234567890')).toBe(true)
  expect(await answer).toMatchObject({ method: 'tabCaptureAnswer', params: { captureId: 'capture_test_12345678' } })
  const stop = new Promise<Record<string, unknown>>((resolve) => socket!.once('message', (data) => resolve(JSON.parse(String(data)))))
  expect(relay.stopTabCapture('capture_test_12345678')).toBe(true)
  expect(await stop).toMatchObject({ method: 'tabCaptureStop', params: { captureId: 'capture_test_12345678' } })
  expect(relay.listTabCaptures()).toEqual([])
})

it('starts a WebClip over CDP screencast, streams frames to subscribers, and dispatches cropped input', async () => {
  const port = await unusedPort()
  relay = await startPlayWriterCDPRelayServer({
    port,
    host: '127.0.0.1',
    getAccessPolicy: () => ({
      permissions: {
        read: { mode: 'all', allowedPatterns: [] },
        write: { mode: 'all', allowedPatterns: [] },
        action: { mode: 'all', allowedPatterns: [] },
      },
    }),
  })
  socket = new WebSocket(`ws://127.0.0.1:${port}/extension?browser=Chrome&installId=test`, {
    origin: 'chrome-extension://pebbngnfojnignonigcnkdilknapkgid',
  })
  await new Promise<void>((resolve, reject) => {
    socket!.once('open', resolve)
    socket!.once('error', reject)
  })

  socket.on('message', (raw) => {
    const msg = JSON.parse(String(raw))
    if (msg.method === 'listBrowserTabs') {
      socket!.send(JSON.stringify({
        id: msg.id,
        result: {
          windows: [{
            windowId: 1,
            focused: true,
            type: 'normal',
            state: 'normal',
            bounds: { left: 10, top: 20, width: 1200, height: 900 },
            tabs: [{
              chromeTabId: 77,
              windowId: 1,
              index: 0,
              active: true,
              highlighted: true,
              pinned: false,
              title: 'Live Tweet',
              url: 'https://example.com/tweet',
              status: 'complete',
              controlState: 'controllable',
              shared: true,
              sessionId: 'pw-tab-1',
            }],
          }],
        },
      }))
    } else if (msg.method === 'getPageRegionRect') {
      socket!.send(JSON.stringify({
        id: msg.id,
        result: {
          success: true,
          found: true,
          chromeTabId: 77,
          frameId: 0,
          rect: { x: 100, y: 150, width: 420, height: 240 },
          viewport: { width: 1200, height: 800, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
          url: 'https://example.com/tweet',
          title: 'Live Tweet',
        },
      }))
    } else if (msg.method === 'forwardCDPCommand') {
      if (msg.params?.method === 'Runtime.evaluate') {
        socket!.send(JSON.stringify({ id: msg.id, result: { result: { type: 'number', value: 42 } } }))
      } else if (msg.params?.method === 'Page.startScreencast') {
        socket!.send(JSON.stringify({ id: msg.id, result: {} }))
        setTimeout(() => {
          socket!.send(JSON.stringify({
            method: 'forwardCDPEvent',
            params: {
              sessionId: 'pw-tab-1',
              method: 'Page.screencastFrame',
              params: { data: 'ZmFrZS1qcGVn', sessionId: 9, metadata: { deviceWidth: 1200, deviceHeight: 800 } },
            },
          }))
        }, 15)
      } else {
        socket!.send(JSON.stringify({ id: msg.id, result: {} }))
      }
    }
  })

  const clip = await relay.startWebClip({ chromeTabId: 77, selector: '#tweet' })
  expect(clip.transport).toBe('screencast')
  expect(clip.rect).toEqual({ x: 100, y: 150, width: 420, height: 240 })

  const events: Array<{ type: string; dataUrl?: string }> = []
  const unsub = relay.subscribeWebClip(clip.clipId, (ev) => events.push(ev))
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(events.some((e) => e.type === 'frame' && e.dataUrl === 'data:image/jpeg;base64,ZmFrZS1qcGVn')).toBe(true)

  const evalRes = await fetch(`http://127.0.0.1:${port}/extension/page-eval`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chromeTabId: 77, expression: '40 + 2' }),
  }).then((r) => r.json())
  expect(evalRes).toMatchObject({ success: true, value: 42 })

  await relay.dispatchWebClipInput(clip.clipId, { type: 'click', x: 25, y: 30 })
  unsub()
  expect(await relay.stopWebClip(clip.clipId)).toBe(true)
})

it('serializes overlapping WebClip starts and clears active screencast state without -32000', async () => {
  const port = await unusedPort()
  relay = await startPlayWriterCDPRelayServer({
    port,
    host: '127.0.0.1',
    getAccessPolicy: () => ({
      permissions: {
        read: { mode: 'all', allowedPatterns: [] },
        write: { mode: 'all', allowedPatterns: [] },
        action: { mode: 'all', allowedPatterns: [] },
      },
    }),
  })
  socket = new WebSocket(`ws://127.0.0.1:${port}/extension?browser=Chrome&installId=test`, {
    origin: 'chrome-extension://pebbngnfojnignonigcnkdilknapkgid',
  })
  await new Promise<void>((resolve, reject) => {
    socket!.once('open', resolve)
    socket!.once('error', reject)
  })

  let screencastActive = true
  let stopCalls = 0
  socket.on('message', (raw) => {
    const msg = JSON.parse(String(raw))
    if (msg.method === 'listBrowserTabs') {
      socket!.send(JSON.stringify({
        id: msg.id,
        result: {
          windows: [{
            windowId: 1,
            focused: true,
            type: 'normal',
            state: 'normal',
            tabs: [{
              chromeTabId: 77,
              windowId: 1,
              index: 0,
              active: true,
              highlighted: true,
              pinned: false,
              title: 'Live Tweet',
              url: 'https://example.com/tweet',
              status: 'complete',
              controlState: 'controllable',
              shared: true,
              sessionId: 'pw-tab-1',
            }],
          }],
        },
      }))
    } else if (msg.method === 'getPageRegionRect') {
      socket!.send(JSON.stringify({
        id: msg.id,
        result: {
          success: true,
          chromeTabId: 77,
          rect: { x: 20, y: 30, width: 300, height: 180 },
          viewport: { width: 1200, height: 800, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
        },
      }))
    } else if (msg.method === 'forwardCDPCommand') {
      const m = msg.params?.method
      if (m === 'Page.stopScreencast') {
        stopCalls += 1
        screencastActive = false
        socket!.send(JSON.stringify({ id: msg.id, result: {} }))
      } else if (m === 'Page.startScreencast') {
        if (screencastActive) {
          socket!.send(JSON.stringify({ id: msg.id, error: 'Screencast is already active' }))
        } else {
          screencastActive = true
          socket!.send(JSON.stringify({ id: msg.id, result: {} }))
        }
      } else if (m === 'Page.captureScreenshot') {
        socket!.send(JSON.stringify({ id: msg.id, result: { data: 'c2hvdC0x' } }))
      } else {
        socket!.send(JSON.stringify({ id: msg.id, result: {} }))
      }
    }
  })

  const [first, second] = await Promise.all([
    relay.startWebClip({ chromeTabId: 77, selector: '#tweet' }),
    relay.startWebClip({ chromeTabId: 77, selector: '#tweet' }),
  ])
  expect(first.clipId).not.toBe(second.clipId)
  expect(second.latestFrame?.dataUrl).toBe('data:image/jpeg;base64,c2hvdC0x')
  expect(stopCalls).toBeGreaterThanOrEqual(2)
  expect(relay.getWebClip(first.clipId)).toBeNull()
  expect(await relay.stopWebClip(second.clipId)).toBe(true)
})
