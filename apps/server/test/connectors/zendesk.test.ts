import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import zendesk from "../../src/connectors/zendesk/index.js";
import { ConnectorConfigError, ConnectorError, type ConnectorContext } from "../../src/connectors/types.js";

const fx = (name: string): string =>
  readFileSync(new URL(`./fixtures/zendesk/${name}.json`, import.meta.url), "utf8");

const TOKEN = "s3cr3t-api-token-xyz";
const EMAIL = "agent@example.com";

interface Call { url: string; headers: Record<string, string>; }

function makeCtx(responder: (call: Call, n: number) => Response | Promise<Response>, extra: Partial<ConnectorContext> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const ctx: ConnectorContext = {
    credentials: { token: TOKEN, extra: { email: EMAIL } },
    sleep: async (ms) => { sleeps.push(ms); },
    fetch: (async (input: unknown, init?: RequestInit) => {
      const call = { url: String(input), headers: { ...(init?.headers as Record<string, string>) } };
      calls.push(call);
      return responder(call, calls.length);
    }) as typeof fetch,
    ...extra,
  };
  return { ctx, calls, sleeps };
}

const json = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "application/json", ...headers } });

const cfg = zendesk.validateConfig({ subdomain: "acme" });

describe("zendesk validateConfig", () => {
  it("accepts good config and normalises", () => {
    expect(zendesk.validateConfig({ subdomain: " Acme ", tags: ["a", "a", "b"] })).toEqual({ subdomain: "acme", tags: ["a", "b"] });
    expect(zendesk.validateConfig({ subdomain: "my-co" })).toEqual({ subdomain: "my-co" });
  });
  it.each([
    [null], ["x"], [[]], [{}], [{ subdomain: 5 }], [{ subdomain: "a.b" }], [{ subdomain: "evil.com/x" }],
    [{ subdomain: "acme.zendesk.com" }], [{ subdomain: "https://acme" }], [{ subdomain: "-a" }], [{ subdomain: "a@b" }],
    [{ subdomain: "acme", extra: 1 }], [{ subdomain: "acme", tags: "x" }], [{ subdomain: "acme", tags: [1] }],
    [{ subdomain: "acme", tags: ["has space"] }], [{ subdomain: "a".repeat(64) }],
  ])("rejects %j", (raw) => {
    expect(() => zendesk.validateConfig(raw)).toThrow(ConnectorConfigError);
  });
});

