/**
 * Fixed-window limiter for sign-in attempts. It counts every attempt, successful or not, so it
 * bounds token guessing. In memory and per process: behind several web instances each has its own
 * budget, and the server's own sign-in limiter is the second, shared line.
 */
export class SignInLimiter {
  private readonly windows = new Map<string, { count: number; until: number }>()

  constructor(
    private readonly limit = 8,
    private readonly windowMs = 5 * 60_000,
    private readonly maxKeys = 10_000,
  ) {}

  /** Records an attempt. `retryAfterSeconds` is set when the attempt is refused. */
  attempt(key: string, now = Date.now()): { ok: true } | { ok: false; retryAfterSeconds: number } {
    if (this.windows.size >= this.maxKeys) this.sweep(now)
    const entry = this.windows.get(key)
    if (!entry || entry.until <= now) {
      if (!entry && this.windows.size >= this.maxKeys) return { ok: false, retryAfterSeconds: Math.ceil(this.windowMs / 1000) }
      this.windows.set(key, { count: 1, until: now + this.windowMs })
      return { ok: true }
    }
    if (entry.count >= this.limit) return { ok: false, retryAfterSeconds: Math.ceil((entry.until - now) / 1000) }
    entry.count++
    return { ok: true }
  }

  sweep(now = Date.now()): void {
    for (const [key, entry] of this.windows) if (entry.until <= now) this.windows.delete(key)
  }
}

/**
 * The client key for the limiter. Forwarded headers are spoofable, so they are used only when
 * the operator says a trusted proxy sets them (`DIVINA_TRUST_PROXY=true`); otherwise every
 * visitor shares one bucket, which is stricter, not looser.
 */
export function clientKey(headers: { get(name: string): string | null }, trustProxy: boolean): string {
  if (!trustProxy) return "shared"
  const forwarded = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim()
  return forwarded && /^[0-9a-fA-F:.]{3,45}$/.test(forwarded) ? forwarded : headers.get("x-real-ip")?.trim() || "shared"
}
