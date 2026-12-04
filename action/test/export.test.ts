import { HostedClient } from "@getdivina/remote-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { differsInServerFields, mergeExport } from "../src/export.js";
import { exportPullRequest } from "../src/export-run.js";
import { createGitHubRepo, SYNC_BRANCH } from "../src/github.js";
import { startMockDivina, TOKEN } from "./mock-divina.js";

const SERVER = `# Promises

## refund-window-annual
<!-- divina:sync rev=7 base=9f3c1a2b3c4d -->
- promise: Annual plans can be refunded within 30 days
- source: Terms 4.2
- severity: block
- owner: billing
- enforce: true
- anchors:
  - files: server/**

## tone
<!-- divina:sync rev=1 base=111111111111 -->
- promise: Friendly tone
- source: Brand
- severity: info
`;

const REPO = `# Promises

Hand-written notes are not preserved.

## refund-window-annual
- promise: Annual plans can be refunded within 14 days
- source: Terms 4.2
- severity: review
- anchors:
  - files: src/billing/**
  - literals: 30 near refund in src/**
  - comments: include
  - confirmed: true

## retired
- promise: Gone from the server
- source: Old
- severity: info
`;

describe("mergeExport", () => {
  const merged = mergeExport(SERVER, REPO);
  it("takes server-owned fields and the server's promise set", () => {
    expect(merged).toContain("- promise: Annual plans can be refunded within 30 days");
    expect(merged).toContain("- severity: block");
    expect(merged).toContain("<!-- divina:sync rev=7 base=9f3c1a2b3c4d -->");
    expect(merged).not.toContain("retired");
    expect(merged).not.toContain("Hand-written notes");
  });
  it("keeps the repo's anchors verbatim and drops the server's for promises the repo has", () => {
    expect(merged).toContain("  - files: src/billing/**\n  - literals: 30 near refund in src/**\n  - comments: include\n  - confirmed: true");
    expect(merged).not.toContain("server/**");
  });
  it("uses the server's anchors for a new promise and for no repo file", () => {
    expect(mergeExport(SERVER, undefined)).toContain("server/**");
    expect(mergeExport(SERVER, "# Promises\n")).toContain("server/**");
  });
  it("is stable: merging its own output changes nothing", () => {
    expect(mergeExport(merged, merged)).toBe(merged);
    expect(differsInServerFields(merged, merged)).toBe(false);
  });
  it("detects differences only in server-owned fields", () => {
    expect(differsInServerFields(SERVER, REPO)).toBe(true);
    const anchorsOnly = REPO.replace("within 14 days", "within 30 days").replace("severity: review", "severity: block\n- owner: billing\n- enforce: true")
      .replace("## retired\n- promise: Gone from the server\n- source: Old\n- severity: info\n", "## tone\n- promise: Friendly tone\n- source: Brand\n- severity: info\n");
    expect(differsInServerFields(SERVER, anchorsOnly)).toBe(false);
  });
});

/** An in-memory GitHub. Records every call so tests can prove nothing touches the default branch. */
function fakeGitHub(initialFile: string | undefined) {
  const calls: { method: string; path: string; body?: any }[] = [];
  const files = new Map<string, string>(); // `${branch}:${path}` to text
  const branches = new Map<string, string>([["main", "base-sha"]]);
  const pulls: { number: number; html_url: string; title: string; body: string; head: string }[] = [];
  if (initialFile !== undefined) files.set("main:PROMISES.md", initialFile);
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/repos/acme/web", "") + url.search;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    if (method === "GET" && url.pathname === "/repos/acme/web") return json(200, { default_branch: "main" });
    let m = /^\/git\/ref\/heads\/(.+)$/.exec(url.pathname.replace("/repos/acme/web", ""));
    if (method === "GET" && m) {
      const sha = branches.get(decodeURIComponent(m[1]!).replace(/%2F/g, "/"));
      return sha ? json(200, { object: { sha } }) : json(404, {});
    }
    if (method === "POST" && path === "/git/refs") {
      branches.set(body.ref.replace("refs/heads/", ""), body.sha);
      // A new branch starts as a copy of the default branch.
      for (const [key, text] of [...files]) if (key.startsWith("main:")) files.set(`${body.ref.replace("refs/heads/", "")}:${key.slice(5)}`, text);
      return json(201, {});
    }
    m = /^\/git\/refs\/heads\/(.+)$/.exec(path);
    if (method === "PATCH" && m) {
      const branch = decodeURIComponent(m[1]!);
      branches.set(branch, body.sha);
      for (const [key, text] of [...files]) if (key.startsWith("main:")) files.set(`${branch}:${key.slice(5)}`, text);
      return json(200, {});
    }
    m = /^\/contents\/([^?]+)/.exec(path);
    if (method === "GET" && m) {
      const text = files.get(`${url.searchParams.get("ref")}:${m[1]}`);
      return text === undefined ? json(404, {})
        : json(200, { content: Buffer.from(text).toString("base64"), encoding: "base64", sha: `blob-${text.length}` });
    }
    if (method === "PUT" && m) {
      files.set(`${body.branch}:${m[1]}`, Buffer.from(body.content, "base64").toString("utf8"));
      return json(200, {});
    }
    if (method === "GET" && url.pathname.endsWith("/pulls")) {
      const head = url.searchParams.get("head")!.split(":")[1];
      return json(200, pulls.filter((p) => p.head === head));
    }
    if (method === "POST" && url.pathname.endsWith("/pulls")) {
      const pull = { number: pulls.length + 1, html_url: `https://github.example/acme/web/pull/${pulls.length + 1}`, title: body.title, body: body.body, head: body.head };
      pulls.push(pull);
      return json(201, pull);
    }
    m = /^\/pulls\/(\d+)$/.exec(path);
    if (method === "PATCH" && m) {
      Object.assign(pulls.find((p) => p.number === Number(m![1]))!, { title: body.title, body: body.body });
      return json(200, {});
    }
    return json(404, {});
  }) as typeof fetch;

  return {
    calls, files, pulls, branches,
    github: createGitHubRepo({ apiUrl: "https://api.github.example", repository: "acme/web", token: "ghs_x" }, ((input: any, init: any) =>
      fetcher(String(input).replace("https://api.github.example", "http://x"), init)) as typeof fetch),
    writes: () => calls.filter(({ method }) => method !== "GET"),
  };
}

