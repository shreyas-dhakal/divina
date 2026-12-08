/**
 * Credentials are write-only. Everything that leaves a server action (error text, results) goes
 * through `scrub`, so a secret that a server message happens to quote never reaches the page or a log.
 */
export const REDACTED = "[redacted]"

export function scrub(text: string, secrets: readonly string[]): string {
  let out = text
  // Longest first, so a secret that contains another is replaced as a whole.
  for (const s of [...secrets].filter((x) => x.length >= 4).sort((a, b) => b.length - a.length)) {
    out = out.split(s).join(REDACTED)
  }
  return out
}
