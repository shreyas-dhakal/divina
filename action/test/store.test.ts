import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { detect, parseUnifiedDiff } from "@getdivina/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureToken, startFixture } from "../../packages/remote-store/test/fixture-server.js";
import { reviewPullRequest } from "../src/review.js";
import { openStore, type StoreInputs } from "../src/store.js";

const examples = join(dirname(fileURLToPath(import.meta.url)), "../../examples/PROMISES.md");
const DIFF = `diff --git a/src/billing/refunds.ts b/src/billing/refunds.ts
--- a/src/billing/refunds.ts
+++ b/src/billing/refunds.ts
@@ -1 +1 @@
-const REFUND_DAYS = 30;
+const REFUND_DAYS = 14;
`;
const LOCAL_MD = `# Promises

## local-refund
- promise: Local refund promise
- source: Test
- severity: block
- enforce: true
- anchors:
  - files: src/billing/**
`;

let dir: string;
let fixture: Awaited<ReturnType<typeof startFixture>>;
const inputs = (over: Partial<StoreInputs> = {}): StoreInputs => ({
  store: "", serverUrl: "", org: "", project: "", token: "", promisesPath: "", ...over,
});
const remote = (over: Partial<StoreInputs> = {}) => inputs({
  store: "remote", serverUrl: fixture.url, org: "acme", project: "web-app", token: fixtureToken, ...over,
});

async function review(handleInputs: StoreInputs, env: NodeJS.ProcessEnv = {}) {
  const comments: string[] = [];
  const report = await reviewPullRequest({ failOnEnforced: true, commentWhenClean: false }, {
    getDiff: async () => DIFF,
    upsertComment: async (body) => void comments.push(body),
    openStore: () => openStore(handleInputs, env, dir),
    detect,
    parseUnifiedDiff,
  });
  return { report, comments };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "divina-action-"));
  await writeFile(join(dir, "PROMISES.md"), LOCAL_MD);
  await writeFile(join(dir, "divina.json"), JSON.stringify({ remote: { cacheDir: join(dir, "cache") } }));
  fixture = await startFixture(examples);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fixture.close();
  await rm(dir, { recursive: true, force: true });
});

describe("Action store selection", () => {
  it("reads the local PROMISES.md by default and adds no source line", async () => {
    const { report, comments } = await review(inputs());
    expect(report).toMatchObject({ touchedCount: 1, blockingCount: 1, shouldFail: true });
    expect(report.source).toBeUndefined();
    expect(comments[0]).toContain("local-refund");
    expect(comments[0]).not.toMatch(/Promise source|offline/);
    expect(fixture.requests).toEqual([]);
  });

  it("reads promises-path as before", async () => {
    await writeFile(join(dir, "other.md"), LOCAL_MD.replace("local-refund", "other-refund"));
    const { comments } = await review(inputs({ promisesPath: "other.md" }));
    expect(comments[0]).toContain("other-refund");
  });

  it("stays local when only a token is supplied", async () => {
    const { comments } = await review(inputs({ token: fixtureToken }));
    expect(comments[0]).toContain("local-refund");
    expect(fixture.requests).toEqual([]);
  });

  it("reads the hosted project when store is remote and names it in the comment", async () => {
    const { report, comments } = await review(remote());
    expect(report.source).toEqual({ project: "acme/web-app", offlineSnapshot: false });
    expect(comments[0]).toContain("refund-window-annual");
    expect(comments[0]).toContain("Promise source · hosted project acme/web-app");
    expect(comments[0]).not.toContain("offline snapshot");
    expect(comments[0]).not.toContain(fixtureToken);
    expect(report.shouldFail).toBe(true);
  });

  it("uses the exchanged credential for hosted reads ahead of the legacy token", async () => {
    const { report } = await review(remote({ token: "legacy-token", oidcToken: fixtureToken }));
    expect(report.source).toEqual({ project: "acme/web-app", offlineSnapshot: false });
  });

  it("selects remote from divina.json and keeps the enforce rule", async () => {
    await writeFile(join(dir, "divina.json"), JSON.stringify({
      store: "remote", remote: { url: fixture.url, org: "acme", project: "web-app", cacheDir: join(dir, "cache") },
    }));
    const { report } = await review(inputs({ token: fixtureToken }));
    expect(report.source?.project).toBe("acme/web-app");
    expect(report.blockingCount).toBe(1);
  });

  it("falls back to the exported file when the server is down, and says so", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await writeFile(join(dir, "PROMISES.md"), await readFile(examples, "utf8"));
    await fixture.close();
    const { report, comments } = await review(remote());
    expect(report.source).toEqual({ project: "acme/web-app", offlineSnapshot: true });
    expect(report.touchedCount).toBe(1);
    expect(comments[0]).toContain("the Divina server was unreachable");
    expect(comments[0]).toContain("offline snapshot");
    expect(report.shouldFail).toBe(true); // enforced promise in the snapshot still applies
  });

  it("posts a warning comment on a clean run that used a snapshot", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await writeFile(join(dir, "PROMISES.md"), "# Promises\n");
    await fixture.close();
    const { report, comments } = await review(remote());
    expect(report.touchedCount).toBe(0);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("offline snapshot");
  });

  it("does not fail the PR on its own when the server is down and a snapshot is clean", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await writeFile(join(dir, "PROMISES.md"), "# Promises\n");
    await fixture.close();
    expect((await review(remote())).report.shouldFail).toBe(false);
  });

  it("throws when unreachable and onUnavailable is fail", async () => {
    await writeFile(join(dir, "divina.json"), JSON.stringify({ remote: { cacheDir: join(dir, "cache"), onUnavailable: "fail" } }));
    await fixture.close();
    await expect(review(remote())).rejects.toThrow(/network request failed/);
  });

  it("rejects an unknown store input", () => {
    expect(() => openStore(inputs({ store: "cloud" }), {}, dir)).toThrow(/"local" or "remote"/);
  });
});
