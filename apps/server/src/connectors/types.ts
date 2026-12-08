/**
 * Connector contract. A connector pulls records from an external system into Divina. It never writes back.
 *
 * Kinds:
 *  - "documents": contracts and policies. Items feed the existing importer (packages/importers), which proposes
 *    candidate promises for a human to confirm.
 *  - "accounts": CRM or billing records. Items feed the account directory used for impact counts.
 *  - "tickets": support tickets. Items become advisory evidence only.
 *
 * Rules every connector follows:
 *  - Network access goes through the injected `fetch` in ConnectorContext, never a global, so tests run on
 *    recorded fixtures with no network.
 *  - Credentials arrive already resolved in `ctx.credentials`. A connector never reads env vars, never logs
 *    or returns a credential, and never puts one in an error message.
 *  - `validateConfig` rejects unknown keys and bad values with ConnectorConfigError. Hosts must be fixed API hosts
 *    or validated against an allowlist, to avoid SSRF through config.
 *  - `list` is incremental: it takes the opaque `cursor` from a previous page, returns `nextCursor` (null at the
 *    end) and respects `since` where the source API supports it. It honours the page `limit` and `ctx.signal`.
 *  - Rate limits (HTTP 429 / Retry-After) and 5xx are retried with bounded backoff, then surfaced as
 *    ConnectorError with code "rate_limited" or "upstream_error". 401/403 become "auth_failed".
 *  - Minimal data: accounts keep only an opaque externalRef, a few string attributes and optional displayName.
 */

export type ConnectorKind = "documents" | "accounts" | "tickets";

export type ConnectorErrorCode =
  | "auth_failed"
  | "rate_limited"
  | "upstream_error"
  | "not_found"
  | "invalid_response"
  | "aborted";

export class ConnectorError extends Error {
  constructor(readonly code: ConnectorErrorCode, message: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = "ConnectorError";
  }
}

export class ConnectorConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectorConfigError";
  }
}

/** A secret value resolved by the host from a secret_ref. Opaque to the connector except for use in requests. */
export interface ConnectorCredentials {
  /** Bearer token, API key or OAuth access token, depending on the connector. */
  readonly token: string;
  /** Extra named secrets, for systems that need more than one (for example a subdomain-scoped user email). */
  readonly extra?: Readonly<Record<string, string>>;
}

export interface ConnectorContext {
  fetch: typeof fetch;
  credentials: ConnectorCredentials;
  signal?: AbortSignal;
  /** Injectable clock and sleep so retry and backoff tests are instant. */
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export interface ListOptions {
  cursor?: string | null;
  /** Only items changed at or after this instant, where the source supports it. */
  since?: Date;
  /** Page size hint. Connectors cap it to what the source allows. */
  limit?: number;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ConnectorDocument {
  /** Stable id in the source system. */
  externalId: string;
  title: string;
  /** Deep link a human can open. */
  url?: string;
  /** Plain text or markdown. HTML and rich formats are converted by the connector. */
  text: string;
  mimeType: "text/plain" | "text/markdown";
  updatedAt: string;
  /** Hash of `text`, so unchanged documents are skipped on re-sync. */
  contentHash: string;
}

export interface ConnectorAccount {
  /** Opaque id in the source system. */
  externalRef: string;
  /** String attributes used for promise scope matching, for example plan, segment, region. */
  attributes: Record<string, string>;
  /** Omitted in opaque mode. */
  displayName?: string;
  updatedAt?: string;
}

export interface ConnectorTicket {
  externalId: string;
  subject: string;
  /** First customer message, plain text. */
  body: string;
  url?: string;
  tags: string[];
  createdAt: string;
  /** Opaque requester id in the source system, never an email address. */
  requesterRef?: string;
}

export interface ItemByKind {
  documents: ConnectorDocument;
  accounts: ConnectorAccount;
  tickets: ConnectorTicket;
}

export interface Connector<K extends ConnectorKind, Config> {
  /** Stable lowercase id, for example "google-drive". Matches the directory name. */
  readonly id: string;
  readonly kind: K;
  readonly displayName: string;
  /** Parse and validate untrusted config. Throws ConnectorConfigError. */
  validateConfig(raw: unknown): Config;
  /** Cheap authenticated call that proves credentials and config work. Throws ConnectorError. */
  check(config: Config, ctx: ConnectorContext): Promise<void>;
  list(config: Config, ctx: ConnectorContext, options?: ListOptions): Promise<Page<ItemByKind[K]>>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyConnector = Connector<ConnectorKind, any>;
