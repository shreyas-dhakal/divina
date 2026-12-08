import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import googleDrive from "../../src/connectors/google-drive/index.js";
import { ConnectorConfigError, ConnectorError, type ConnectorContext, type ConnectorDocument } from "../../src/connectors/types.js";

const fx = (name: string): string =>
  readFileSync(new URL(`./fixtures/google-drive/${name}`, import.meta.url), "utf8");
const fxBuf = (name: string): Buffer => readFileSync(new URL(`./fixtures/google-drive/${name}`, import.meta.url));

const SECRET = "ya29.SUPER-SECRET-ACCESS-TOKEN";
const FOLDER = "1FolderIdAbcdefghijklmnopqrstuv";
const SUB = "1SubFolderId0000000000000000003";

interface Call {
  url: URL;
  headers: Record<string, string>;
}

type Responder = (url: URL, call: number) => Response | undefined;

function json(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": "application/json", ...headers } });
}
function text(body: string | Buffer, status = 200): Response {
  return new Response(typeof body === "string" ? body : new Uint8Array(body), { status, headers: { "content-type": "text/plain" } });
}

function makeCtx(responder: Responder, extra: Partial<ConnectorContext> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const ctx: ConnectorContext = {
    credentials: { token: SECRET },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetch: (async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
      const res = responder(url, calls.length);
      if (!res) throw new Error(`unexpected request ${url.pathname}${url.search}`);
      return res;
    }) as typeof fetch,
    ...extra
  };
  return { ctx, calls, sleeps };
}

/** Routes the standard fixtures. */
function standard(url: URL): Response | undefined {
  const p = url.pathname;
  if (p === "/drive/v3/files") {
    const q = url.searchParams.get("q") ?? "";
    if (q.includes("mimeType = 'application/vnd.google-apps.folder'")) {
      return q.startsWith(`'${FOLDER}'`) ? json(fx("folders-one.json")) : json(fx("files-empty.json"));
    }
    if (q.startsWith(`'${SUB}'`)) return json(fx("sub-files.json"));
    return url.searchParams.get("pageToken") === "tok-page-2" ? json(fx("files-page2.json")) : json(fx("files-page1.json"));
  }
  if (p.endsWith("/export")) {
    return p.includes("1AbCdEf") ? text(fxBuf("doc-export-bom-crlf.txt")) : text(fx("sub-doc.txt"));
  }
  if (p.includes("1PlainText")) return text(fx("sla.txt"));
  if (p.includes("1MarkdownFile")) return text(fx("policy.md"));
  if (p === `/drive/v3/files/${FOLDER}`) return json(fx("folder-meta.json"));
  return undefined;
}

const cfg = (extra: Record<string, unknown> = {}) => googleDrive.validateConfig({ folderId: FOLDER, ...extra });

async function failure(p: Promise<unknown>): Promise<ConnectorError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ConnectorError);
    return e as ConnectorError;
  }
  throw new Error("expected rejection");
}

describe("google-drive validateConfig", () => {
  it("applies defaults", () => {
    expect(cfg()).toEqual({
      folderId: FOLDER,
      includeSubfolders: false,
      mimeTypes: ["application/vnd.google-apps.document", "text/plain", "text/markdown"]
    });
  });

  it("accepts an explicit allowlist and dedupes", () => {
    expect(cfg({ includeSubfolders: true, mimeTypes: ["text/plain", "text/plain"] })).toMatchObject({
      includeSubfolders: true,
      mimeTypes: ["text/plain"]
    });
  });

  it.each([
    ["non-object", "x"],
    ["array", []],
    ["null", null],
    ["missing folderId", {}],
    ["folderId with quote (query injection)", { folderId: "abc' or '1'='1" }],
    ["folderId too short", { folderId: "a" }],
    ["folderId not a string", { folderId: 12345678 }],
    ["unknown key", { folderId: FOLDER, host: "evil.example.com" }],
    ["baseUrl key", { folderId: FOLDER, baseUrl: "http://169.254.169.254" }],
    ["includeSubfolders not boolean", { folderId: FOLDER, includeSubfolders: "yes" }],
    ["empty mimeTypes", { folderId: FOLDER, mimeTypes: [] }],
    ["pdf is out of scope", { folderId: FOLDER, mimeTypes: ["application/pdf"] }],
    ["mimeTypes not array", { folderId: FOLDER, mimeTypes: "text/plain" }]
  ])("rejects %s", (_n, raw) => {
    expect(() => googleDrive.validateConfig(raw)).toThrow(ConnectorConfigError);
  });
});

