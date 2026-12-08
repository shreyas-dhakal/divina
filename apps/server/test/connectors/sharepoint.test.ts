import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import sharepoint from "../../src/connectors/sharepoint/index.js";
import { ConnectorConfigError } from "../../src/connectors/types.js";

const graph = "https://graph.microsoft.com/v1.0";
const token = "fixture-access-token";
const siteId = "contoso.sharepoint.com,11111111-1111-1111-1111-111111111111,22222222-2222-2222-2222-222222222222";
const site = `${graph}/sites/${siteId}/drive`;
const drive = `${graph}/drives/b!library`;
const siteConfig = { siteId, folderPath: "Legal Docs/EU & UK" };
const driveConfig = { driveId: "b!library", folderPath: "/Legal Docs/" };
const folderRoute = `${drive}/root:/Legal%20Docs`;

function fixture(name: string): Buffer {
  return readFileSync(new URL(`./fixtures/sharepoint/${name}`, import.meta.url));
}

function jsonFixture(name: string): Response {
  return new Response(new Uint8Array(fixture(name)), { headers: { "content-type": "application/json" } });
}

function fake(...responses: Array<Response | Error>) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    const response = responses.shift();
    if (response instanceof Error) throw response;
    if (!response) throw new Error("Unexpected request");
    return response;
  });
  return { fetch, credentials: { token }, sleep: vi.fn(async (_ms: number) => {}) };
}

