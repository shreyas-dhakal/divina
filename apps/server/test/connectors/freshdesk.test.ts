import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import freshdesk from "../../src/connectors/freshdesk/index.js";
import { ConnectorConfigError, type ConnectorContext } from "../../src/connectors/types.js";

const token = "freshdesk-test-secret";
const authorization = `Basic ${Buffer.from(`${token}:X`).toString("base64")}`;
const tenant = "https://example-team.freshdesk.com";
const config = { subdomain: "example-team" };
const page1 = fixture(1);
const page2 = fixture(2);

function fixture(page: number): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/freshdesk/page-${page}.json`, import.meta.url), "utf8"));
}

function context(fetch: ConnectorContext["fetch"]): ConnectorContext {
  return { fetch, credentials: { token } };
}

describe("Freshdesk", () => {
  it("validates and normalizes the tenant and accepts optional tags", () => {
    expect(freshdesk.validateConfig({ subdomain: "Example-Team", tags: ["support tier"] })).toEqual({
      subdomain: "example-team",
      tags: ["support tier"],
    });
    expect(freshdesk.validateConfig(config)).toEqual(config);
  });

  it.each([
    null, [], {}, { ...config, apiKey: token }, { subdomain: "example-team.freshdesk.com" },
    { subdomain: "https://example-team" }, { subdomain: "127.0.0.1" }, { subdomain: "test@other" },
    { subdomain: "test:8080" }, { subdomain: "-test" }, { subdomain: "test\n" }, { subdomain: "a".repeat(64) },
    { ...config, tags: "support" }, { ...config, tags: [1] }, { ...config, tags: [" "] },
  ])("rejects invalid config %# without echoing its contents", (raw) => {
    const validate = () => freshdesk.validateConfig(raw);
    expect(validate).toThrow(ConnectorConfigError);
    expect(validate).not.toThrow(token);
  });

  it("checks access with a one-ticket GET and Basic API-key auth", async () => {
    const fetch = vi.fn<ConnectorContext["fetch"]>().mockResolvedValue(Response.json([]));
    await freshdesk.check(config, context(fetch));

    const [input, init] = fetch.mock.calls[0]!;
    const url = new URL(String(input));
    expect(url.origin + url.pathname).toBe(`${tenant}/api/v2/tickets`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ per_page: "1", page: "1" });
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe(authorization);
  });

  it("requests descriptions and updated_since, maps tickets, and continues across full pages", async () => {
    const fetch = vi.fn<ConnectorContext["fetch"]>()
      .mockResolvedValueOnce(Response.json(page1, {
        headers: { Link: `< ${tenant}/api/v2/tickets?page=2&per_page=2>;rel="next"` },
      }))
      .mockResolvedValueOnce(Response.json(page2));
    const ctx = context(fetch);
    const since = new Date("2026-01-01T08:00:00.000Z");
    const first = await freshdesk.list(config, ctx, { since, limit: 2 });

    expect(first.items).toEqual([{
      externalId: "42",
      subject: "Export availability",
      body: "Can we export & retain reports?",
      requesterRef: "50000067379",
      url: `${tenant}/a/tickets/42`,
      tags: ["compliance", "exports"],
      createdAt: "2025-12-28T12:00:00Z",
    }]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await freshdesk.list(config, ctx, { since, limit: 2, cursor: first.nextCursor });
    expect(second.items.map((item) => item.externalId)).toEqual(["39"]);
    expect(second.nextCursor).toBeNull();
    expect(fetch.mock.calls.map(([input]) => Object.fromEntries(new URL(String(input)).searchParams))).toEqual(
      ["1", "2"].map((page) => ({ page, per_page: "2", include: "description", updated_since: since.toISOString() })),
    );
  });

  it("continues past a filtered page and constructs the next URL locally", async () => {
    const fetch = vi.fn<ConnectorContext["fetch"]>()
      .mockResolvedValueOnce(Response.json(page1, {
        headers: { Link: '<https://other.example.test/?page=99>; rel="next"' },
      }))
      .mockResolvedValueOnce(Response.json(page2));
    const ctx = context(fetch);
    const taggedConfig = { ...config, tags: ["access"] };
    const first = await freshdesk.list(taggedConfig, ctx, { limit: 500 });
    expect(first.items).toEqual([]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await freshdesk.list(taggedConfig, ctx, { limit: 500, cursor: first.nextCursor });
    expect(second.items.map((item) => item.externalId)).toEqual(["39"]);
    expect(second.nextCursor).toBeNull();
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      `${tenant}/api/v2/tickets?page=1&per_page=100&include=description`,
      `${tenant}/api/v2/tickets?page=2&per_page=100&include=description`,
    ]);
  });

  it("rejects malformed cursors before sending credentials", async () => {
    const fetch = vi.fn<ConnectorContext["fetch"]>();
    await expect(freshdesk.list(config, context(fetch), { cursor: token })).rejects.toMatchObject({
      code: "invalid_response",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("omits a requester reference if the upstream field contains an email", async () => {
    const records = page1 as Record<string, unknown>[];
    const fetch = vi.fn<ConnectorContext["fetch"]>().mockResolvedValue(
      Response.json([{ ...records[0], requester_id: "customer@example.test" }]),
    );
    const { items } = await freshdesk.list(config, context(fetch));
    expect(items[0]).not.toHaveProperty("requesterRef");
  });

  it("honors Retry-After and retries 429, then backs off on 503", async () => {
    const fetch = vi.fn<ConnectorContext["fetch"]>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "2" } }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(page1));
    const sleep = vi.fn(async (_ms: number) => {});
    const result = await freshdesk.list(config, { ...context(fetch), sleep });
    expect(result.items).toHaveLength(1);
    expect(sleep.mock.calls).toEqual([[2000], [500]]);
  });

  it("uses the injected clock for HTTP-date delays and surfaces longer delays to the caller", async () => {
    const now = () => new Date("2026-01-01T00:00:00.000Z");
    const retryAt = new Date("2026-01-01T00:01:00.000Z").toUTCString();
    const fetch = vi.fn<ConnectorContext["fetch"]>().mockResolvedValue(
      new Response(null, { status: 429, headers: { "Retry-After": retryAt } }),
    );
    const sleep = vi.fn(async (_ms: number) => {});
    await expect(freshdesk.check(config, { ...context(fetch), now, sleep })).rejects.toMatchObject({
      code: "rate_limited", retryAfterMs: 60_000,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429, 503])("sanitizes HTTP %i errors and bounds retries", async (status) => {
    const fetch = vi.fn<ConnectorContext["fetch"]>().mockImplementation(async () =>
      Response.json({ message: token, authorization }, { status }));
    const sleep = vi.fn(async (_ms: number) => {});
    const code = status === 429 ? "rate_limited" : status === 503 ? "upstream_error" : "auth_failed";
    const result = freshdesk.list(config, { ...context(fetch), sleep });
    await expect(result).rejects.toMatchObject({ code });
    await expect(result).rejects.not.toThrow(token);
    await expect(result).rejects.not.toThrow(authorization);
    expect(fetch).toHaveBeenCalledTimes(status >= 429 ? 3 : 1);
  });

  it("sanitizes fetch and JSON parsing failures", async () => {
    const fetch = vi.fn<ConnectorContext["fetch"]>()
      .mockRejectedValueOnce(new Error(authorization))
      .mockResolvedValueOnce(new Response(token));
    const networkError = freshdesk.list(config, context(fetch));
    await expect(networkError).rejects.toMatchObject({ code: "upstream_error" });
    await expect(networkError).rejects.not.toThrow(authorization);
    const parseError = freshdesk.list(config, context(fetch));
    await expect(parseError).rejects.toMatchObject({ code: "invalid_response" });
    await expect(parseError).rejects.not.toThrow(token);
  });

  it("aborts before fetching, without exposing the abort reason", async () => {
    const fetch = vi.fn<ConnectorContext["fetch"]>();
    const signal = AbortSignal.abort(token);
    const result = freshdesk.list(config, { ...context(fetch), signal });
    await expect(result).rejects.toMatchObject({ code: "aborted" });
    await expect(result).rejects.not.toThrow(token);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("forwards the signal to fetch and interrupts an in-progress retry wait", async () => {
    const controller = new AbortController();
    const fetch = vi.fn<ConnectorContext["fetch"]>()
      .mockResolvedValue(new Response(null, { status: 503 }));
    const sleep = vi.fn(() => {
      controller.abort(token);
      return new Promise<void>(() => {});
    });
    const result = freshdesk.list(config, { ...context(fetch), signal: controller.signal, sleep });
    await expect(result).rejects.toMatchObject({ code: "aborted" });
    expect(fetch.mock.calls[0]![1]?.signal).toBe(controller.signal);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