describe("google-drive requests", () => {
  it("sends a Bearer token to the fixed API host over https", async () => {
    const { ctx, calls } = makeCtx(standard);
    await googleDrive.check(cfg(), ctx);
    expect(calls[0]!.headers.Authorization).toBe(`Bearer ${SECRET}`);
    expect(calls[0]!.url.origin).toBe("https://www.googleapis.com");
    expect(calls[0]!.url.pathname).toBe(`/drive/v3/files/${FOLDER}`);
    expect(calls[0]!.url.searchParams.get("supportsAllDrives")).toBe("true");
  });

  it("check rejects an id that is not a folder", async () => {
    const { ctx } = makeCtx(() => json('{"id":"x","mimeType":"text/plain"}'));
    expect((await failure(googleDrive.check(cfg(), ctx))).code).toBe("invalid_response");
  });

  it("builds a parent/trashed/mimeType query and uses export vs alt=media", async () => {
    const { ctx, calls } = makeCtx(standard);
    await googleDrive.list(cfg(), ctx, { limit: 10 });
    const q = calls[0]!.url.searchParams.get("q")!;
    expect(q).toBe(
      `'${FOLDER}' in parents and trashed = false and (mimeType = 'application/vnd.google-apps.document' or mimeType = 'text/plain' or mimeType = 'text/markdown')`
    );
    expect(calls[0]!.url.searchParams.get("pageSize")).toBe("10");
    const exportCall = calls.find((c) => c.url.pathname.endsWith("/export"))!;
    expect(exportCall.url.searchParams.get("mimeType")).toBe("text/plain");
    const media = calls.find((c) => c.url.pathname.includes("1PlainText"))!;
    expect(media.url.searchParams.get("alt")).toBe("media");
  });

  it("caps the page size", async () => {
    const { ctx, calls } = makeCtx(standard);
    await googleDrive.list(cfg(), ctx, { limit: 100000 });
    expect(calls[0]!.url.searchParams.get("pageSize")).toBe("100");
  });
});

