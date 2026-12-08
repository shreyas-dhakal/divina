import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ConnectorConfigError, ConnectorError, type ConnectorContext } from "../../src/connectors/types.js";
import connector from "../../src/connectors/confluence/index.js";
import { storageToMarkdown } from "../../src/connectors/confluence/storage-to-markdown.js";

const fx = (n: string): string => readFileSync(new URL(`./fixtures/confluence/${n}`, import.meta.url), "utf8");
const TOKEN = "SECRET-TOKEN-xyz";
const EMAIL = "bot@example.com";
const json = (body: string, init: ResponseInit = {}): Response =>
  new Response(body, { status: 200, headers: { "content-type": "application/json" }, ...init });

interface Call { url: URL; headers: Record<string, string> }
function ctxWith(handler: (url: URL, n: number) => Response, extra: Partial<ConnectorContext> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const ctx: ConnectorContext = {
    credentials: { token: TOKEN, extra: { email: EMAIL } },
    sleep: async (ms) => void sleeps.push(ms),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ url, headers: init?.headers as Record<string, string> });
      return handler(url, calls.length);
    }) as typeof fetch,
    ...extra,
  };
  return { ctx, calls, sleeps };
}
const cfg = connector.validateConfig({ site: "acme" });

describe("confluence config", () => {
  it("accepts good config and normalises site", () => {
    expect(connector.validateConfig({ site: "Acme.atlassian.net", spaceKey: "SUP", labels: ["Legal", "legal"] })).toEqual({
      site: "acme", spaceKey: "SUP", labels: ["legal"],
    });
    expect(connector.validateConfig({ site: "acme", spaceId: 98765 }).spaceId).toBe("98765");
  });
  it.each([
    [null], [{}], [{ site: "acme", extra: 1 }], [{ site: "evil.com" }], [{ site: "acme.evil.com" }],
    [{ site: "a/b" }], [{ site: "acme@evil.com" }], [{ site: "acme.atlassian.net.evil.com" }], [{ site: "-bad" }],
    [{ site: "acme", spaceKey: "A", spaceId: "1" }], [{ site: "acme", spaceId: "abc" }],
    [{ site: "acme", labels: "legal" }], [{ site: "acme", labels: ["a b"] }],
  ])("rejects bad config %j", (raw) => {
    expect(() => connector.validateConfig(raw)).toThrow(ConnectorConfigError);
  });
});

