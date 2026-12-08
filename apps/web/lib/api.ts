import type { PromiseRecord } from "@getdivina/spec"

/** Fields the server adds to a PromiseRecord (design 1.4). Clients may ignore them. */
export interface PromiseMeta {
  rev: number
  updatedAt: string
  origin: string
  sources: { documentId: string; locator: string }[]
}
export type HostedPromise = PromiseRecord & { meta?: PromiseMeta }

/** What the server returns when it issues or rotates a session. The secret is `session`. */
export interface IssuedSession {
  session: string
  id: string
  expiresAt: string
  user: { id?: string; role: string }
}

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

export type ConnectorKind = "documents" | "accounts" | "tickets"
export interface ConnectorType {
  id: string
  kind: ConnectorKind
  displayName: string
}
/** A connector as the server returns it. Credentials are never part of it. */
export interface ConnectorItem {
  id: string
  type: string
  kind: ConnectorKind | null
  name: string
  config: unknown
  enabled: boolean
  lastSyncAt: string | null
  lastStatus: string | null
  lastErrorCode: string | null
  createdAt: string
}
export interface ConnectorCredentialsInput {
  token: string
  extra?: Record<string, string>
}
export interface CreateConnectorInput {
  type: string
  name: string
  config: unknown
  credentials: ConnectorCredentialsInput
}
export interface UpdateConnectorInput {
  name?: string
  config?: unknown
  enabled?: boolean
  credentials?: ConnectorCredentialsInput
}
export interface ConnectorRun {
  id: string
  startedAt: string
  finishedAt: string | null
  status: string
  itemsSeen: number
  itemsNew: number
  errorCode: string | null
}
export type CheckResult = { ok: true } | { ok: false; code: string }
export type SyncResult =
  | { started: true; run: { id: string; status: string; startedAt: string } }
  | { started: false; skipped: "already_running" }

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

  async function request<T>(path: string, init: RequestInit & { headers?: Record<string, string> } = {}, allowEmpty = false): Promise<T> {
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
    if (body === undefined && allowEmpty && res.status === 204) return undefined as T
    if (body === undefined) throw new ApiError(502, "bad_response", "The server returned a body that is not JSON")
    return body as T
  }

  const connectors = `/v1/orgs/${org}/projects/${project}/connectors`
  const json = { "content-type": "application/json" }
  const promises = `/v1/orgs/${org}/projects/${project}/promises`
  return {
    /** Low-level typed request for modules that add their own endpoints (sources, reports). */
    request,
    /** Base paths for the signed-in org and project. */
    paths: { org: `/v1/orgs/${org}`, project: `/v1/orgs/${org}/projects/${project}` },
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
    /**
     * Interim sign-in. The client's bearer must be an org-wide admin API token; the server answers
     * with a human session (`dvs_…`). `clientAddress` is forwarded for the server's sign-in limiter
     * when this app runs behind a proxy the server trusts.
     */
    tokenSignIn: (clientAddress?: string) =>
      request<IssuedSession>(`/v1/orgs/${org}/auth/token-signin`, {
        method: "POST",
        headers: clientAddress ? { "x-forwarded-for": clientAddress } : {},
      }),
    /** Swaps this session's secret for a new one. The expiry does not move. */
    rotateSession: () => request<Pick<IssuedSession, "session" | "id" | "expiresAt">>(`/v1/orgs/${org}/auth/session/rotate`, { method: "POST" }),
    /** Revokes this session on the server. */
    async logout(): Promise<void> {
      await request<{ revoked: boolean }>(`/v1/orgs/${org}/auth/logout`, { method: "POST" })
    },
    async listTokens(): Promise<TokenItem[]> {
      return (await request<{ items: TokenItem[] }>(`/v1/orgs/${org}/tokens`)).items
    },
    createToken: (input: CreateTokenInput, idempotencyKey?: string) =>
      request<{ token: string; item: TokenItem }>(`/v1/orgs/${org}/tokens`, {
        method: "POST",
        body: JSON.stringify(input),
        headers: { "content-type": "application/json", ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
      }),
    async listConnectorTypes(): Promise<ConnectorType[]> {
      return (await request<{ items: ConnectorType[] }>(`${connectors}/connector-types`)).items
    },
    async listConnectors(): Promise<ConnectorItem[]> {
      return (await request<{ items: ConnectorItem[] }>(connectors)).items
    },
    getConnector: (id: string) => request<ConnectorItem>(`${connectors}/${encodeURIComponent(id)}`),
    createConnector: (input: CreateConnectorInput, idempotencyKey?: string) =>
      request<ConnectorItem>(connectors, {
        method: "POST",
        body: JSON.stringify(input),
        headers: { ...json, ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
      }),
    updateConnector: (id: string, input: UpdateConnectorInput) =>
      request<ConnectorItem>(`${connectors}/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(input),
        headers: json,
      }),
    async deleteConnector(id: string): Promise<void> {
      await request<void>(`${connectors}/${encodeURIComponent(id)}`, { method: "DELETE" }, true)
    },
    checkConnector: (id: string) => request<CheckResult>(`${connectors}/${encodeURIComponent(id)}/check`, { method: "POST" }),
    listConnectorRuns: (id: string, opts: { limit?: number; cursor?: string | null } = {}) => {
      const qs = new URLSearchParams()
      if (opts.limit) qs.set("limit", String(opts.limit))
      if (opts.cursor) qs.set("cursor", opts.cursor)
      const q = qs.toString()
      return request<{ items: ConnectorRun[]; nextCursor: string | null }>(
        `${connectors}/${encodeURIComponent(id)}/runs${q ? `?${q}` : ""}`,
      )
    },
    /** 202 `{ run }` starts a run, 200 `{ skipped: "already_running" }` means one is already going. */
    async syncConnector(id: string): Promise<SyncResult> {
      const r = await request<{ run?: { id: string; status: string; startedAt: string }; skipped?: string }>(
        `${connectors}/${encodeURIComponent(id)}/sync`,
        { method: "POST" },
      )
      if (r.run) return { started: true, run: r.run }
      return { started: false, skipped: "already_running" }
    },
    async revokeToken(id: string): Promise<TokenItem> {
      return (await request<{ item: TokenItem }>(`/v1/orgs/${org}/tokens/${encodeURIComponent(id)}`, { method: "DELETE" })).item
    },
  }
}
export type DivinaClient = ReturnType<typeof createClient>
