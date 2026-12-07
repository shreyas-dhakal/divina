import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import notion from "../../src/connectors/notion/index.js";
import { ConnectorConfigError, ConnectorError, type ConnectorContext } from "../../src/connectors/types.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "notion");
const fx = (name: string): unknown => JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8"));
const SECRET = "secret_SUPERSECRETTOKEN123";

const DB = "01234567-89ab-4def-8123-456789abcdef";
const ROOT = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function blocksFor(id: string): unknown {
  if (id.startsWith("aaaaaaaa")) return fx("blocks-a");
  if (id === "b0000001-0000-4000-8000-000000000003") return fx("blocks-bullet-children");
  if (id === "b0000001-0000-4000-8000-000000000007") return fx("blocks-toggle-children");
  if (id === "b0000001-0000-4000-8000-000000000010") return fx("blocks-table-rows");
  if (id === ROOT) return fx("root-children");
  return fx("blocks-simple");
}

function route(call: Call): Response {
  const p = call.url.pathname;
  if (p === "/v1/users/me") return json(fx("users-me"));
  if (p === `/v1/databases/${DB}/query`) {
    return json(fx((call.body as { start_cursor?: string }).start_cursor ? "db-query-2" : "db-query-1"));
  }
  if (p === `/v1/pages/${ROOT}`) return json(fx("root-page"));
  const m = /^\/v1\/blocks\/([^/]+)\/children$/.exec(p);
  if (m) return json(blocksFor(m[1]!));
  return json({ object: "error", code: "object_not_found" }, 404);
}