describe("google-drive list", () => {
  it("maps files to documents", async () => {
    const { ctx } = makeCtx(standard);
    const page = await googleDrive.list(cfg(), ctx);
    expect(page.items).toHaveLength(2);
    const [doc, plain] = page.items as [ConnectorDocument, ConnectorDocument];
    const expectedText = "Master Services Agreement\n\nWe commit to 99.9% uptime.\n";
    expect(doc).toEqual({
      externalId: "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456",
      title: "Master Services Agreement",
      url: "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456/edit?usp=drivesdk",
      text: expectedText, // BOM stripped, CRLF normalised
      mimeType: "text/plain",
      updatedAt: "2026-11-20T10:15:30.123Z",
      contentHash: createHash("sha256").update(expectedText).digest("hex")
    });
    expect(plain.mimeType).toBe("text/plain");
    expect(plain.text).toContain("4 hours");
    expect(Object.keys(doc).sort()).toEqual(["contentHash", "externalId", "mimeType", "text", "title", "updatedAt", "url"]);
  });

  it("paginates across pages with an opaque cursor", async () => {
    const { ctx, calls } = makeCtx(standard);
    const p1 = await googleDrive.list(cfg(), ctx);
    expect(p1.nextCursor).toEqual(expect.any(String));
    const p2 = await googleDrive.list(cfg(), ctx, { cursor: p1.nextCursor });
    expect(p2.nextCursor).toBeNull();
    expect(p2.items).toHaveLength(1);
    expect(p2.items[0]!.mimeType).toBe("text/markdown");
    expect(p2.items[0]!.text).toContain("Refunds");
    const listCalls = calls.filter((c) => c.url.pathname === "/drive/v3/files");
    expect(listCalls[1]!.url.searchParams.get("pageToken")).toBe("tok-page-2");
  });

  it("applies since as modifiedTime >= on file queries", async () => {
    const { ctx, calls } = makeCtx(standard);
    await googleDrive.list(cfg(), ctx, { since: new Date("2026-11-19T00:00:00Z") });
    expect(calls[0]!.url.searchParams.get("q")).toContain("and modifiedTime >= '2026-11-19T00:00:00.000Z'");
  });

  it("walks subfolders without applying since to the folder query", async () => {
    const { ctx, calls } = makeCtx(standard);
    const since = new Date("2026-11-01T00:00:00Z");
    const cfgSub = cfg({ includeSubfolders: true });
    const p1 = await googleDrive.list(cfgSub, ctx, { since });
    const p2 = await googleDrive.list(cfgSub, ctx, { since, cursor: p1.nextCursor });
    const p3 = await googleDrive.list(cfgSub, ctx, { since, cursor: p2.nextCursor });
    // p3 skips the empty folder step internally and reaches the subfolder's document.
    expect(p3.items.map((i) => i.title)).toEqual(["Old DPA"]);
    const p4 = await googleDrive.list(cfgSub, ctx, { since, cursor: p3.nextCursor });
    expect(p4).toEqual({ items: [], nextCursor: null });
    const folderQueries = calls.map((c) => c.url.searchParams.get("q") ?? "").filter((q) => q.includes("google-apps.folder"));
    expect(folderQueries.length).toBeGreaterThan(0);
    for (const q of folderQueries) expect(q).not.toContain("modifiedTime");
    const subQuery = calls.map((c) => c.url.searchParams.get("q") ?? "").find((q) => q.startsWith(`'${SUB}'`))!;
    expect(subQuery).toContain("modifiedTime >=");
  });

  it("does not look for folders when includeSubfolders is false", async () => {
    const { ctx, calls } = makeCtx(standard);
    const p1 = await googleDrive.list(cfg(), ctx);
    await googleDrive.list(cfg(), ctx, { cursor: p1.nextCursor });
    expect(calls.some((c) => (c.url.searchParams.get("q") ?? "").includes("google-apps.folder"))).toBe(false);
  });

  it("rejects a tampered cursor", async () => {
    const { ctx } = makeCtx(standard);
    const evil = Buffer.from(JSON.stringify({ cur: "x' or '1'='1", phase: "files", pending: [] })).toString("base64url");
    expect((await failure(googleDrive.list(cfg(), ctx, { cursor: evil }))).code).toBe("invalid_response");
    expect((await failure(googleDrive.list(cfg(), ctx, { cursor: "!!notbase64" }))).code).toBe("invalid_response");
  });

  it("skips files whose export is too large (403 exportSizeLimitExceeded) and deleted files (404)", async () => {
    const { ctx } = makeCtx((url) => {
      if (url.pathname.endsWith("/export")) return json(fx("error-403-export-size.json"), 403);
      if (url.pathname.includes("1PlainText")) return json("{}", 404);
      return standard(url);
    });
    const page = await googleDrive.list(cfg(), ctx);
    // Page 1 yields nothing, so the connector moves on to page 2 within the same call.
    expect(page.items.map((i) => i.title)).toEqual(["policy.md"]);
    expect(page.nextCursor).toBeNull();
  });
});