describe("zendesk connector", () => {
  it("has identity", () => {
    expect(zendesk.id).toBe("zendesk");
    expect(zendesk.kind).toBe("tickets");
  });

  it("sends Basic email/token auth to the fixed host", async () => {
    const { ctx, calls } = makeCtx(() => json(fx("users-me")));
    await zendesk.check(cfg, ctx);
    expect(calls[0]!.url).toBe("https://acme.zendesk.com/api/v2/users/me.json");
    const expected = "Basic " + Buffer.from(`${EMAIL}/token:${TOKEN}`).toString("base64");
    expect(calls[0]!.headers.Authorization).toBe(expected);
  });

  it("paginates across pages, skips deleted, maps fields, never emits email", async () => {
    const { ctx, calls } = makeCtx((c) => json(c.url.includes("cursor=CUR2") ? fx("tickets-page2") : fx("tickets-page1")));
    const p1 = await zendesk.list(cfg, ctx, { limit: 2 });
    expect(p1.nextCursor).toBe("CUR2");
    expect(p1.items).toEqual([{
      externalId: "101",
      subject: "Refund not processed",
      body: "I cancelled within 30 days and have not been refunded.",
      url: "https://acme.zendesk.com/agent/tickets/101",
      tags: ["refund", "billing"],
      createdAt: "2026-11-01T10:00:00Z",
      requesterRef: "90001",
    }]);
    const p2 = await zendesk.list(cfg, ctx, { cursor: p1.nextCursor });
    expect(p2.nextCursor).toBeNull();
    expect(p2.items.map((i) => i.externalId)).toEqual(["103"]);
    expect(JSON.stringify([p1, p2])).not.toContain("@");
    expect(calls[0]!.url).toContain("per_page=2");
    expect(calls[0]!.url).toContain("start_time=0");
    expect(calls[1]!.url).toContain("cursor=CUR2");
    expect(calls[1]!.url).not.toContain("start_time");
  });

  it("passes since as unix start_time", async () => {
    const { ctx, calls } = makeCtx(() => json(fx("tickets-page2")));
    await zendesk.list(cfg, ctx, { since: new Date("2026-11-01T00:00:00Z") });
    expect(calls[0]!.url).toContain(`start_time=${Date.parse("2026-11-01T00:00:00Z") / 1000}`);
  });

  it("caps limit at 1000", async () => {
    const { ctx, calls } = makeCtx(() => json(fx("tickets-page2")));
    await zendesk.list(cfg, ctx, { limit: 99999 });
    expect(calls[0]!.url).toContain("per_page=1000");
  });

  it("applies the tags allowlist", async () => {
    const c = zendesk.validateConfig({ subdomain: "acme", tags: ["sla"] });
    const { ctx } = makeCtx(() => json(fx("tickets-page1")));
    const page = await zendesk.list(c, ctx);
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBe("CUR2");
  });

  it("retries 429 honouring Retry-After, then succeeds", async () => {
    const { ctx, calls, sleeps } = makeCtx((_c, n) => (n === 1 ? json("{}", 429, { "retry-after": "7" }) : json(fx("tickets-page2"))));
    const page = await zendesk.list(cfg, ctx);
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([7000]);
    expect(page.items).toHaveLength(1);
  });

  it("retries 5xx then gives up with upstream_error", async () => {
    const { ctx, calls } = makeCtx(() => json("{}", 503));
    await expect(zendesk.list(cfg, ctx)).rejects.toMatchObject({ code: "upstream_error" });
    expect(calls).toHaveLength(4);
  });

  it("surfaces rate_limited after bounded retries", async () => {
    const { ctx } = makeCtx(() => json("{}", 429, { "retry-after": "1" }));
    await expect(zendesk.list(cfg, ctx)).rejects.toMatchObject({ code: "rate_limited" });
  });

  it.each([401, 403])("maps %i to auth_failed without retry", async (status) => {
    const { ctx, calls } = makeCtx(() => json("{}", status));
    await expect(zendesk.check(cfg, ctx)).rejects.toMatchObject({ code: "auth_failed" });
    expect(calls).toHaveLength(1);
  });

  it("aborts via ctx.signal", async () => {
    const ac = new AbortController();
    ac.abort();
    const { ctx, calls } = makeCtx(() => json(fx("tickets-page2")), { signal: ac.signal });
    await expect(zendesk.list(cfg, ctx)).rejects.toMatchObject({ code: "aborted" });
    expect(calls).toHaveLength(0);
  });

  it("aborts when fetch rejects after abort", async () => {
    const ac = new AbortController();
    const { ctx } = makeCtx(() => { ac.abort(); throw new Error("AbortError"); }, { signal: ac.signal });
    await expect(zendesk.list(cfg, ctx)).rejects.toMatchObject({ code: "aborted" });
  });

  it("rejects malformed responses", async () => {
    const { ctx } = makeCtx(() => json('{"nope":1}'));
    await expect(zendesk.list(cfg, ctx)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("never leaks credentials in thrown errors", async () => {
    const statuses = [401, 403, 404, 429, 500, 418];
    for (const status of statuses) {
      const { ctx } = makeCtx(() => json("{}", status, { "retry-after": "0" }));
      for (const op of [() => zendesk.check(cfg, ctx), () => zendesk.list(cfg, ctx)]) {
        const err = await op().then(() => null, (e: unknown) => e);
        expect(err).toBeInstanceOf(ConnectorError);
        const text = String((err as Error).message) + String((err as Error).stack);
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain(EMAIL);
        expect(text).not.toContain(Buffer.from(`${EMAIL}/token:${TOKEN}`).toString("base64"));
      }
    }
    const netFail = makeCtx(() => { throw new Error(`boom ${TOKEN}`); });
    const err = await zendesk.list(cfg, netFail.ctx).then(() => null, (e: unknown) => e as Error);
    expect(err!.message).not.toContain(TOKEN);
    const noEmail = makeCtx(() => json("{}"), { credentials: { token: TOKEN } });
    await expect(zendesk.check(cfg, noEmail.ctx)).rejects.toMatchObject({ code: "auth_failed" });
  });
});