function makeCtx(handler: (call: Call, n: number) => Response | Promise<Response> = route, extra: Partial<ConnectorContext> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const ctx: ConnectorContext = {
    credentials: { token: SECRET },
    fetch: (async (input: unknown, init?: RequestInit) => {
      const call: Call = {
        method: init?.method ?? "GET",
        url: new URL(String(input)),
        headers: init?.headers as Record<string, string>,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      return handler(call, calls.length);
    }) as typeof fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...extra,
  };
  return { ctx, calls, sleeps };
}

const dbConfig = () => notion.validateConfig({ databaseId: DB });

describe("notion validateConfig", () => {
  it("accepts a database id, normalises it and defaults maxDepth", () => {
    const cfg = notion.validateConfig({ databaseId: "0123456789ab4def8123456789ABCDEF" });
    expect(cfg).toEqual({ databaseId: DB, maxDepth: 3 });
  });
  it("accepts rootPageId with maxDepth", () => {
    expect(notion.validateConfig({ rootPageId: ROOT, maxDepth: 5 })).toEqual({ rootPageId: ROOT, maxDepth: 5 });
  });
  it.each([
    ["not an object", "x"],
    ["array", []],
    ["neither id", {}],
    ["both ids", { databaseId: DB, rootPageId: ROOT }],
    ["unknown key", { databaseId: DB, host: "evil.example" }],
    ["bad uuid", { databaseId: "../../etc" }],
    ["non-string id", { databaseId: 5 }],
    ["maxDepth zero", { databaseId: DB, maxDepth: 0 }],
    ["maxDepth too big", { databaseId: DB, maxDepth: 11 }],
    ["maxDepth fraction", { databaseId: DB, maxDepth: 1.5 }],
  ])("rejects %s", (_n, raw) => {
    expect(() => notion.validateConfig(raw)).toThrow(ConnectorConfigError);
  });
});

describe("notion requests", () => {
  it("check() sends Bearer auth and Notion-Version to the fixed host", async () => {
    const { ctx, calls } = makeCtx();
    await notion.check(dbConfig(), ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.origin).toBe("https://api.notion.com");
    expect(calls[0]!.url.pathname).toBe("/v1/users/me");
    expect(calls[0]!.headers.Authorization).toBe(`Bearer ${SECRET}`);
    expect(calls[0]!.headers["Notion-Version"]).toBe("2022-06-28");
  });

  it("paginates a database across two pages with a cursor", async () => {
    const { ctx, calls } = makeCtx();
    const p1 = await notion.list(dbConfig(), ctx, { limit: 2 });
    expect(p1.items.map((d) => d.title)).toEqual(["Refund policy", "SLA"]);
    expect(p1.nextCursor).toBe("cursor-two");
    const queries1 = calls.filter((c) => c.url.pathname.endsWith("/query"));
    expect(queries1[0]!.method).toBe("POST");
    expect(queries1[0]!.body).toMatchObject({ page_size: 2 });
    expect((queries1[0]!.body as Record<string, unknown>).start_cursor).toBeUndefined();

    const p2 = await notion.list(dbConfig(), ctx, { cursor: p1.nextCursor, limit: 2 });
    expect(p2.items.map((d) => d.title)).toEqual(["Uptime"]);
    expect(p2.nextCursor).toBeNull();
    const queries2 = calls.filter((c) => c.url.pathname.endsWith("/query"));
    expect(queries2[1]!.body).toMatchObject({ start_cursor: "cursor-two" });
  });

  it("caps the page size at 100", async () => {
    const { ctx, calls } = makeCtx();
    await notion.list(dbConfig(), ctx, { limit: 5000 });
    expect((calls.find((c) => c.url.pathname.endsWith("/query"))!.body as { page_size: number }).page_size).toBe(100);
  });

  it("sends a last_edited_time filter for `since` in database mode", async () => {
    const { ctx, calls } = makeCtx();
    await notion.list(dbConfig(), ctx, { since: new Date("2026-03-01T00:00:00Z") });
    expect((calls[0]!.body as Record<string, unknown>).filter).toEqual({
      timestamp: "last_edited_time",
      last_edited_time: { on_or_after: "2026-03-01T00:00:00.000Z" },
    });
  });

  it("maps a page to a markdown document", async () => {
    const { ctx } = makeCtx();
    const { items } = await notion.list(dbConfig(), ctx);
    const doc = items[0]!;
    expect(doc.externalId).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(doc.title).toBe("Refund policy");
    expect(doc.url).toContain("notion.so");
    expect(doc.mimeType).toBe("text/markdown");
    expect(doc.updatedAt).toBe("2026-03-04T09:30:00.000Z");
    expect(doc.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.text).toBe(
      [
        "# Refunds",
        "",
        "We refund within **30 days** per [terms](https://example.com/terms)@user",
        "",
        "- Annual plans",
        "  - Pro-rated after day 30",
        "1. First",
        "2. Second",
        "- [x] Reviewed",
        "",
        "- **Exceptions**",
        "  Fraud cases are excluded.",
        "",
        "> ⚠️ Not for custom plans",
        "",
        "> *Customers first*",
        "",
        "| Plan | Window |",
        "| --- | --- |",
        "| Pro | 30 days |",
        "",
        "[Subpage: Archive]",
      ].join("\n"),
    );
    expect(doc.text).not.toContain("Jane");
  });

  it("stops recursing at maxDepth", async () => {
    const { ctx, calls } = makeCtx();
    const cfg = notion.validateConfig({ databaseId: DB, maxDepth: 1 });
    const { items } = await notion.list(cfg, ctx);
    expect(items[0]!.text).not.toContain("Pro-rated");
    expect(calls.some((c) => c.url.pathname.includes("b0000001-0000-4000-8000-000000000003"))).toBe(false);
  });

  it("does not recurse into child pages", async () => {
    const { ctx, calls } = makeCtx();
    await notion.list(dbConfig(), ctx);
    expect(calls.some((c) => c.url.pathname.includes("b0000001-0000-4000-8000-000000000011"))).toBe(false);
  });

  it("root page mode emits the root and its child pages, honouring since", async () => {
    const { ctx } = makeCtx();
    const cfg = notion.validateConfig({ rootPageId: ROOT });
    const all = await notion.list(cfg, ctx);
    expect(all.items.map((d) => d.title)).toEqual(["Handbook", "Security", "Old"]);
    expect(all.nextCursor).toBeNull();
    const recent = await notion.list(cfg, ctx, { since: new Date("2026-02-15T00:00:00Z") });
    expect(recent.items.map((d) => d.title)).toEqual(["Security"]);
  });

  it("resumes root mode without repeating the root when its page limit is one", async () => {
    const { ctx, calls } = makeCtx();
    const cfg = notion.validateConfig({ rootPageId: ROOT });
    const page = await notion.list(cfg, ctx, { limit: 1 });
    expect(page.items.map((doc) => doc.title)).toEqual(["Handbook"]);
    expect(page.nextCursor).toEqual(expect.any(String));
    calls.length = 0;
    await notion.list(cfg, ctx, { cursor: page.nextCursor, limit: 1 });
    expect(calls.some((call) => call.url.pathname === `/v1/pages/${ROOT}`)).toBe(false);
    expect(calls.find((call) => call.url.pathname === `/v1/blocks/${ROOT}/children`)?.url.searchParams.get("start_cursor")).toBeNull();
  });
});

describe("notion errors and retry", () => {
  it("retries 429 honouring Retry-After, then succeeds", async () => {
    const { ctx, sleeps, calls } = makeCtx((call, n) =>
      n === 1 ? json({ object: "error" }, 429, { "retry-after": "2" }) : route(call),
    );
    await notion.check(dbConfig(), ctx);
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
  });

  it("retries 5xx with backoff, then surfaces upstream_error", async () => {
    const { ctx, calls, sleeps } = makeCtx(() => json({}, 503));
    await expect(notion.check(dbConfig(), ctx)).rejects.toMatchObject({ code: "upstream_error" });
    expect(calls).toHaveLength(4);
    expect(sleeps).toEqual([500, 1000, 2000]);
  });

  it("surfaces rate_limited when 429 persists", async () => {
    const { ctx } = makeCtx(() => json({}, 429, { "retry-after": "1" }));
    await expect(notion.check(dbConfig(), ctx)).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("surfaces rate_limited immediately when Retry-After is huge", async () => {
    const { ctx, calls } = makeCtx(() => json({}, 429, { "retry-after": "3600" }));
    await expect(notion.check(dbConfig(), ctx)).rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 3_600_000 });
    expect(calls).toHaveLength(1);
  });

  it.each([401, 403])("maps HTTP %i to auth_failed without retrying", async (status) => {
    const { ctx, calls } = makeCtx(() => json({ object: "error", code: "unauthorized" }, status));
    await expect(notion.check(dbConfig(), ctx)).rejects.toMatchObject({ code: "auth_failed" });
    expect(calls).toHaveLength(1);
  });

  it("maps 404 to not_found and bad JSON shapes to invalid_response", async () => {
    const nf = makeCtx(() => json({}, 404));
    await expect(notion.list(dbConfig(), nf.ctx)).rejects.toMatchObject({ code: "not_found" });
    const bad = makeCtx(() => json({ nope: true }));
    await expect(notion.list(dbConfig(), bad.ctx)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("aborts via ctx.signal before calling fetch", async () => {
    const ac = new AbortController();
    ac.abort();
    const { ctx, calls } = makeCtx(route, { signal: ac.signal });
    await expect(notion.list(dbConfig(), ctx)).rejects.toMatchObject({ code: "aborted" });
    expect(calls).toHaveLength(0);
  });

  it("aborts mid-flight when fetch rejects with AbortError", async () => {
    const ac = new AbortController();
    const { ctx } = makeCtx(() => {
      ac.abort();
      throw new DOMException("aborted", "AbortError");
    }, { signal: ac.signal });
    await expect(notion.check(dbConfig(), ctx)).rejects.toMatchObject({ code: "aborted" });
  });

  it("never includes the credential in any thrown error message", async () => {
    const statuses = [401, 403, 404, 429, 500, 400];
    const messages: string[] = [];
    for (const status of statuses) {
      const { ctx } = makeCtx(() => json({ message: `bad token ${SECRET}` }, status, status === 429 ? { "retry-after": "1" } : {}));
      try {
        await notion.check(dbConfig(), ctx);
      } catch (err) {
        expect(err).toBeInstanceOf(ConnectorError);
        messages.push((err as Error).message, String((err as Error).stack ?? ""));
      }
    }
    const net = makeCtx(() => {
      throw new Error(`connect failed with ${SECRET}`);
    });
    try {
      await notion.check(dbConfig(), net.ctx);
    } catch (err) {
      messages.push((err as Error).message);
    }
    expect(messages.length).toBeGreaterThan(6);
    for (const m of messages) expect(m).not.toContain(SECRET);
    expect(() => notion.validateConfig({ databaseId: SECRET })).toThrow(/UUID/);
    try {
      notion.validateConfig({ databaseId: SECRET });
    } catch (err) {
      expect((err as Error).message).not.toContain(SECRET);
    }
  });
});
