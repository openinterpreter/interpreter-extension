import { expect, it } from 'vitest'
import { chromium } from '@xmorse/playwright-core'
import { pageOperation } from '../../extension/src/chromeControl'
import { SENSITIVE_FIELD_SELECTOR } from '../../extension/src/chromeProfile'
import { resolveBrowserExecutablePath } from './browser-config.js'

it('controls a real ordinary form and leaves protected fields untouched', async () => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutablePath(), headless: true })
  try {
    const page = await browser.newPage()
    await page.setContent(`
      <label>Walk <input name="arrival" type="radio" checked></label>
      <label>Ride <input name="arrival" type="radio"></label>
      <label>Reminder <input type="checkbox"></label>
      <label>Notes <textarea></textarea></label>
      <label>Email address <input type="email" autocomplete="email"></label>
      <label>Telephone <input type="tel" autocomplete="tel"></label>
      <label>Guests <input type="number" min="1" max="8"></label>
      <label>Arrival date <input type="date"></label>
      <label>Arrival time <input type="time"></label>
      <label>Search <input type="search" value="sample-search-value"></label>
      <label>Password <input type="password" value="fixture-password"></label>
      <label>Card <input type="number" autocomplete="cc-number" value="12"></label>
      <label>Bank routing number <input type="text" value="fixture-bank"></label>
      <label>Verification code <input type="text" autocomplete="one-time-code" value="fixture-otp"></label>`)
    const result = await page.evaluate(async ({ source, sensitive }) => {
      // Real DOM and production isolated operation. The in-memory port supplies
      // only deterministic host decisions. No native messaging or page network.
      const operation = (0, eval)('(' + source + ')') as typeof pageOperation
      const phases: Record<string, string> = {
        confirm: 'check', ready: 'dispatch', take: 'apply',
        'commit-ready': 'commit-offer', 'final-ready': 'commit',
      }
      const host = window as unknown as { chrome?: object }
      Object.defineProperty(host.chrome ?? (host.chrome = {}), 'runtime', { configurable: true, value: {
          id: 'form-test', onMessage: { addListener() {}, removeListener() {} },
          connect() {
            let respond: (phase: string) => void
            return {
              onDisconnect: { addListener() {} },
              onMessage: { addListener(fn: typeof respond) { respond = fn; queueMicrotask(() => respond('probe')) } },
              postMessage(phase: unknown) {
                if (typeof phase === 'string') queueMicrotask(() => respond(phases[phase]))
              },
            }
          },
      } })
      const read = async (retain = true) => {
        const state = await operation(sensitive, null, { retain })
        if (!state || !('elements' in state)) throw new Error('form read failed')
        return state.elements
      }
      const tab_ref = '00000000-0000-4000-8000-000000000001'
      const apply = async (name: string, kind: 'click' | 'type' | 'replace', text?: string, retained = true) => {
        const { ref_id } = (await read(retained)).find(item => item.name === name)!
        const request = kind === 'click' ? { kind, tab_ref, ref_id } : { kind, tab_ref, ref_id, text: text! }
        const result = await operation(sensitive, { request, nonce: 'fixture', paired: true, finalCheck: true }, { retain: true })
        return result && 'outcome' in result ? result.outcome : undefined
      }
      const nodes = Array.from(document.querySelectorAll<HTMLInputElement>('label > input, label > textarea'))
      const effects = new Map<Element, number>()
      for (const node of nodes) node.addEventListener('input', () => effects.set(node, (effects.get(node) ?? 0) + 1))
      const before = await read()
      const readOnly = await apply('Reminder', 'click', undefined, false)
      const invalidDate = await apply('Arrival date', 'type', '2027-02-29')
      const outOfRange = await apply('Guests', 'type', '9')
      const outcomes = [
        await apply('Ride', 'click'), await apply('Reminder', 'click'),
        await apply('Notes', 'type', 'Synthetic note'), await apply('Email address', 'type', 'guest@example.invalid'),
        await apply('Telephone', 'type', '+1 555 0100'), await apply('Guests', 'type', '3'),
        await apply('Arrival date', 'type', '2027-01-03'), await apply('Arrival time', 'type', '09:30'),
        await apply('Search', 'replace', ''),
      ]
      return {
        readOnly, invalidDate, outOfRange, outcomes, labels: before.map(item => item.name),
        search: before.find(item => item.name === 'Search')?.editable === true,
        valuesExcluded: !JSON.stringify(before).includes('sample-search-value') && !JSON.stringify(before).includes('fixture-'),
        checked: nodes.slice(0, 3).map(node => node.checked),
        values: nodes.slice(3, 10).map(node => node.value),
        protectedUnchanged: nodes.slice(10).every((node, i) => node.value === ['fixture-password', '12', 'fixture-bank', 'fixture-otp'][i]),
        effects: nodes.map(node => effects.get(node) ?? 0),
      }
    }, { source: pageOperation.toString(), sensitive: SENSITIVE_FIELD_SELECTOR })
    expect(result).toEqual({
      readOnly: 'cancelled', invalidDate: 'cancelled', outOfRange: 'cancelled',
      outcomes: ['clicked', 'clicked', 'typed', 'typed', 'typed', 'typed', 'typed', 'typed', 'replaced'],
      labels: ['Walk', 'Ride', 'Reminder', 'Notes', 'Email address', 'Telephone', 'Guests', 'Arrival date', 'Arrival time', 'Search'],
      search: true, valuesExcluded: true, checked: [false, true, true],
      values: ['Synthetic note', 'guest@example.invalid', '+1 555 0100', '3', '2027-01-03', '09:30', ''],
      protectedUnchanged: true, effects: [0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0],
    })
  } finally {
    await browser.close()
  }
})
