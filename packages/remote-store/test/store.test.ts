import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LocalStore } from "@divina/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runStoreConformance } from "../src/conformance.js";
import { createStore, HostedClient, RemoteStore, resolveConfig } from "../src/index.js";
import { fixturePath, fixtureToken, startFixture } from "./fixture-server.js";

const examples = fileURLToPath(new URL("../../../examples/PROMISES.md", import.meta.url));
let dir: string;
let fixture: Awaited<ReturnType<typeof startFixture>>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "divina-store-"));
  fixture = await startFixture(examples);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fixture.close();
  await rm(dir, { recursive: true, force: true });
});

function makeRemote(options: Partial<ConstructorParameters<typeof RemoteStore>[0]> = {}) {
  return new RemoteStore({
    url: fixture.url, org: "acme", project: "web-app", token: fixtureToken,
    cacheDir: join(dir, "cache"), snapshotPath: join(dir, "PROMISES.md"),
    ...options,
  });
}

runStoreConformance("LocalStore", (mode) => new LocalStore(mode === "ready" ? examples : join(dir, "missing.md")));
runStoreConformance("RemoteStore", (mode) => {
  fixture.state.status = mode === "ready" ? 200 : 503;
  return makeRemote();
});

describe("RemoteStore", () => {
  it("follows opaque cursors in ID order and revalidates the complete list and individual records", async () => {
    const store = makeRemote();
    const list = await store.list();
    expect(list.map(({ id }) => id)).toEqual(fixture.items.map(({ id }) => id).sort());
    expect(fixture.requests).toHaveLength(3);
    expect(fixture.requests[0]?.path).toBe(fixturePath);
    expect(fixture.requests[1]?.path).toContain("?cursor=");
    expect(fixture.requests[2]?.path).not.toBe(fixture.requests[1]?.path);
    expect(fixture.requests.every((req) => req.authorization === `Bearer ${fixtureToken}`)).toBe(true);
    const first = list[0]!;
    expect(await store.get(first.id)).toEqual(first);
    expect(fixture.requests[3]?.path).toBe(`${fixturePath}/${first.id}`);
    expect(fixture.requests[3]?.etag).toBeUndefined();
    expect(await store.get(first.id)).toEqual(first);
    expect(fixture.requests[4]?.etag).toMatch(/^".+"$/);
    expect(await store.list()).toEqual(list);
    expect(fixture.requests).toHaveLength(6);
    expect(fixture.requests[5]?.etag).toMatch(/^".+"$/);
    expect(first).not.toHaveProperty("meta");
    expect(first).not.toHaveProperty("futureField");
    expect(store.meta(first.id)).toMatchObject({ rev: 1, origin: "repo" });
    const last = fixture.items.find(({ id }) => id === list.at(-1)?.id)!;
    last.promise = "Changed on the final page";
    expect((await store.list()).at(-1)?.promise).toBe(last.promise);
  });

  it.each([401, 403, 404, 429, 503])("reports HTTP %s from the list endpoint", async (status) => {
    fixture.state.status = status;
    await expect(makeRemote({ snapshotPath: examples }).list()).rejects.toThrow(`HTTP ${status}`);
  });

  it("rejects a format newer than v0", async () => {
    fixture.state.format = 1;
    await expect(makeRemote().list()).rejects.toThrow(/format/i);
  });

  it("times out a stalled request", async () => {
    fixture.state.hang = true;
    await expect(makeRemote({ timeoutMs: 50, onUnavailable: "fail" }).list()).rejects.toThrow(/timed out/i);
  });

  it("uses the exported file offline and warns", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await fixture.close();
    const store = makeRemote({ snapshotPath: examples });
    const local = new LocalStore(examples);
    expect(await store.list()).toEqual((await local.list()).sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id)));
    expect(await store.get("log-retention")).toEqual(await local.get("log-retention"));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/offline snapshot/i));
  });

  it("reuses a complete on-disk snapshot in a new instance", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fixture.items[0]!.promise = "A newer remote revision";
    const records = await makeRemote().list();
    await fixture.close();
    const store = makeRemote({ snapshotPath: examples });
    expect(await store.list()).toEqual(records);
    expect(await store.get(records[0]!.id)).toEqual(records[0]);
    expect(warn).toHaveBeenCalled();
    await expect(makeRemote({ token: "other-token" }).list()).rejects.toThrow(/no usable offline snapshot/i);
  });

  it("rejects a network failure in fail mode or when there is no usable snapshot", async () => {
    await fixture.close();
    await expect(makeRemote({ onUnavailable: "fail", snapshotPath: examples }).list()).rejects.toThrow(/network/i);
    await expect(makeRemote().list()).rejects.toThrow(/no usable offline snapshot/i);
    await expect(makeRemote().get("unknown")).rejects.toThrow(/no usable offline snapshot/i);
  });
});