describe("SharePoint connector", () => {
  it("validates the config, using root and all formats by default", () => {
    expect(sharepoint.validateConfig({ siteId })).toEqual({
      siteId, folderPath: "", extensions: [".txt", ".md", ".docx"],
    });
    expect(sharepoint.validateConfig({ ...driveConfig, extensions: [".MD"] })).toEqual({
      driveId: "b!library", folderPath: "Legal Docs", extensions: [".md"],
    });
  });

  it.each([
    null, [], {}, { siteId, driveId: "b!library" }, { siteId: undefined, driveId: "b!library" },
    { siteId, host: "https://example.test" }, { siteId: "https://example.test" },
    { driveId: ".." }, { driveId: "drive/path" }, { siteId, folderPath: "Legal/../Secret" },
    { siteId, folderPath: "Legal//Sub" }, { siteId, folderPath: 1 },
    { siteId, extensions: [] }, { siteId, extensions: [".exe"] }, { siteId, extensions: ".txt" },
  ])("rejects invalid configuration %#", (config) => {
    expect(() => sharepoint.validateConfig(config)).toThrow(ConnectorConfigError);
  });

  it("checks folder access with one authenticated metadata GET", async () => {
    const ctx = fake(jsonFixture("folder.json"));
    await sharepoint.check(sharepoint.validateConfig(driveConfig), ctx);
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
    expect(ctx.fetch).toHaveBeenCalledWith(
      `${folderRoute}?%24select=id%2Cfolder`,
      expect.objectContaining({ method: "GET", headers: { Authorization: `Bearer ${token}` }, redirect: "manual" }),
    );
  });

  it("maps Markdown and text, extracts a DOCX, and follows nextLink across pages", async () => {
    const config = sharepoint.validateConfig(siteConfig);
    const ctx = fake(
      jsonFixture("children-first.json"), new Response("# Policy"),
      jsonFixture("children-second.json"), new Response("Notes"), new Response(new Uint8Array(fixture("terms.docx"))),
    );
    const first = await sharepoint.list(config, ctx, { limit: 4 });
    expect(first.items).toEqual([{
      externalId: "01POLICY", title: "Policy.MD", url: "https://contoso.sharepoint.com/sites/Legal/Policy.MD",
      text: "# Policy", mimeType: "text/markdown", updatedAt: "2025-06-01T10:00:00Z",
      contentHash: createHash("sha256").update("# Policy").digest("hex"),
    }]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await sharepoint.list(config, ctx, { cursor: first.nextCursor, limit: 4 });
    expect(second.nextCursor).toBeNull();
    expect(second.items.map(({ externalId, text, mimeType }) => ({ externalId, text, mimeType }))).toEqual([
      { externalId: "01NOTES", text: "Notes", mimeType: "text/plain" },
      { externalId: "01TERMS", text: "A & B 😀\tterms\nSecond line\nEnd", mimeType: "text/plain" },
    ]);
    const urls = ctx.fetch.mock.calls.map(([url]) => String(url));
    expect(urls.map((url) => decodeURI(url.split("?")[0]!))).toEqual([
      `${site}/root:/Legal Docs/EU %26 UK:/children`, `${site}/items/01POLICY/content`,
      `${site}/root:/Legal Docs/EU %26 UK:/children`, `${site}/items/01NOTES/content`, `${site}/items/01TERMS/content`,
    ]);
    expect(new URL(urls[0]!).searchParams.get("$top")).toBe("4");
    expect(new URL(urls[2]!).searchParams.get("$skiptoken")).toBe("page-two");
  });

  it("resumes an oversized Graph page without skipping matching documents", async () => {
    const config = sharepoint.validateConfig({ ...siteConfig, extensions: [".txt", ".docx"] });
    const ctx = fake(
      jsonFixture("children-second.json"), new Response("Notes"),
      jsonFixture("children-second.json"), new Response(new Uint8Array(fixture("terms.docx"))),
    );
    const first = await sharepoint.list(config, ctx, { limit: 1 });
    expect(first.items.map((item) => item.externalId)).toEqual(["01NOTES"]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await sharepoint.list(config, ctx, { cursor: first.nextCursor, limit: 1 });
    expect(second.items.map((item) => item.externalId)).toEqual(["01TERMS"]);
    expect(second.nextCursor).toBeNull();
  });

  it("resolves the folder ID and lists its children for a driveId", async () => {
    const config = sharepoint.validateConfig({ ...driveConfig, extensions: [".txt"] });
    const ctx = fake(jsonFixture("folder.json"), jsonFixture("children-second.json"), new Response("Notes"));
    const page = await sharepoint.list(config, ctx, { limit: 500 });
    expect(page.items.map((item) => item.externalId)).toEqual(["01NOTES"]);
    const url = new URL(String(ctx.fetch.mock.calls[1]?.[0]));
    expect(url.pathname).toBe("/v1.0/drives/b!library/items/01FOLDER/children");
    expect(url.searchParams.get("$top")).toBe("200");
    expect(ctx.fetch).toHaveBeenCalledTimes(3);
  });

  it("uses a drive delta timestamp, retains scope on resume, and ends at deltaLink", async () => {
    const config = sharepoint.validateConfig(driveConfig);
    const ctx = fake(
      jsonFixture("folder.json"), jsonFixture("delta-first.json"), new Response("# Policy"),
      jsonFixture("delta-second.json"), new Response("Notes"),
    );
    const since = new Date("2025-06-01T00:00:00Z");
    const first = await sharepoint.list(config, ctx, { since });
    const second = await sharepoint.list(config, ctx, { cursor: first.nextCursor });
    expect(first.items.map((item) => item.externalId)).toEqual(["01POLICY"]);
    expect(second.items.map((item) => item.externalId)).toEqual(["01NOTES"]);
    expect(second.nextCursor).toBeNull();
    const urls = ctx.fetch.mock.calls.map(([url]) => String(url));
    expect(urls.map((url) => new URL(url).pathname)).toEqual([
      "/v1.0/drives/b!library/root:/Legal%20Docs",
      "/v1.0/drives/b!library/root/delta", "/v1.0/drives/b!library/items/01POLICY/content",
      "/v1.0/drives/b!library/root/delta(token='page-two')", "/v1.0/drives/b!library/items/01NOTES/content",
    ]);
    expect(new URL(urls[1]!).searchParams.get("token")).toBe(since.toISOString());
  });

  it("retries 429 and 5xx using both Retry-After formats", async () => {
    const ctx = {
      ...fake(
        new Response("rate limit", { status: 429, headers: { "Retry-After": "2" } }),
        new Response("unavailable", { status: 503, headers: { "Retry-After": "Sun, 01 Jun 2025 00:00:04 GMT" } }),
        jsonFixture("folder.json"),
      ),
      now: () => new Date("2025-06-01T00:00:00Z"),
    };
    await sharepoint.check(sharepoint.validateConfig(driveConfig), ctx);
    expect(ctx.fetch).toHaveBeenCalledTimes(3);
    expect(ctx.sleep.mock.calls).toEqual([[2000], [4000]]);
  });

  it("surfaces a rate limit without retrying sooner than a long Retry-After", async () => {
    const ctx = fake(new Response(token, { status: 429, headers: { "Retry-After": "120" } }));
    await expect(sharepoint.check(sharepoint.validateConfig(driveConfig), ctx)).rejects.toMatchObject({
      code: "rate_limited", retryAfterMs: 120_000,
    });
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
    expect(ctx.sleep).not.toHaveBeenCalled();
  });

  it("bounds retries for repeated 5xx responses", async () => {
    const ctx = fake(...Array.from({ length: 3 }, () => new Response(token, { status: 500 })));
    const operation = sharepoint.check(sharepoint.validateConfig(driveConfig), ctx);
    await expect(operation).rejects.toMatchObject({ code: "upstream_error" });
    await expect(operation).rejects.not.toThrow(token);
    expect(ctx.fetch).toHaveBeenCalledTimes(3);
    expect(ctx.sleep.mock.calls).toEqual([[250], [500]]);
  });

  it.each([401, 403])("maps %i to auth_failed and suppresses upstream body text", async (status) => {
    const ctx = fake(new Response(token, { status, statusText: token }));
    const operation = sharepoint.check(sharepoint.validateConfig(driveConfig), ctx);
    await expect(operation).rejects.toMatchObject({ code: "auth_failed" });
    await expect(operation).rejects.not.toThrow(token);
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });

  it("suppresses credential text in injected fetch failures and invalid JSON", async () => {
    for (const response of [new Error(token), new Response(token)]) {
      const operation = sharepoint.check(sharepoint.validateConfig(driveConfig), fake(response));
      await expect(operation).rejects.toThrow();
      await expect(operation).rejects.not.toThrow(token);
    }
  });

  it("aborts immediately and during a retry wait, forwarding the signal", async () => {
    const config = sharepoint.validateConfig(driveConfig);
    const controller = new AbortController();
    const ctx = {
      ...fake(new Response(null, { status: 429 })),
      signal: controller.signal,
      sleep: vi.fn(() => new Promise<void>(() => {})),
    };
    const operation = sharepoint.check(config, ctx);
    await vi.waitFor(() => expect(ctx.sleep).toHaveBeenCalled());
    controller.abort(new Error(token));
    await expect(operation).rejects.toMatchObject({ code: "aborted" });
    await expect(operation).rejects.not.toThrow(token);
    expect(ctx.fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    await expect(sharepoint.list(config, ctx)).rejects.toMatchObject({ code: "aborted" });
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects off-origin nextLinks and never follows legacy content redirects", async () => {
    const config = sharepoint.validateConfig(siteConfig);
    const badLink = fake(Response.json({ value: [], "@odata.nextLink": "https://graph.microsoft.com.example.test/v1.0/children" }));
    await expect(sharepoint.list(config, badLink)).rejects.toMatchObject({ code: "invalid_response" });
    expect(badLink.fetch).toHaveBeenCalledTimes(1);

    const redirect = fake(jsonFixture("children-first.json"), new Response(null, {
      status: 302, headers: { Location: `https://contoso.sharepoint.com/download?tempauth=${token}` },
    }));
    const operation = sharepoint.list(config, redirect);
    await expect(operation).rejects.toMatchObject({ code: "upstream_error" });
    await expect(operation).rejects.not.toThrow(token);
    expect(redirect.fetch).toHaveBeenCalledTimes(2);
    expect(redirect.fetch.mock.calls[1]?.[1]?.redirect).toBe("manual");
  });

  it("cancels an in-progress body read on abort", async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    const ctx = { ...fake(new Response(stream)), signal: controller.signal };
    const operation = sharepoint.check(sharepoint.validateConfig(driveConfig), ctx);
    await vi.waitFor(() => expect(stream.locked).toBe(true));
    controller.abort(new Error(token));
    await expect(operation).rejects.toMatchObject({ code: "aborted" });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed DOCX content with a sanitized error", async () => {
    const ctx = fake(jsonFixture("children-second.json"), new Response(token));
    const config = sharepoint.validateConfig({ ...siteConfig, extensions: [".docx"] });
    const operation = sharepoint.list(config, ctx);
    await expect(operation).rejects.toMatchObject({ code: "invalid_response" });
    await expect(operation).rejects.not.toThrow(token);
  });
});
