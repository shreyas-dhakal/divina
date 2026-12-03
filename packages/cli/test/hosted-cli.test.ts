import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run, type IO } from "../src/commands.js";

const token = "divina-test-token-secret";
const oldHash = "a".repeat(64);
const newHash = "b".repeat(64);
const approvalId = "abc12345-1234-1234-1234-abc123456789";
const projectRoute = "/v1/orgs/acme/projects/web";
const oldMarkdown = `# Promises

## refund
<!-- divina:sync rev=1 base=aaaaaaaaaaaa -->
- promise: Refunds within 30 days
- source: Terms
- severity: block
- enforce: true
- anchors:
  - files: src/refund.ts
  - literals: 30 near refund

## retired
- promise: Legacy policy
- source: Terms
- severity: info
`;
const newMarkdown = oldMarkdown.replace("Refunds within 30 days", "Refunds within 45 days")
  .replace("rev=1 base=aaaaaaaaaaaa", "rev=2 base=bbbbbbbbbbbb")
  .replace("## retired", "## new-policy");
const editedAnchors = oldMarkdown.replace("  - files: src/refund.ts", "  - files: src/refund.ts, src/payment.ts");
const patch = `diff --git a/src/refund.ts b/src/refund.ts
--- a/src/refund.ts
+++ b/src/refund.ts
@@ -1 +1 @@
-const refund = 30; // private source
+const refund = 14; // private source
`;