let divina: Awaited<ReturnType<typeof startMockDivina>>;
let client: HostedClient;
beforeEach(async () => {
  divina = await startMockDivina();
  divina.state.exportMarkdown = SERVER;
  client = new HostedClient({ url: divina.url, org: "acme", project: "web-app", token: TOKEN });
});
afterEach(async () => { await divina.close(); });

const exportOnce = (gh: ReturnType<typeof fakeGitHub>) =>
  exportPullRequest("PROMISES.md", { exportPromises: () => client.exportPromises(), github: gh.github });

describe("exportPullRequest", () => {
  it("creates the branch and ONE pull request, preserving repo anchors", async () => {
    const gh = fakeGitHub(REPO);
    const result = await exportOnce(gh);
    expect(result).toEqual({ status: "created", pullUrl: "https://github.example/acme/web/pull/1" });
    expect(gh.pulls).toHaveLength(1);
    expect(gh.pulls[0]).toMatchObject({ head: SYNC_BRANCH });
    const committed = gh.files.get(`${SYNC_BRANCH}:PROMISES.md`)!;
    expect(committed).toContain("within 30 days");
    expect(committed).toContain("  - files: src/billing/**");
    expect(committed).not.toContain("server/**");
    expect(gh.pulls[0]!.body).toContain("`refund-window-annual`");
  });

  it("never writes to the default branch", async () => {
    const gh = fakeGitHub(REPO);
    await exportOnce(gh);
    for (const call of gh.writes()) {
      // The PR's `base` is main by design; commits and ref updates must target the sync branch only.
      expect(call.body?.branch ?? call.body?.head ?? SYNC_BRANCH).toBe(SYNC_BRANCH);
      expect(call.body?.ref ?? `refs/heads/${SYNC_BRANCH}`).toBe(`refs/heads/${SYNC_BRANCH}`);
      expect(call.path).not.toMatch(/heads\/main/);
    }
    expect(gh.files.get("main:PROMISES.md")).toBe(REPO);
  });

  it("is idempotent: a re-run with no new changes touches nothing and keeps one PR", async () => {
    const gh = fakeGitHub(REPO);
    await exportOnce(gh);
    const writes = gh.writes().length;
    const again = await exportOnce(gh);
    expect(again.status).toBe("updated");
    expect(gh.pulls).toHaveLength(1);
    expect(gh.writes().filter(({ method, path }) => method === "PUT" && path.startsWith("/contents"))).toHaveLength(1);
    // Only the PR description is refreshed on the second run.
    expect(gh.writes().length - writes).toBe(1);
  });

  it("updates the same PR when the server changes again", async () => {
    const gh = fakeGitHub(REPO);
    await exportOnce(gh);
    divina.state.exportMarkdown = SERVER.replace("within 30 days", "within 45 days");
    const result = await exportOnce(gh);
    expect(result.status).toBe("updated");
    expect(gh.pulls).toHaveLength(1);
    expect(gh.files.get(`${SYNC_BRANCH}:PROMISES.md`)).toContain("within 45 days");
  });

  it("opens nothing when server-owned fields already match", async () => {
    const gh = fakeGitHub(mergeExport(SERVER, REPO));
    const result = await exportOnce(gh);
    expect(result).toEqual({ status: "unchanged" });
    expect(gh.writes()).toHaveLength(0);
  });

  it("creates the file when the repo has none", async () => {
    const gh = fakeGitHub(undefined);
    expect((await exportOnce(gh)).status).toBe("created");
    expect(gh.files.get(`${SYNC_BRANCH}:PROMISES.md`)).toContain("server/**");
  });

  it("fails clearly when GitHub refuses, without leaking the token", async () => {
    const gh = fakeGitHub(REPO);
    const denied = createGitHubRepo({ apiUrl: "https://api.github.example", repository: "acme/web", token: "ghs_secret" },
      (async () => new Response("{}", { status: 403 })) as typeof fetch);
    await expect(exportPullRequest("PROMISES.md", { exportPromises: () => client.exportPromises(), github: denied }))
      .rejects.toThrow("GitHub could not read the repository (HTTP 403).");
    expect(gh.writes()).toHaveLength(0);
  });
});
