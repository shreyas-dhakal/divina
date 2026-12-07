import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import intercom from "../../src/connectors/intercom/index.js";
import { ConnectorConfigError, type ConnectorContext } from "../../src/connectors/types.js";

function fixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`./fixtures/intercom/${name}.json`, import.meta.url), "utf8"));
}

const first = fixture("search-page-1");
const second = fixture("search-page-2");
const detail = fixture("conversation-101");
const outbound = fixture("conversation-103");
const secret = "fixture-intercom-token";
const config = intercom.validateConfig({ region: "us" });

function context(...responses: Response[]) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected fixture request");
    return response;
  });
  return { fetch, credentials: { token: secret } } satisfies ConnectorContext;
}

describe("Intercom connector", () => {
  it("accepts known regions and an optional list of tag names", () => {
    expect(intercom.validateConfig({ region: "eu", tags: ["priority", " billing ", "priority"] }))
      .toEqual({ region: "eu", tags: ["priority", "billing"] });
    expect(intercom.validateConfig({ region: "au" })).toEqual({ region: "au" });
  });

  it.each([null, [], {}, { region: "US" }, { region: "http://localhost" },
    { region: "us", host: "evil.example" }, { region: "us", tags: null },
    { region: "us", tags: [" "] }, { region: "us", tags: [12] },
  ])("rejects invalid config %j", (raw) => {
    expect(() => intercom.validateConfig(raw)).toThrow(ConnectorConfigError);
  });

  it.each([
    ["us", "api.intercom.io"],
    ["eu", "api.eu.intercom.io"],
    ["au", "api.au.intercom.io"],
  ])("checks conversation access at the fixed %s host", async (region, host) => {
    const ctx = context(Response.json({ ...second, conversations: [] }));
    await intercom.check(intercom.validateConfig({ region }), ctx);
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
    expect(ctx.fetch).toHaveBeenCalledWith(`https://${host}/conversations?per_page=1`, expect.objectContaining({
      method: "GET",
      redirect: "error",
      headers: expect.objectContaining({ Authorization: `Bearer ${secret}`, "Intercom-Version": "2.18" }),
    }));
  });

  it("sends the inclusive since filter and cursor, filters by tag, and maps the first customer messages", async () => {
    const cfg = intercom.validateConfig({ region: "us", tags: ["support"] });
    const ctx = context(Response.json(first), Response.json(detail), Response.json(second), Response.json(outbound));
    const since = new Date("2026-01-01T00:00:00.000Z");
    const page = await intercom.list(cfg, ctx, { since, limit: 2 });
    const cursor = "WzE3NjcyMjU2MDAsMTAyXQ==";
    expect(page).toEqual({
      items: [{
        externalId: "101", subject: "Invoice export", body: "Can I export invoices & credits?\nI need < 20 rows.",
        tags: ["support", "billing"], createdAt: "2025-12-31T00:00:00.000Z",
        requesterRef: "69412625ed34696a377a42b1",
      }],
      nextCursor: cursor,
    });
    expect(await intercom.list(cfg, ctx, { since, limit: 2, cursor: page.nextCursor })).toEqual({
      items: [{
        externalId: "103", subject: "Intercom conversation", body: "My first reply",
        tags: ["support"], createdAt: "2025-12-30T00:00:00.000Z", requesterRef: "69412625ed34696a377a42b2",
      }],
      nextCursor: null,
    });
    const calls = ctx.fetch.mock.calls;
    expect(calls.map(([url]) => url)).toEqual([
      "https://api.intercom.io/conversations/search",
      "https://api.intercom.io/conversations/101?display_as=plaintext&page=1&per_page=50",
      "https://api.intercom.io/conversations/search",
      "https://api.intercom.io/conversations/103?display_as=plaintext&page=1&per_page=50",
    ]);
    for (const [index, pagination] of [[0, { per_page: 2 }], [2, { per_page: 2, starting_after: cursor }]] as const) {
      expect(calls[index]?.[1]).toMatchObject({ method: "POST", headers: { "Content-Type": "application/json" } });
      expect(JSON.parse(String(calls[index]?.[1]?.body))).toEqual({
        query: { field: "updated_at", operator: ">=", value: 1767225600 },
        pagination,
      });
    }
  });

  it("advances the search cursor even when an entire page is excluded", async () => {
    const cfg = intercom.validateConfig({ region: "us", tags: [] });
    const ctx = context(Response.json(first));
    expect(await intercom.list(cfg, ctx, { limit: 200 })).toEqual({
      items: [], nextCursor: "WzE3NjcyMjU2MDAsMTAyXQ==",
    });
    expect(JSON.parse(String(ctx.fetch.mock.calls[0]?.[1]?.body))).toEqual({
      query: { field: "updated_at", operator: ">=", value: 0 },
      pagination: { per_page: 150 },
    });
  });

  it("finds the first customer reply on the next parts page without following upstream links", async () => {
    const parts = outbound.conversation_parts as { conversation_parts: unknown[] };
    const ctx = context(
      Response.json(second),
      Response.json({ ...outbound, conversation_parts: {
        conversation_parts: parts.conversation_parts.slice(0, 1), pages: { page: 1, next: "https://evil.example/" },
      } }),
      Response.json({ ...outbound, conversation_parts: {
        conversation_parts: parts.conversation_parts.slice(1), pages: { page: 2, next: null },
      } }),
    );
    const page = await intercom.list(config, ctx);
    expect(page.items[0]?.body).toBe("My first reply");
    expect(ctx.fetch.mock.calls[2]?.[0]).toBe("https://api.intercom.io/conversations/103?display_as=plaintext&page=2&per_page=50");
  });

  it("omits an email supplied in a requester ID field", async () => {
    const ctx = context(Response.json({ ...first, conversations: [{ id: "101" }] }), Response.json({
      ...detail, source: { ...(detail.source as object), author: { type: "user", id: "customer@example.test" } },
    }));
    expect((await intercom.list(config, ctx)).items[0]).not.toHaveProperty("requesterRef");
  });

  it("honors Retry-After then retries 5xx with backoff", async () => {
    const ctx = {
      ...context(new Response(null, { status: 429, headers: { "Retry-After": "2" } }),
        new Response(null, { status: 503 }), Response.json({ conversations: [] })),
      sleep: vi.fn(async (_ms: number) => {}),
    };
    await intercom.check(config, ctx);
    expect(ctx.sleep.mock.calls).toEqual([[2000], [500]]);
    expect(ctx.fetch).toHaveBeenCalledTimes(3);
  });

  it("reports a Retry-After date beyond the retry budget without retrying early", async () => {
    const ctx = {
      ...context(new Response(null, { status: 429, headers: { "Retry-After": "Thu, 01 Jan 2026 00:01:00 GMT" } })),
      now: () => new Date("2026-01-01T00:00:00Z"),
    };
    await expect(intercom.check(config, ctx)).rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 60_000 });
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });

  it("uses Intercom's rate limit reset when Retry-After is absent", async () => {
    const ctx = {
      ...context(new Response(null, { status: 429, headers: { "X-RateLimit-Reset": "1767225603" } }),
        Response.json({ conversations: [] })),
      now: () => new Date("2026-01-01T00:00:00Z"),
      sleep: vi.fn(async (_ms: number) => {}),
    };
    await intercom.check(config, ctx);
    expect(ctx.sleep.mock.calls).toEqual([[3000]]);
  });

  it.each([[429, "rate_limited"], [503, "upstream_error"]] as const)(
    "limits retries of HTTP %i and reports %s",
    async (status, code) => {
      const ctx = {
        ...context(...Array.from({ length: 4 }, () => new Response(secret, { status }))),
        sleep: vi.fn(async (_ms: number) => {}),
      };
      const result = intercom.check(config, ctx);
      await expect(result).rejects.toMatchObject({ code });
      await expect(result).rejects.not.toThrow(secret);
      expect(ctx.fetch).toHaveBeenCalledTimes(4);
      expect(ctx.sleep.mock.calls).toEqual([[250], [500], [1000]]);
    },
  );

  it.each([401, 403])("maps HTTP %s to a sanitized authentication error", async (status) => {
    const ctx = context(new Response(secret, { status, statusText: secret }));
    const result = intercom.check(config, ctx);
    await expect(result).rejects.toMatchObject({ code: "auth_failed" });
    await expect(result).rejects.not.toThrow(secret);
  });

  it("sanitizes transport and JSON decoding errors", async () => {
    const ctx = context(new Response(secret));
    ctx.fetch.mockRejectedValueOnce(new Error(secret));
    for (const code of ["upstream_error", "invalid_response"]) {
      const result = intercom.check(config, ctx);
      await expect(result).rejects.toMatchObject({ code });
      await expect(result).rejects.not.toThrow(secret);
    }
  });

  it("aborts before making a request and sanitizes the abort reason", async () => {
    const ctx = context();
    const result = intercom.list(config, { ...ctx, signal: AbortSignal.abort(secret) });
    await expect(result).rejects.toMatchObject({ code: "aborted" });
    await expect(result).rejects.not.toThrow(secret);
    expect(ctx.fetch).not.toHaveBeenCalled();
  });

  it("aborts an in-progress backoff even when injected sleep stays pending", async () => {
    const controller = new AbortController();
    const ctx = context(new Response(null, { status: 429 }));
    const sleep = vi.fn(() => {
      queueMicrotask(() => controller.abort());
      return new Promise<void>(() => {});
    });
    await expect(intercom.check(config, { ...ctx, signal: controller.signal, sleep })).rejects.toMatchObject({ code: "aborted" });
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
    expect(ctx.fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  });
});
