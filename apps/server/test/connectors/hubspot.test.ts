import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import connector from "../../src/connectors/hubspot/index.js";
import { ConnectorConfigError, ConnectorError, type ConnectorContext } from "../../src/connectors/types.js";

const SECRET = "pat-na1-SUPER-SECRET-TOKEN";
const fx = (n: string): string => readFileSync(new URL(`./fixtures/hubspot/${n}.json`, import.meta.url), "utf8");
const json = (body: string, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(body, { status, headers: { "content-type": "application/json", ...headers } });

interface Call { url: string; init: RequestInit }
function harness(responses: Array<Response | (() => Response)>, extra: Partial<ConnectorContext> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let i = 0;
  const ctx: ConnectorContext = {
    credentials: { token: SECRET },
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const r = responses[Math.min(i++, responses.length - 1)]!;
      return typeof r === "function" ? r() : r.clone();
    }) as typeof fetch,
    sleep: async (ms) => { sleeps.push(ms); },
    ...extra,
  };
  return { ctx, calls, sleeps };
}

const config = connector.validateConfig({ attributeMap: { plan: "plan", segment: "segment", region: "region" } });

describe("validateConfig", () => {
  it("applies defaults", () => {
    expect(connector.validateConfig({})).toEqual({ attributeMap: {}, opaque: true });
    expect(connector.validateConfig(undefined)).toEqual({ attributeMap: {}, opaque: true });
  });
  it("accepts a valid map", () => {
    expect(connector.validateConfig({ attributeMap: { tier__c: "plan" }, opaque: false })).toEqual({ attributeMap: { tier__c: "plan" }, opaque: false });
  });
  it.each([
    ["unknown key", { host: "evil.example" }],
    ["non-object", "x"],
    ["array", []],
    ["bad opaque", { opaque: "yes" }],
    ["bad map type", { attributeMap: [] }],
    ["bad property name", { attributeMap: { "Bad Name": "plan" } }],
    ["bad attribute key", { attributeMap: { a: "email" } }],
    ["duplicate target", { attributeMap: { a: "plan", b: "plan" } }],
  ])("rejects %s", (_n, raw) => {
    expect(() => connector.validateConfig(raw)).toThrow(ConnectorConfigError);
  });
});

