export function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    const dispose = () => signal.removeEventListener('abort', onAbort)
    promise.then(value => { dispose(); resolve(value) }, error => { dispose(); reject(error) })
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function delayWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>
    const dispose = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      clearTimeout(timer)
      dispose()
      reject(signal.reason)
    }
    timer = setTimeout(() => {
      dispose()
      resolve()
    }, delayMs)
    timer.unref()
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}