describe("google-drive errors and retry", () => {
  it("retries 429 honouring Retry-After, then succeeds", async () => {
    let first = true;
    const { ctx, sleeps } = makeCtx((url) => {
      if (url.pathname === "/drive/v3/files" && first) {
        first = false;
        return json(fx("error-429.json"), 429, { "retry-after": "3" });
      }
      return standard(url);
    });
    const page = await googleDrive.list(cfg(), ctx);
    expect(page.items).toHaveLength(2);
    expect(sleeps).toEqual([3000]);
  });

  it("treats 403 rateLimitExceeded as retryable, not auth_failed", async () => {
    let first = true;
    const { ctx, sleeps } = makeCtx((url) => {
      if (first) {
        first = false;
        return json(fx("error-429.json"), 403);
      }
      return standard(url);
    });
    await googleDrive.check(cfg(), ctx);
    expect(sleeps).toEqual([500]);
  });

  it("retries 5xx with exponential backoff then surfaces upstream_error", async () => {
    const { ctx, calls, sleeps } = makeCtx(() => json("{}", 503));
    const err = await failure(googleDrive.check(cfg(), ctx));
    expect(err.code).toBe("upstream_error");
    expect(calls).toHaveLength(4);
    expect(sleeps).toEqual([500, 1000, 2000]);
  });

  it("surfaces rate_limited after bounded retries", async () => {
    const { ctx, calls } = makeCtx(() => json(fx("error-429.json"), 429));
    const err = await failure(googleDrive.check(cfg(), ctx));
    expect(err.code).toBe("rate_limited");
    expect(calls).toHaveLength(4);
  });

  it("does not wait out an excessive Retry-After", async () => {
    const { ctx, calls, sleeps } = makeCtx(() => json(fx("error-429.json"), 429, { "retry-after": "3600" }));
    const err = await failure(googleDrive.check(cfg(), ctx));
    expect(err.code).toBe("rate_limited");
    expect(err.retryAfterMs).toBe(3_600_000);
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("maps 401 to auth_failed without retrying", async () => {
    const { ctx, calls } = makeCtx(() => json(fx("error-401.json"), 401));
    const err = await failure(googleDrive.list(cfg(), ctx));
    expect(err.code).toBe("auth_failed");
    expect(calls).toHaveLength(1);
  });

  it("maps a plain 403 to auth_failed", async () => {
    const body = '{"error":{"code":403,"errors":[{"reason":"insufficientPermissions"}]}}';
    const { ctx } = makeCtx(() => json(body, 403));
    expect((await failure(googleDrive.check(cfg(), ctx))).code).toBe("auth_failed");
  });

  it("maps a 404 on the folder to not_found", async () => {
    const { ctx } = makeCtx(() => json("{}", 404));
    expect((await failure(googleDrive.check(cfg(), ctx))).code).toBe("not_found");
  });

  it("maps a malformed list body to invalid_response", async () => {
    const { ctx } = makeCtx(() => json('{"nope":1}'));
    expect((await failure(googleDrive.list(cfg(), ctx))).code).toBe("invalid_response");
  });

  it("aborts via ctx.signal before requesting", async () => {
    const ac = new AbortController();
    ac.abort();
    const { ctx, calls } = makeCtx(standard, { signal: ac.signal });
    expect((await failure(googleDrive.list(cfg(), ctx))).code).toBe("aborted");
    expect(calls).toHaveLength(0);
  });

  it("aborts mid-flight when fetch rejects after abort", async () => {
    const ac = new AbortController();
    const { ctx } = makeCtx(
      () => {
        ac.abort();
        throw new DOMException("aborted", "AbortError");
      },
      { signal: ac.signal }
    );
    expect((await failure(googleDrive.check(cfg(), ctx))).code).toBe("aborted");
  });

  it("never puts the credential in an error message", async () => {
    const scenarios: Responder[] = [
      () => json(fx("error-401.json"), 401),
      () => json('{"error":{"errors":[{"reason":"forbidden"}]}}', 403),
      () => json(`{"leak":"${SECRET}"}`, 500),
      () => json(fx("error-429.json"), 429),
      () => json("{}", 404),
      () => json(`not json ${SECRET}`, 200),
      () => {
        throw new Error(`network down ${SECRET}`);
      }
    ];
    for (const s of scenarios) {
      for (const run of [
        (c: ConnectorContext) => googleDrive.check(cfg(), c),
        (c: ConnectorContext) => googleDrive.list(cfg(), c)
      ]) {
        const { ctx } = makeCtx(s);
        const err = await failure(run(ctx));
        expect(err.message).not.toContain(SECRET);
        expect(JSON.stringify(err)).not.toContain(SECRET);
        expect(String(err.stack)).not.toContain(SECRET);
      }
    }
    const { ctx } = makeCtx(standard, { credentials: { token: `${SECRET}\r\nX-Evil: 1` } });
    const err = await failure(googleDrive.check(cfg(), ctx));
    expect(err.code).toBe("auth_failed");
    expect(err.message).not.toContain(SECRET);
  });
});
