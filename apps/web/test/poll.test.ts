import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { pollUntil, POLL_INTERVAL_MS, POLL_LIMIT_MS } from "../lib/poll"

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

function run(statuses: string[], extra: Partial<Parameters<typeof pollUntil<string>>[0]> = {}) {
  const queue = [...statuses]
  const fetch = vi.fn(async () => queue.shift() ?? "running")
  const onUpdate = vi.fn()
  const onEnd = vi.fn()
  const stop = pollUntil<string>({ fetch, done: (s) => s !== "running", onUpdate, onEnd, ...extra })
  return { fetch, onUpdate, onEnd, stop }
}

describe("pollUntil", () => {
  it("polls every 3 seconds and stops when the run finishes", async () => {
    const p = run(["running", "running", "succeeded"])
    expect(p.fetch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS - 1)
    expect(p.fetch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(p.fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2)
    expect(p.fetch).toHaveBeenCalledTimes(3)
    expect(p.onUpdate).toHaveBeenLastCalledWith("succeeded")
    expect(p.onEnd.mock.calls).toEqual([["finished"]])
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 10)
    expect(p.fetch).toHaveBeenCalledTimes(3)
  })

  it("gives up after 5 minutes", async () => {
    const p = run([])
    await vi.advanceTimersByTimeAsync(POLL_LIMIT_MS + POLL_INTERVAL_MS * 5)
    expect(p.onEnd.mock.calls).toEqual([["timeout"]])
    const calls = p.fetch.mock.calls.length
    expect(calls).toBe(POLL_LIMIT_MS / POLL_INTERVAL_MS)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 5)
    expect(p.fetch).toHaveBeenCalledTimes(calls)
  })

  it("can be stopped, and reports it once", async () => {
    const p = run([])
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    p.stop()
    p.stop()
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 5)
    expect(p.fetch).toHaveBeenCalledTimes(1)
    expect(p.onEnd.mock.calls).toEqual([["stopped"]])
  })

  it("keeps going after a failed request and reports the error", async () => {
    const onError = vi.fn()
    const fetch = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue("failed")
    const onEnd = vi.fn()
    pollUntil<string>({ fetch, done: (s) => s !== "running", onUpdate: () => {}, onEnd, onError })
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onEnd).toHaveBeenCalledWith("finished")
  })

  it("never has two requests in flight", async () => {
    let inflight = 0
    let max = 0
    const fetch = async () => {
      inflight++
      max = Math.max(max, inflight)
      await new Promise((r) => setTimeout(r, 10_000))
      inflight--
      return "running"
    }
    const stop = pollUntil<string>({ fetch, done: () => false, onUpdate: () => {}, onEnd: () => {} })
    await vi.advanceTimersByTimeAsync(60_000)
    stop()
    expect(max).toBe(1)
  })

  it("does not report an update that arrives after stop", async () => {
    let resolve!: (v: string) => void
    const onUpdate = vi.fn()
    const stop = pollUntil<string>({ fetch: () => new Promise((r) => (resolve = r)), done: () => true, onUpdate, onEnd: () => {} })
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    stop()
    resolve("succeeded")
    await vi.advanceTimersByTimeAsync(1)
    expect(onUpdate).not.toHaveBeenCalled()
  })
})
