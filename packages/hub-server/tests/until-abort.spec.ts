import { expect, it } from 'vitest'
import { delayWithAbort } from '../src/until-abort.js'

function fakeSignal(reason?: unknown): AbortSignal & { trigger(): void; listenerCount(): number } {
  const listeners = new Set<() => void>()
  return {
    aborted: false,
    reason,
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      listeners.add(listener as () => void)
    },
    removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      listeners.delete(listener as () => void)
    },
    trigger() {
      this.aborted = true
      for (const listener of listeners) listener()
    },
    listenerCount: () => listeners.size,
  } as unknown as AbortSignal & { trigger(): void; listenerCount(): number }
}

it('removes abort listeners after each completed delay', async () => {
  const signal = fakeSignal()

  for (let index = 0; index < 25; index += 1) await delayWithAbort(0, signal)

  expect(signal.listenerCount()).toBe(0)
})

it('clears the delay and removes its abort listener when cancelled', async () => {
  const reason = new Error('cancelled')
  const signal = fakeSignal(reason)
  const waiting = delayWithAbort(60_000, signal)
  signal.trigger()

  await expect(waiting).rejects.toBe(reason)
  expect(signal.listenerCount()).toBe(0)
})
