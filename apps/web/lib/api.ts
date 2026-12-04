import type { PromiseRecord } from "@getdivina/spec"

/** Fields the server adds to a PromiseRecord (design 1.4). Clients may ignore them. */
export interface PromiseMeta {
  rev: number
  updatedAt: string
  origin: string
  sources: { documentId: string; locator: string }[]
}
export type HostedPromise = PromiseRecord & { meta?: PromiseMeta }

export type TokenStatus = "active" | "expired" | "revoked"
export interface TokenItem {
  id: string
  name: string
  kind: "agent" | "ci" | "service"
  prefix: string
  scopes: string[]
  /** Project slugs, or null for every project. */
  projects: string[] | null
  createdAt: string
  expiresAt: string
  lastUsedAt: string | null
  revokedAt: string | null
  status: TokenStatus
}
export interface CreateTokenInput {
  name: string
  kind: TokenItem["kind"]
  scopes: string[]
  project: string | null
  expiresInDays: number
}

/** An RFC 9457 problem from the server, or `unreachable` (status 0) when there was no response. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string,
    readonly title?: string,
  ) {
    super(detail)
    this.name = "ApiError"
  }
  get unauthorised(): boolean {
    return this.status === 401
  }
}

export interface ClientOptions {
  baseUrl: string
  org: string
  project: string
  token: string
  fetch?: typeof fetch
  timeoutMs?: number
}

const PAGE = 500
const MAX_PAGES = 200

/**
 * A small typed client for the Divina server. Server-side only: it holds a bearer token, which
 * must never be passed to client components or serialised into a page.
 */
export function createClient(o: ClientOptions) {
  const doFetch = o.fetch ?? fetch
  const org = encodeURIComponent(o.org)
  const project = encodeURIComponent(o.project)

  async function request<T>(path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<T> {
    let res: Response
    try {
      res = await doFetch(`${o.baseUrl}${path}`, {
        ...init,
        cache: "no-store",
        signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
        headers: { accept: "application/json", authorization: `Bearer ${o.token}`, ...init.headers },
      })
    } catch (e) {
      throw new ApiError(0, "unreachable", `Cannot reach the Divina server: ${(e as Error).message}`)
    }
    const text = await res.text()
    let body: unknown
    try {
      body = text ? JSON.parse(text) : undefined
    } catch {
      body = undefined
    }
    if (!res.ok) {
      const p = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>
      throw new ApiError(
        res.status,
        typeof p.code === "string" ? p.code : "http_error",
        typeof p.detail === "string" ? p.detail : `The server answered ${res.status}`,
        typeof p.title === "string" ? p.title : undefined,
      )
    }
    const format = res.headers.get("x-divina-format")
    if (format !== null && format !== "0") {
      throw new ApiError(502, "unsupported_format", `The server uses PROMISES.md format ${format}; this app supports 0`)
    }
    if (body === undefined) throw new ApiError(502, "bad_response", "The server returned a body that is not JSON")
    return body as T
  }

  const promises = `/v1/orgs/${org}/projects/${project}/promises`
  return {
    /** All active promises for the project: follows cursors to the end. */
    async listPromises(): Promise<HostedPromise[]> {
      const all: HostedPromise[] = []
      let cursor: string | null = null
      for (let page = 0; page < MAX_PAGES; page++) {
        const qs: string = `?limit=${PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`
        const r: { items: HostedPromise[]; nextCursor: string | null } = await request(`${promises}${qs}`)
        all.push(...r.items)
        if (!r.nextCursor) return all
        cursor = r.nextCursor
      }
      throw new ApiError(502, "too_many_pages", "The promise list did not end")
    },
    getPromise: (id: string) => request<HostedPromise>(`${promises}/${encodeURIComponent(id)}`),
    async listTokens(): Promise<TokenItem[]> {
      return (await request<{ items: TokenItem[] }>(`/v1/orgs/${org}/tokens`)).items
    },
    createToken: (input: CreateTokenInput, idempotencyKey?: string) =>
      request<{ token: string; item: TokenItem }>(`/v1/orgs/${org}/tokens`, {
        method: "POST",
        body: JSON.stringify(input),
        headers: { "content-type": "application/json", ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
      }),
    async revokeToken(id: string): Promise<TokenItem> {
      return (await request<{ item: TokenItem }>(`/v1/orgs/${org}/tokens/${encodeURIComponent(id)}`, { method: "DELETE" })).item
    },
  }
}
export type DivinaClient = ReturnType<typeof createClient>
