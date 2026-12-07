import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import stripe from "../../src/connectors/stripe/index.js";
import { ConnectorConfigError, type ConnectorContext } from "../../src/connectors/types.js";

const first = JSON.parse(readFileSync(new URL("./fixtures/stripe/customers-first.json", import.meta.url), "utf8"));
const last = JSON.parse(readFileSync(new URL("./fixtures/stripe/customers-last.json", import.meta.url), "utf8"));
const token = "rk_test_fixtureSecret";
const config = () => stripe.validateConfig({});

function context(...responses: Response[]) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const response of responses) fetch.mockResolvedValueOnce(response);
  const sleep = vi.fn(async (_ms: number) => {});
  return { fetch, credentials: { token }, sleep } satisfies ConnectorContext;
}

describe("stripe connector", () => {
  it("defaults to opaque mode and accepts explicit attribute mappings", () => {
    expect(config()).toEqual({ opaque: true, attributeMap: {} });
    expect(stripe.validateConfig({ opaque: false, attributeMap: { market: "segment" } }))
      .toEqual({ opaque: false, attributeMap: { market: "segment" } });
  });

  it.each([
    null, [], { host: "https://example.com" }, { opaque: "true" }, { opaque: null },
    { attributeMap: [] }, { attributeMap: null }, { attributeMap: { "": "plan" } },
    { attributeMap: { foo: 42 } }, { attributeMap: { foo: " " } },
    { attributeMap: { foo: "__proto__" } },
  ])("rejects invalid config %j", (raw) => {
    expect(() => stripe.validateConfig(raw)).toThrow(ConnectorConfigError);
  });

  it("checks access with an authenticated GET for one customer", async () => {
    const ctx = context(Response.json(last));
    await stripe.check(config(), ctx);

    const [input, init] = ctx.fetch.mock.calls[0]!;
    const url = new URL(String(input));
    expect(url.origin + url.pathname).toBe("https://api.stripe.com/v1/customers");
    expect(url.searchParams.get("limit")).toBe("1");
    expect(url.searchParams.get("expand[]")).toBe("data.subscriptions");
    expect(init).toMatchObject({ method: "GET", redirect: "error" });
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer " + token);
    expect(new Headers(init?.headers).get("Stripe-Version")).toBe("2024-06-20");
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });

  it("paginates with the last customer ID and repeats the creation filter", async () => {
    const ctx = context(Response.json(first), Response.json(last));
    const since = new Date(1680799999999);
    const options = { since, limit: 500 };
    const firstPage = await stripe.list(config(), ctx, options);
    expect(firstPage.nextCursor).toBe(first.data[0].id);
    const lastPage = await stripe.list(config(), ctx, { ...options, cursor: firstPage.nextCursor });
    expect(lastPage).toEqual({ items: [{ externalRef: last.data[0].id, attributes: {} }], nextCursor: null });

    const [firstUrl, secondUrl] = ctx.fetch.mock.calls.map(([url]) => new URL(String(url)));
    expect(firstUrl!.searchParams.get("starting_after")).toBeNull();
    expect(secondUrl!.searchParams.get("starting_after")).toBe(first.data[0].id);
    for (const url of [firstUrl!, secondUrl!]) {
      expect(url.searchParams.get("limit")).toBe("100");
      expect(url.searchParams.get("created[gte]")).toBe("1680800000");
      expect(url.searchParams.get("expand[]")).toBe("data.subscriptions");
    }
  });

  it("projects mapped metadata, plan nicknames and price IDs with opaque defaults", async () => {
    const mapped = stripe.validateConfig({
      attributeMap: {
        market: "segment", "Enterprise Annual": "plan", price_Priority: "support",
        contact: "contact", contact_label: "label", location: "location",
      },
    });
    const page = await stripe.list(mapped, context(Response.json(first)));
    expect(page.items).toEqual([{
      externalRef: first.data[0].id,
      attributes: { segment: "enterprise", plan: "Enterprise Annual", support: "price_Priority" },
    }]);
  });

  it("adds the customer name as a display name when explicitly enabled", async () => {
    const page = await stripe.list(stripe.validateConfig({ opaque: false }), context(Response.json(first)));
    expect(page.items).toEqual([{
      externalRef: first.data[0].id, attributes: {}, displayName: "Jenny Example",
    }]);
  });

  it("honors Retry-After on 429 before retrying successfully", async () => {
    const ctx = context(new Response(null, { status: 429, headers: { "Retry-After": "2" } }), Response.json(last));
    await expect(stripe.list(config(), ctx)).resolves.toMatchObject({ nextCursor: null });
    expect(ctx.sleep).toHaveBeenCalledWith(2000);
    expect(ctx.fetch).toHaveBeenCalledTimes(2);
  });

  it("honors a date Retry-After on 5xx and bounds retries", async () => {
    const ctx = context(
      new Response(null, { status: 503, headers: { "Retry-After": "Fri, 01 Dec 2023 00:00:03 GMT" } }),
      new Response(null, { status: 502 }),
      new Response(null, { status: 503 }),
      new Response(null, { status: 500 }),
    );
    await expect(stripe.list(config(), { ...ctx, now: () => new Date("2023-12-01T00:00:00Z") }))
      .rejects.toMatchObject({ code: "upstream_error" });
    expect(ctx.sleep.mock.calls).toEqual([[3000], [500], [1000]]);
    expect(ctx.fetch).toHaveBeenCalledTimes(4);
  });

  it("surfaces a Retry-After above the in-call backoff budget", async () => {
    const ctx = context(new Response(null, { status: 429, headers: { "Retry-After": "60" } }));
    await expect(stripe.check(config(), ctx)).rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 60000 });
    expect(ctx.sleep).not.toHaveBeenCalled();
  });

  it.each([401, 403])("maps %i to auth_failed without leaking Stripe response text", async (status) => {
    const ctx = context(Response.json({ error: { message: token } }, { status }));
    const pending = stripe.check(config(), ctx);
    await expect(pending).rejects.toMatchObject({ code: "auth_failed" });
    await expect(pending).rejects.not.toThrow(token);
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });

  it("sanitizes injected fetch and JSON errors that contain the credential", async () => {
    const ctx = context(new Response(token));
    ctx.fetch.mockRejectedValueOnce(new Error(token));
    const malformed = stripe.list(config(), ctx);
    await expect(malformed).rejects.toMatchObject({ code: "invalid_response" });
    await expect(malformed).rejects.not.toThrow(token);
    const failed = stripe.list(config(), ctx);
    await expect(failed).rejects.toMatchObject({ code: "upstream_error" });
    await expect(failed).rejects.not.toThrow(token);
  });

  it("rejects a customer list with a non-opaque ID or a missing next cursor", async () => {
    for (const payload of [
      { ...first, data: [{ ...first.data[0], id: "customer@example.com" }] },
      { ...first, data: [] },
      { ...first, data: [{ ...first.data[0], id: token }] },
    ]) {
      const pending = stripe.list(config(), context(Response.json(payload)));
      await expect(pending).rejects.toMatchObject({ code: "invalid_response" });
      await expect(pending).rejects.not.toThrow(token);
    }
  });

  it("omits attributes that contain an echoed credential", async () => {
    const mapped = stripe.validateConfig({ attributeMap: { market: "segment" } });
    const payload = { ...last, data: [{ ...last.data[0], metadata: { market: token } }] };
    const page = await stripe.list(mapped, context(Response.json(payload)));
    expect(page.items[0]?.attributes).toEqual({});
  });

  it("handles a pre-aborted signal without requesting Stripe", async () => {
    const ctx = context();
    const pending = stripe.list(config(), { ...ctx, signal: AbortSignal.abort(new Error(token)) });
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    await expect(pending).rejects.not.toThrow(token);
    expect(ctx.fetch).not.toHaveBeenCalled();
  });

  it("passes through the signal and aborts during backoff", async () => {
    const controller = new AbortController();
    const ctx = context(new Response(null, { status: 429 }));
    ctx.sleep.mockImplementationOnce(() => {
      controller.abort(new Error(token));
      return new Promise<void>(() => {});
    });
    const pending = stripe.list(config(), { ...ctx, signal: controller.signal });
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    await expect(pending).rejects.not.toThrow(token);
    expect(ctx.fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });
});