describe("configuration", () => {
  it("keeps the default local with a token alone", async () => {
    const config = resolveConfig({ DIVINA_TOKEN: "stray" }, dir);
    expect(config).toEqual({ store: "local", local: { path: join(dir, "PROMISES.md") } });
    expect(createStore(config)).toBeInstanceOf(LocalStore);
  });

  it("uses flags over env over divina.json and reads the configured token env", async () => {
    await writeFile(join(dir, "divina.json"), JSON.stringify({
      store: "local", local: { path: "file.md" },
      remote: {
        url: "https://file.example", org: "file-org", project: "file-project",
        tokenEnv: "CUSTOM_TOKEN", onUnavailable: "fail", cacheDir: "cache",
      },
    }));
    const env = {
      DIVINA_STORE: "remote", DIVINA_ORG: "env-org", DIVINA_URL: "https://env.example",
      DIVINA_PROMISES: "env.md", DIVINA_TOKEN: "stray", CUSTOM_TOKEN: "custom",
    };
    const config = resolveConfig(env, dir, { file: "flag.md", remoteUrl: "https://flag.example" });
    expect(config).toEqual({
      store: "remote", local: { path: join(dir, "flag.md") },
      remote: {
        url: "https://flag.example", org: "env-org", project: "file-project",
        tokenEnv: "CUSTOM_TOKEN", token: "custom", onUnavailable: "fail", cacheDir: join(dir, "cache"),
      },
    });
    expect(createStore(config)).toBeInstanceOf(RemoteStore);
    expect(resolveConfig(env, dir, { store: "local" })).toEqual({
      store: "local", local: { path: join(dir, "env.md") },
    });
  });

  it("requires the env token and an HTTPS URL when remote is selected", () => {
    const env = { DIVINA_STORE: "remote", DIVINA_ORG: "acme", DIVINA_PROJECT: "web-app" };
    expect(() => resolveConfig({ ...env, DIVINA_URL: "http://divina.example" }, dir)).toThrow(/https/i);
    expect(resolveConfig({ ...env, DIVINA_URL: fixture.url, DIVINA_TOKEN: "t" }, dir).store).toBe("remote");
    expect(() => resolveConfig({ ...env, DIVINA_URL: "https://divina.example" }, dir)).toThrow(/DIVINA_TOKEN/);
  });

  it("exposes whether the last read fell back to a snapshot", async () => {
    const store = makeRemote({ snapshotPath: examples });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await store.list();
    expect(store.fellBack).toBeUndefined();
    fixture.state.hang = false;
    await fixture.close();
    await store.list();
    expect(store.fellBack).toMatch(/offline snapshot/);
  });

  it("runs the README local example", async () => {
    const config = resolveConfig({}, dirname(examples));
    const store = createStore(config);
    expect((await store.list()).map(({ id }) => id)).toContain("refund-window-annual");
  });
});

it("rejects calls to the hosted feature stubs", async () => {
  const client = new HostedClient();
  await expect(client.reportFinding({ promiseIds: [] })).rejects.toThrow(/not implemented yet/i);
  await expect(client.getImpact({ promiseIds: [] })).rejects.toThrow(/not implemented yet/i);
  await expect(client.requestDecision({ kind: "promise_change", promiseId: "p", summary: "change" }))
    .rejects.toThrow(/not implemented yet/i);
  await expect(client.getDecision("approval-id")).rejects.toThrow(/not implemented yet/i);
  await expect(client.syncPush({ repoSha: "abc", anchors: {} })).rejects.toThrow(/not implemented yet/i);
});