describe("hosted CLI over HTTP in a Git repo", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  let requests: { url?: string; method?: string; headers: IncomingHttpHeaders; body: string }[];
  let responses: { status?: number; headers?: Record<string, string>; body: string }[];
  let server: ReturnType<typeof createServer>;
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const file = () => join(dir, "PROMISES.md");
  const state = () => join(dir, ".divina", "sync.json");
  const exportResponse = (markdown = oldMarkdown, base = oldHash) => responses.push({
    headers: { "content-type": "text/markdown", "x-divina-format": "0", "x-divina-base-hash": base }, body: markdown,
  });
  const jsonResponse = (body: unknown, status = 200) => responses.push({ status, body: JSON.stringify(body) });
  const commit = () => {
    git(["add", "PROMISES.md"]);
    git(["commit", "-qm", "record promises"]);
  };
  async function cli(...args: string[]) {
    let out = "", err = "";
    const io: IO = { cwd: dir, env, git, stdin: async () => patch,
      out: (s) => { out += s; }, err: (s) => { err += s; } };
    const code = await run(args, io);
    expect(out + err).not.toContain(token);
    return { code, out, err };
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "divina-hosted-cli-"));
    git(["init", "-qb", "main"]);
    git(["config", "user.name", "Test Developer"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "commit.gpgsign", "false"]);
    git(["remote", "add", "origin", "git@github.example:acme/web.git"]);
    requests = [];
    responses = [];
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      requests.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() });
      const response = responses.shift();
      if (req.headers.authorization !== `Bearer ${token}` || !response) {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(response.status ?? 200, { "content-type": "application/json", ...response.headers }).end(response.body);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    env = { DIVINA_STORE: "remote", DIVINA_URL: `http://127.0.0.1:${address.port}`,
      DIVINA_ORG: "acme", DIVINA_PROJECT: "web", DIVINA_TOKEN: token };
    await writeFile(join(dir, "divina.json"), JSON.stringify({ remote: { cacheDir: ".cache" } }));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  it("pulls a snapshot, shows a clean status, and pushes anchor changes against its base", async () => {
    exportResponse();
    expect(await cli("sync", "pull")).toMatchObject({ code: 0 });
    expect(await readFile(file(), "utf8")).toBe(oldMarkdown);
    const saved = await readFile(state(), "utf8");
    expect(JSON.parse(saved)).toMatchObject({ baseHash: oldHash });
    expect(saved).not.toContain("Refunds within");
    expect(saved).not.toContain(token);

    exportResponse();
    expect(await cli("sync", "status")).toMatchObject({ code: 0, out: expect.stringContaining("Local edits: none") });
    await writeFile(file(), editedAnchors);
    exportResponse();
    expect(await cli("sync", "status")).toMatchObject({ code: 0, out: expect.stringContaining("refund: anchors-only") });

    jsonResponse({ status: "updated", baseHash: oldHash, stale: false, changedOnServer: [], items: [
      { id: "refund", status: "updated", anchorRevision: 2 }, { id: "retired", status: "unchanged", anchorRevision: 1 },
    ] });
    expect(await cli("sync", "push")).toMatchObject({ code: 0, out: expect.stringContaining("refund: updated") });
    expect(requests.at(-1)).toMatchObject({
      method: "POST", url: projectRoute + "/sync/import", headers: { "x-divina-base-hash": oldHash }, body: editedAnchors,
    });
    exportResponse(editedAnchors);
    expect(await cli("sync", "status")).toMatchObject({ code: 0, out: expect.stringContaining("Local edits: none") });
  });

  it("distinguishes stale server revisions from local business edits and prints conflict approvals", async () => {
    exportResponse();
    expect((await cli("sync", "pull")).code).toBe(0);
    const local = editedAnchors.replace("- source: Terms\n", "- source: Internal policy\n") +
      "\n## draft\n- promise: Draft\n- source: Draft\n- severity: info\n";
    await writeFile(file(), local);
    exportResponse(newMarkdown, newHash);
    const status = await cli("sync", "status");
    expect(status.code).toBe(0);
    expect(status.out).toContain(oldHash);
    expect(status.out).toContain(newHash);
    expect(status.out).toContain("retired: removed");
    expect(status.out).toContain("new-policy: added");
    expect(status.out).toContain("refund: changed");
    expect(status.out).toContain("refund: business fields (source)");
    expect(status.out).not.toContain("business fields (promise");

    jsonResponse({ status: "conflict", baseHash: newHash, stale: true, changedOnServer: ["new-policy", "refund", "retired"], items: [
      { id: "refund", status: "conflict", fields: { source: { server: "Terms", repo: token } },
        approvalId, anchorsUpdated: true, anchorRevision: 2 },
      { id: "retired", status: "unknown" }, { id: "draft", status: "unknown" },
    ] });
    const pushed = await cli("sync", "push");
    expect(pushed.code).toBe(1);
    expect(pushed.out).toContain("refund: conflict");
    expect(pushed.out).toContain("source");
    expect(pushed.out).toContain(`refund: conflict (source) — repo-edit approval ${approvalId} (pending); anchors applied`);
    expect(pushed.out).toContain("repository edit to business fields. The server kept its own value");
    expect(pushed.out).toContain("decision_status");
    expect(pushed.out).toContain("retired: unknown");
    expect(pushed.out).toContain("Changed on server: new-policy, refund, retired");
    expect(JSON.parse(await readFile(state(), "utf8")).baseHash).toBe(oldHash);

    responses.push({ status: 409, headers: { "x-divina-base-hash": newHash },
      body: JSON.stringify({ status: 409, code: "unknown_base_hash", detail: token }) });
    expect(await cli("sync", "push")).toMatchObject({ code: 2, err: expect.stringContaining("unknown_base_hash") });
  });

  it("previews a dirty file and protects staged edits until forced", async () => {
    await writeFile(file(), oldMarkdown);
    commit();
    await writeFile(file(), editedAnchors);
    git(["add", "PROMISES.md"]);
    expect(await cli("sync", "pull")).toMatchObject({ code: 2, err: expect.stringContaining("--force") });
    exportResponse(newMarkdown, newHash);
    expect(await cli("sync", "pull", "--diff")).toMatchObject({
      code: 0, out: expect.stringContaining("+- promise: Refunds within 45 days"),
    });
    expect(await readFile(file(), "utf8")).toBe(editedAnchors);
    await expect(readFile(state(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    exportResponse(newMarkdown, newHash);
    expect((await cli("sync", "pull", "--force")).code).toBe(0);
    expect(await readFile(file(), "utf8")).toBe(newMarkdown.replace("  - files: src/refund.ts", "  - files: src/refund.ts, src/payment.ts"));
    expect(git(["show", ":PROMISES.md"])).toBe(editedAnchors);
  });

  it("does not select a remote project from a token alone", async () => {
    env = { DIVINA_TOKEN: token };
    expect(await cli("sync", "status")).toMatchObject({ code: 2, err: expect.stringContaining("remote") });
    expect(await cli("check", "--diff", "-", "--report")).toMatchObject({ code: 2, err: expect.stringContaining("remote") });
    expect(requests).toEqual([]);
  });

  it("pushes a file without a saved base and exits zero for unknown IDs", async () => {
    await writeFile(file(), oldMarkdown);
    jsonResponse({ status: "unknown", baseHash: oldHash, stale: false, changedOnServer: [], items: [
      { id: "refund", status: "unchanged", anchorRevision: 1 }, { id: "retired", status: "unknown" },
    ] });
    expect(await cli("sync", "push")).toMatchObject({ code: 0, out: expect.stringContaining("retired: unknown") });
    expect(requests[0]?.headers["x-divina-base-hash"]).toBeUndefined();
    await expect(readFile(state(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("protects an ignored file and detects a business revision with identical content", async () => {
    await writeFile(file(), oldMarkdown);
    await writeFile(join(dir, ".gitignore"), "/PROMISES.md\n");
    expect(await cli("sync", "pull")).toMatchObject({ code: 2, err: expect.stringContaining("--force") });
    exportResponse();
    expect((await cli("sync", "pull", "--force")).code).toBe(0);
    exportResponse(oldMarkdown.replace("rev=1", "rev=2"), newHash);
    expect(await cli("sync", "status")).toMatchObject({
      code: 0, out: expect.stringContaining("Server changes:\n  refund: changed\nLocal edits: none"),
    });
  });

  function remotePromises() {
    jsonResponse({ items: [{ id: "refund", promise: "Refunds within 30 days", source: "Terms",
      severity: "block", enforce: true, anchors: { files: ["src/refund.ts"], literals: ["30 near refund"] } }],
      nextCursor: null });
  }

  it("reports only finding metadata and preserves the enforced check result", async () => {
    await writeFile(file(), oldMarkdown);
    commit();
    const reasons = [{ kind: "file", anchor: "src/refund.ts", path: "src/refund.ts" },
      { kind: "literal", anchor: "30 near refund", path: "src/refund.ts" }];
    remotePromises();
    jsonResponse({ id: approvalId, repo: "acme/web", prRef: null, headSha: git(["rev-parse", "HEAD"]).trim(), ref: "main",
      via: "cli", severity: "block", verdict: null, reportedBy: "token:test", createdAt: "2026-01-01T00:00:00.000Z",
      matches: [{ promiseId: "refund", promiseRev: 1, reasons }], approvalState: [] }, 201);
    expect(await cli("check", "--diff", "-", "--report", "--fail-on-enforced", "--format", "json"))
      .toMatchObject({ code: 1, err: expect.stringContaining(approvalId) });
    const posting = requests.at(-1)!;
    expect(posting).toMatchObject({ url: projectRoute + "/findings", method: "POST" });
    expect(posting.body).not.toMatch(/diff --git|private source|const refund/);
    expect(JSON.parse(posting.body)).toEqual({
      repo: "acme/web", ref: "main", headSha: git(["rev-parse", "HEAD"]).trim(), via: "cli", severity: "block",
      matches: [{ promiseId: "refund", reasons }],
    });
  });

  it.each([
    [["--report"], 0],
    [["--report", "--fail-on-enforced"], 1],
    [["--report-required", "--fail-on-enforced"], 2],
  ] as const)("reports a write error with flags %j and exits %i", async (flags, code) => {
    await writeFile(file(), oldMarkdown);
    commit();
    remotePromises();
    jsonResponse({ status: 403, code: "forbidden", detail: "No findings scope for " + token }, 403);
    expect(await cli("check", "--diff", "-", ...flags))
      .toMatchObject({ code, out: expect.stringContaining("refund [enforced]"), err: expect.stringContaining("report") });
    expect(requests.at(-1)?.url).toBe(projectRoute + "/findings");
  });
});