describe("hubspot connector", () => {
  it("check() sends a bearer header to the fixed host", async () => {
    const h = harness([json(fx("companies-page2"))]);
    await connector.check(config, h.ctx);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url).toBe("https://api.hubapi.com/crm/v3/objects/companies?limit=1");
    expect((h.calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${SECRET}`);
    expect(h.calls[0]!.url).not.toContain(SECRET);
  });

  it("paginates across two pages and maps accounts", async () => {
    const h = harness([json(fx("companies-page1")), json(fx("companies-page2"))]);
    const p1 = await connector.list(config, h.ctx, { limit: 2 });
    expect(p1.nextCursor).toBe("513");
    expect(p1.items).toEqual([
      { externalRef: "512", attributes: { plan: "enterprise", region: "emea" }, updatedAt: "2025-03-01T10:15:00.000Z" },
      { externalRef: "513", attributes: { plan: "starter", segment: "smb" }, updatedAt: "2025-03-02T08:00:00.000Z" },
    ]);
    const u1 = new URL(h.calls[0]!.url);
    expect(u1.searchParams.get("limit")).toBe("2");
    expect(u1.searchParams.get("properties")).toBe("plan,segment,region");
    const p2 = await connector.list(config, h.ctx, { cursor: p1.nextCursor });
    expect(new URL(h.calls[1]!.url).searchParams.get("after")).toBe("513");
    expect(p2.nextCursor).toBeNull();
    expect(p2.items[0]!.externalRef).toBe("514");
  });

  it("omits displayName when opaque, includes it otherwise; caps limit", async () => {
    const h = harness([json(fx("companies-page1"))]);
    const open = connector.validateConfig({ attributeMap: { plan: "plan" }, opaque: false });
    const p = await connector.list(open, h.ctx, { limit: 5000 });
    expect(p.items[0]!.displayName).toBe("Acme Corp");
    const u = new URL(h.calls[0]!.url);
    expect(u.searchParams.get("limit")).toBe("100");
    expect(u.searchParams.get("properties")).toBe("plan,name");
    const o = await connector.list(config, h.ctx);
    expect(o.items.every((a) => !("displayName" in a))).toBe(true);
  });

  it("uses the search endpoint with a GTE filter for since, and paginates", async () => {
    const h = harness([json(fx("search-page1")), json(fx("search-page2"))]);
    const since = new Date("2025-03-03T00:00:00.000Z");
    const p1 = await connector.list(config, h.ctx, { since, limit: 1 });
    expect(h.calls[0]!.url).toBe("https://api.hubapi.com/crm/v3/objects/companies/search");
    expect(h.calls[0]!.init.method).toBe("POST");
    const body = JSON.parse(h.calls[0]!.init.body as string);
    expect(body.filterGroups[0].filters[0]).toEqual({ propertyName: "hs_lastmodifieddate", operator: "GTE", value: String(since.getTime()) });
    expect(body.limit).toBe(1);
    expect(body.after).toBeUndefined();
    expect(p1.nextCursor).toBe("1");
    const p2 = await connector.list(config, h.ctx, { since, cursor: p1.nextCursor });
    expect(JSON.parse(h.calls[1]!.init.body as string).after).toBe("1");
    expect(p2.items[0]!.externalRef).toBe("515");
    expect(p2.nextCursor).toBeNull();
  });

  it("retries 429 honouring Retry-After then succeeds", async () => {
    const h = harness([json("{}", 429, { "retry-after": "2" }), json(fx("companies-page2"))]);
    const p = await connector.list(config, h.ctx);
    expect(h.calls).toHaveLength(2);
    expect(h.sleeps).toEqual([2000]);
    expect(p.items).toHaveLength(1);
  });

  it("surfaces rate_limited and upstream_error after bounded retries", async () => {
    const a = harness([json("{}", 429)]);
    await expect(connector.list(config, a.ctx)).rejects.toMatchObject({ code: "rate_limited" });
    expect(a.calls).toHaveLength(4);
    const b = harness([json("oops", 503)]);
    await expect(connector.list(config, b.ctx)).rejects.toMatchObject({ code: "upstream_error" });
    expect(b.sleeps).toEqual([500, 1000, 2000]);
  });

  it.each([401, 403])("maps %i to auth_failed without retrying", async (status) => {
    const h = harness([json(`{"message":"bad token ${SECRET}"}`, status)]);
    const err = await connector.check(config, h.ctx).catch((e) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err.code).toBe("auth_failed");
    expect(h.calls).toHaveLength(1);
  });

  it("aborts via ctx.signal", async () => {
    const ac = new AbortController();
    ac.abort();
    const h = harness([json(fx("companies-page1"))], { signal: ac.signal });
    await expect(connector.list(config, h.ctx)).rejects.toMatchObject({ code: "aborted" });
    expect(h.calls).toHaveLength(0);
    const ac2 = new AbortController();
    const h2 = harness([], {
      signal: ac2.signal,
      fetch: (async () => { ac2.abort(); throw new DOMException("aborted", "AbortError"); }) as typeof fetch,
    });
    await expect(connector.check(config, h2.ctx)).rejects.toMatchObject({ code: "aborted" });
  });

  it("rejects malformed responses and cursors", async () => {
    const h = harness([json('{"nope":1}')]);
    await expect(connector.list(config, h.ctx)).rejects.toMatchObject({ code: "invalid_response" });
    await expect(connector.list(config, h.ctx, { cursor: "a&b=c" })).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("never leaks the credential in any thrown error", async () => {
    const cases: Array<Array<Response | (() => Response)>> = [
      [json(`{"x":"${SECRET}"}`, 401)],
      [json(`${SECRET}`, 500)],
      [json(`${SECRET}`, 429)],
      [json(`${SECRET}`, 404)],
      [json(`${SECRET}`, 418)],
      [json(`not json ${SECRET}`)],
      [() => { throw new Error(`connect failed ${SECRET}`); }],
    ];
    for (const responses of cases) {
      const h = harness(responses);
      const err = await connector.list(config, h.ctx).catch((e) => e);
      expect(err).toBeInstanceOf(ConnectorError);
      expect(String(err.message)).not.toContain(SECRET);
      expect(JSON.stringify(err)).not.toContain(SECRET);
    }
  });
});
