import type { ConnectorCredentialsInput } from "./api"
import { helpFor } from "./connector-help"

type Form = { get(name: string): unknown }

export function parseConfigJson(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  let value: unknown
  try {
    value = JSON.parse(text.trim() === "" ? "{}" : text)
  } catch (e) {
    return { ok: false, error: `Config is not valid JSON: ${(e as Error).message}` }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "Config must be a JSON object, for example { }." }
  }
  return { ok: true, value: value as Record<string, unknown> }
}

export function parseName(raw: unknown): { ok: true; name: string } | { ok: false; error: string } {
  const name = String(raw ?? "").trim()
  if (!name || name.length > 80) return { ok: false, error: "Give the connector a name of 1 to 80 characters." }
  return { ok: true, name }
}

/**
 * Reads the credential fields. `replace` is false on edit when the person is not replacing them:
 * then nothing is sent. Optional blank extras are left out. Values are not trimmed or altered.
 */
export function parseCredentials(
  f: Form,
  type: string,
  replace = true,
): { ok: true; credentials: ConnectorCredentialsInput | undefined } | { ok: false; error: string } {
  if (!replace) return { ok: true, credentials: undefined }
  const help = helpFor(type, null)
  const token = String(f.get("token") ?? "")
  if (!token) return { ok: false, error: `Enter the ${help.token.label.toLowerCase()}.` }
  const extra: Record<string, string> = {}
  for (const field of help.extra) {
    const v = String(f.get(`extra.${field.key}`) ?? "")
    if (v) extra[field.key] = v
    else if (field.required) return { ok: false, error: `Enter the ${field.label.toLowerCase()}.` }
  }
  return { ok: true, credentials: Object.keys(extra).length ? { token, extra } : { token } }
}

/** Every secret in the credentials, for scrubbing server messages. */
export function secretsOf(c: ConnectorCredentialsInput | undefined): string[] {
  return c ? [c.token, ...Object.values(c.extra ?? {})] : []
}
