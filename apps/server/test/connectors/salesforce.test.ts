import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import salesforce from "../../src/connectors/salesforce/index.js";
import { ConnectorConfigError, ConnectorError, type ConnectorContext } from "../../src/connectors/types.js";

function fixture(name: string) {
  return JSON.parse(readFileSync(new URL(`./fixtures/salesforce/${name}.json`, import.meta.url), "utf8"));
}

const first = fixture("first");
const last = fixture("last");
const unauthorized = fixture("unauthorized");
const instanceHost = "example-team.my.salesforce.com";
const token = "fake-private-salesforce-token";
const queryPath = "/services/data/v60.0/query";

function config(overrides: Record<string, unknown> = {}) {
  return salesforce.validateConfig({ instanceHost, ...overrides });
}

function context(...responses: Response[]) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const response of responses) fetch.mockResolvedValueOnce(response);
  const sleep = vi.fn(async (_ms: number) => {});
  const ctx = { fetch, sleep, credentials: { token } } satisfies ConnectorContext;
  return ctx;
}

function requestUrl(ctx: ReturnType<typeof context>, call = 0) {
  return new URL(String(ctx.fetch.mock.calls[call]?.[0]));
}

describe("Salesforce connector", () => {
  it("defaults to opaque Account and normalizes an HTTPS origin", () => {
    expect(config({ instanceHost: "https://Example-Team.my.salesforce.com" })).toEqual({
      instanceHost, object: "Account", opaque: true, attributeMap: {},
    });
  });

  it.each([
    { unknown: true },
    { instanceHost: "http://example-team.my.salesforce.com" },
    { instanceHost: "example.my.salesforce.com.attacker.test" },
    { instanceHost: "https://example-team.my.salesforce.com:443" },
    { instanceHost: "https://example-team.my.salesforce.com@attacker.test" },
    { instanceHost: "https://example-team.my.salesforce.com/path" },
    { instanceHost: "example-team.my.salesforce.com\n" },
    { object: "Account WHERE Id != null" },
    { object: null },
    { opaque: "true" },
    { attributeMap: [] },
    { attributeMap: { "Owner.Name": "owner" } },
    { attributeMap: { "Plan__c\n": "plan" } },
    { attributeMap: { Plan__c: 123 } },
    { attributeMap: { Plan__c: "" } },
    { attributeMap: { Type: "plan", Plan__c: "plan" } },
  ])("rejects invalid config %j", (overrides) => {
    expect(() => config(overrides)).toThrow(ConnectorConfigError);
  });

  it("checks the configured query with a one-record authenticated HTTPS GET", async () => {
    const ctx = context(Response.json({ totalSize: 0, done: true, records: [] }));
    const controller = new AbortController();
    await salesforce.check(
      config({ object: "Customer__c", attributeMap: { Tier__c: "plan" }, opaque: false }),
      { ...ctx, signal: controller.signal },
    );
    const url = requestUrl(ctx);
    expect(url.origin).toBe(`https://${instanceHost}`);
    expect(url.pathname).toBe(queryPath);
    expect(url.searchParams.get("q")).toBe("SELECT Id, SystemModstamp, Name, Tier__c FROM Customer__c LIMIT 1");
    const options = ctx.fetch.mock.calls[0]?.[1];
    expect(options).toMatchObject({ method: "GET", redirect: "error", signal: controller.signal });
    expect(new Headers(options?.headers).get("Authorization")).toBe(`Bearer ${token}`);
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });

  it("maps only selected attributes and follows the nextRecordsUrl", async () => {
    const ctx = context(Response.json(first), Response.json(last));
    const cfg = config({
      attributeMap: { Plan__c: "plan", AnnualRevenue: "revenue", Active__c: "active", Region__c: "region" },
      opaque: false,
    });
    const page = await salesforce.list(cfg, ctx);
    expect(page.items[0]).toEqual({
      externalRef: "001000000000001AAA",
      attributes: { plan: "enterprise", revenue: "25000", active: "false" },
      displayName: "Aurora Foods",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBeTruthy();
    const next = await salesforce.list(cfg, ctx, { cursor: page.nextCursor });
    expect(requestUrl(ctx, 1).pathname).toBe(first.nextRecordsUrl);
    expect(requestUrl(ctx, 1).search).toBe("");
    expect(next).toEqual({
      items: [{
        externalRef: "001000000000003AAA",
        attributes: { plan: "standard", region: "APAC" },
        displayName: "Wayfarer Tools",
        updatedAt: "2026-01-01T00:00:02.000Z",
      }],
      nextCursor: null,
    });
  });

  it("queries since inclusively and applies fractional precision across pages", async () => {
    const ctx = context(Response.json(first), Response.json({
      ...last,
      totalSize: 4,
      records: [
        { ...last.records[0], SystemModstamp: "2026-01-01T00:00:00.100+0000" },
        { ...last.records[0], Id: "001000000000004AAA", SystemModstamp: "2026-01-01T00:00:00.125+0000" },
      ],
    }));
    const cfg = config({ attributeMap: { Plan__c: "plan" } });
    const page = await salesforce.list(cfg, ctx, { since: new Date("2026-01-01T00:00:00.125Z") });
    expect(requestUrl(ctx).searchParams.get("q")).toBe(
      "SELECT Id, SystemModstamp, Plan__c FROM Account WHERE SystemModstamp >= 2026-01-01T00:00:00Z ORDER BY Id",
    );
    expect(page.items).toEqual([{
      externalRef: "001000000000002AAA",
      attributes: { plan: "starter" },
      updatedAt: "2026-01-01T00:00:01.000Z",
    }]);
    const next = await salesforce.list(cfg, ctx, { cursor: page.nextCursor });
    expect(next.items.map((item) => item.externalRef)).toEqual(["001000000000004AAA"]);
  });

  it("caps oversized batches and resumes at the first unreturned locator row", async () => {
    const ctx = context(
      Response.json(first),
      Response.json({ ...first, records: first.records.slice(1) }),
      Response.json(last),
    );
    const cfg = config();
    const one = await salesforce.list(cfg, ctx, { limit: 1 });
    const two = await salesforce.list(cfg, ctx, { limit: 1, cursor: one.nextCursor });
    const three = await salesforce.list(cfg, ctx, { limit: 1, cursor: two.nextCursor });
    expect(requestUrl(ctx, 1).pathname).toBe(`${queryPath}/0r82211CelDTLqEAEX-1`);
    expect(requestUrl(ctx, 2).pathname).toBe(first.nextRecordsUrl);
    expect([one, two, three].map((page) => page.items.map((item) => item.externalRef))).toEqual([
      ["001000000000001AAA"], ["001000000000002AAA"], ["001000000000003AAA"],
    ]);
    expect(three.nextCursor).toBeNull();
  });

  it("continues an oversized final first batch with the last returned Id", async () => {
    const ctx = context(
      Response.json({ totalSize: 2, done: true, records: first.records }),
      Response.json({ totalSize: 1, done: true, records: first.records.slice(1) }),
    );
    const cfg = config();
    const one = await salesforce.list(cfg, ctx, { limit: 1 });
    const two = await salesforce.list(cfg, ctx, { limit: 1, cursor: one.nextCursor });
    expect(requestUrl(ctx, 1).searchParams.get("q")).toBe(
      "SELECT Id, SystemModstamp FROM Account WHERE Id > '001000000000001AAA' ORDER BY Id",
    );
    expect(two.items.map((item) => item.externalRef)).toEqual(["001000000000002AAA"]);
    expect(two.nextCursor).toBeNull();
  });

  it("honors Retry-After before retrying a rate limit", async () => {
    const ctx = context(
      Response.json([], { status: 429, headers: { "Retry-After": "2" } }),
      Response.json(last),
    );
    await expect(salesforce.list(config(), ctx)).resolves.toMatchObject({ nextCursor: null });
    expect(ctx.sleep).toHaveBeenCalledWith(2000);
    expect(ctx.fetch).toHaveBeenCalledTimes(2);
  });

  it("honors a Retry-After date and bounds upstream retries", async () => {
    const busy = () => Response.json([], {
      status: 503,
      headers: { "Retry-After": "Thu, 01 Jan 2026 00:00:03 GMT" },
    });
    const ctx = context(busy(), busy(), busy());
    await expect(salesforce.list(config(), { ...ctx, now: () => new Date("2026-01-01T00:00:00Z") }))
      .rejects.toMatchObject({ code: "upstream_error", retryAfterMs: 3000 });
    expect(ctx.sleep.mock.calls).toEqual([[3000], [3000]]);
    expect(ctx.fetch).toHaveBeenCalledTimes(3);
  });

  it("reports a rate limit when Retry-After exceeds the in-process wait budget", async () => {
    const ctx = context(Response.json([], { status: 429, headers: { "Retry-After": "60" } }));
    await expect(salesforce.list(config(), ctx))
      .rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 60_000 });
    expect(ctx.sleep).not.toHaveBeenCalled();
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])("maps authorization failure %s without echoing the response", async (status) => {
    const ctx = context(Response.json([{ ...unauthorized[0], message: token }], { status }));
    const error = await salesforce.check(config(), ctx).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ConnectorError);
    expect(error).toMatchObject({ code: "auth_failed" });
    expect(String(error)).not.toContain(token);
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });

  it("redacts transport errors and abort reasons", async () => {
    const ctx = context();
    ctx.fetch.mockRejectedValueOnce(new Error(token));
    const error = await salesforce.list(config(), ctx).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: "upstream_error" });
    expect(String(error)).not.toContain(token);

    const controller = new AbortController();
    controller.abort(token);
    const aborted = await salesforce.list(config(), { ...ctx, signal: controller.signal })
      .catch((reason: unknown) => reason);
    expect(aborted).toMatchObject({ code: "aborted" });
    expect(String(aborted)).not.toContain(token);
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });

  it("aborts during backoff even if the injected sleep is pending", async () => {
    const ctx = context(Response.json([], { status: 429 }));
    const controller = new AbortController();
    ctx.sleep.mockImplementation(() => {
      queueMicrotask(() => controller.abort());
      return new Promise<void>(() => {});
    });
    await expect(salesforce.list(config(), { ...ctx, signal: controller.signal }))
      .rejects.toMatchObject({ code: "aborted" });
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    "https://other.my.salesforce.com/services/data/v60.0/query/locator-2",
    "//attacker.test/services/data/v60.0/query/locator-2",
    "/services/data/v60.0/query/../limits",
  ])("rejects unsafe next paths as input and in Salesforce responses", async (nextRecordsUrl) => {
    const ctx = context(Response.json({ ...first, nextRecordsUrl }));
    const cfg = config();
    await expect(salesforce.list(cfg, ctx, { cursor: nextRecordsUrl }))
      .rejects.toMatchObject({ code: "invalid_response" });
    expect(ctx.fetch).not.toHaveBeenCalled();
    await expect(salesforce.list(cfg, ctx)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("rejects invalid since values without sending a request", async () => {
    const ctx = context();
    await expect(salesforce.list(config(), ctx, { since: new Date(NaN) }))
      .rejects.toMatchObject({ code: "invalid_response" });
    expect(ctx.fetch).not.toHaveBeenCalled();
  });

  it("rejects a record ID that contains an email address", async () => {
    const ctx = context(Response.json({
      ...last,
      records: [{ ...last.records[0], Id: "sales@example.test" }],
    }));
    await expect(salesforce.list(config(), ctx)).rejects.toMatchObject({ code: "invalid_response" });
  });
});