describe("confluence list", () => {
  it("sends Basic auth over https to the site host", async () => {
    const { ctx, calls } = ctxWith(() => json(fx("pages-2.json")));
    await connector.list(cfg, ctx);
    const expected = `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64")}`;
    expect(calls[0]!.headers["Authorization"]).toBe(expected);
    expect(calls[0]!.url.origin).toBe("https://acme.atlassian.net");
    expect(calls[0]!.url.pathname).toBe("/wiki/api/v2/pages");
    expect(calls[0]!.url.searchParams.get("body-format")).toBe("storage");
  });

  it("paginates across two pages via the _links.next cursor and maps documents", async () => {
    const { ctx, calls } = ctxWith((u) => json(u.searchParams.get("cursor") ? fx("pages-2.json") : fx("pages-1.json")));
    const p1 = await connector.list(cfg, ctx, { limit: 2 });
    expect(p1.items.map((i) => i.externalId)).toEqual(["1001", "1002"]);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = await connector.list(cfg, ctx, { limit: 2, cursor: p1.nextCursor });
    expect(p2.items.map((i) => i.externalId)).toEqual(["1003"]);
    expect(p2.nextCursor).toBeNull();
    expect(calls[1]!.url.searchParams.get("cursor")).toBe("eyJpZCI6IjEwMDIifQ==");

    const d = p1.items[0]!;
    expect(d).toMatchObject({
      title: "Refund Policy",
      mimeType: "text/markdown",
      updatedAt: "2025-03-02T10:15:00.000Z",
      url: "https://acme.atlassian.net/wiki/spaces/SUP/pages/1001/Refund+Policy",
    });
    expect(d.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(d.text).toContain("# Refunds");
    expect(d.text).toContain("**within 14 days** & notify you.");
    expect(d.text).toContain("- Bank [transfer](https://example.com/b)");
    expect(d.text).toContain("| Plan | SLA |");
    expect(d.text).toContain("```\nif (a < b) { x(); }\n```");
    expect(d.text).not.toContain("x.png");
  });

  it("with since sorts newest first and stops at older pages", async () => {
    const { ctx, calls } = ctxWith(() => json(fx("pages-1.json")));
    const page = await connector.list(cfg, ctx, { since: new Date("2025-02-15T00:00:00Z") });
    expect(calls[0]!.url.searchParams.get("sort")).toBe("-modified-date");
    expect(page.items.map((i) => i.externalId)).toEqual(["1001"]);
    expect(page.nextCursor).toBeNull();
  });

  it("resolves spaceKey to a space-id", async () => {
    const { ctx, calls } = ctxWith((u) => json(u.pathname.endsWith("/spaces") ? fx("spaces.json") : fx("pages-2.json")));
    await connector.list(connector.validateConfig({ site: "acme", spaceKey: "SUP" }), ctx);
    expect(calls[0]!.url.searchParams.get("keys")).toBe("SUP");
    expect(calls[1]!.url.searchParams.get("space-id")).toBe("98765");
  });

  it("filters by label", async () => {
    const { ctx } = ctxWith((u) => {
      if (u.pathname.endsWith("/labels")) return json(u.pathname.includes("/1001/") ? fx("labels-legal.json") : fx("labels-none.json"));
      return json(fx("pages-1.json"));
    });
    const page = await connector.list(connector.validateConfig({ site: "acme", labels: ["Legal"] }), ctx);
    expect(page.items.map((i) => i.externalId)).toEqual(["1001"]);
  });

  it("retries 429 honouring Retry-After then succeeds", async () => {
    const { ctx, sleeps, calls } = ctxWith((_u, n) => (n === 1 ? new Response("", { status: 429, headers: { "retry-after": "3" } }) : json(fx("pages-2.json"))));
    const page = await connector.list(cfg, ctx);
    expect(page.items).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([3000]);
  });

  it("gives up with rate_limited after bounded retries", async () => {
    const { ctx, calls } = ctxWith(() => new Response("", { status: 429 }));
    await expect(connector.list(cfg, ctx)).rejects.toMatchObject({ code: "rate_limited" });
    expect(calls).toHaveLength(4);
  });

  it("retries 5xx and surfaces upstream_error", async () => {
    const { ctx } = ctxWith(() => new Response("", { status: 503 }));
    await expect(connector.list(cfg, ctx)).rejects.toMatchObject({ code: "upstream_error" });
  });

  it.each([401, 403])("maps %i to auth_failed", async (status) => {
    const { ctx } = ctxWith(() => new Response("", { status }));
    await expect(connector.list(cfg, ctx)).rejects.toMatchObject({ code: "auth_failed" });
  });

  it("aborts via ctx.signal", async () => {
    const ac = new AbortController();
    ac.abort();
    const { ctx, calls } = ctxWith(() => json(fx("pages-2.json")), { signal: ac.signal });
    await expect(connector.list(cfg, ctx)).rejects.toMatchObject({ code: "aborted" });
    expect(calls).toHaveLength(0);
  });

  it("never leaks credentials in thrown errors", async () => {
    const encoded = Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64");
    const handlers: Array<() => Response | never> = [
      () => new Response(`echo ${TOKEN} ${encoded}`, { status: 401 }),
      () => new Response(`echo ${TOKEN}`, { status: 500 }),
      () => new Response(`echo ${TOKEN}`, { status: 429 }),
      () => new Response(`${TOKEN} not json`, { status: 200 }),
      () => { throw new Error(`boom ${TOKEN} ${encoded}`); },
    ];
    for (const h of handlers) {
      const { ctx } = ctxWith(h);
      for (const run of [() => connector.list(cfg, ctx), () => connector.check(cfg, ctx)]) {
        const err = await run().then(() => null, (e: unknown) => e);
        expect(err).toBeInstanceOf(ConnectorError);
        const msg = (err as Error).message + String((err as Error).stack?.split("\n")[0]);
        expect(msg).not.toContain(TOKEN);
        expect(msg).not.toContain(encoded);
        expect(msg).not.toContain(EMAIL);
      }
    }
  });

  it("fails auth_failed without email credential", async () => {
    const { ctx } = ctxWith(() => json("{}"), { credentials: { token: TOKEN } });
    await expect(connector.check(cfg, ctx)).rejects.toMatchObject({ code: "auth_failed" });
  });

  it("check makes one cheap authenticated call", async () => {
    const { ctx, calls } = ctxWith(() => json(fx("spaces.json")));
    await connector.check(cfg, ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.pathname).toBe("/wiki/api/v2/spaces");
    expect(calls[0]!.url.searchParams.get("limit")).toBe("1");
  });
});

describe("storageToMarkdown", () => {
  it("handles ordered lists, links by title and entities", () => {
    expect(storageToMarkdown("<ol><li>a</li><li>b</li></ol><p>See <ac:link><ri:page ri:content-title=\"Other\" /></ac:link>&nbsp;&#8212;ok</p>")).toBe(
      "1. a\n2. b\n\nSee Other —ok",
    );
  });
  it("returns empty string for empty body", () => {
    expect(storageToMarkdown("")).toBe("");
  });
});
