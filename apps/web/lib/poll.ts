export const POLL_INTERVAL_MS = 3000
export const POLL_LIMIT_MS = 5 * 60 * 1000

export type PollEnd = "finished" | "timeout" | "stopped"

export interface PollOptions<T> {
  /** Fetches the latest state. A rejection is passed to `onError`; polling continues. */
  fetch: () => Promise<T>
  /** True when the run is over. */
  done: (value: T) => boolean
  onUpdate: (value: T) => void
  onEnd: (reason: PollEnd) => void
  onError?: (error: unknown) => void
  intervalMs?: number
  limitMs?: number
}

/**
 * Polls every `intervalMs` until `done`, or until `limitMs` has passed, whichever is first.
 * Never overlaps two requests. Returns a function that stops it. Uses the global timers so it
 * can be tested with fake timers.
 */
export function pollUntil<T>(o: PollOptions<T>): () => void {
  const interval = o.intervalMs ?? POLL_INTERVAL_MS
  const limit = o.limitMs ?? POLL_LIMIT_MS
  const started = Date.now()
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const finish = (reason: PollEnd) => {
    if (stopped) return
    stopped = true
    if (timer) clearTimeout(timer)
    o.onEnd(reason)
  }
  const tick = async () => {
    if (stopped) return
    try {
      const value = await o.fetch()
      if (stopped) return
      o.onUpdate(value)
      if (o.done(value)) return finish("finished")
    } catch (e) {
      if (stopped) return
      o.onError?.(e)
    }
    if (Date.now() - started + interval > limit) return finish("timeout")
    timer = setTimeout(tick, interval)
  }
  timer = setTimeout(tick, interval)
  return () => finish("stopped")
}
