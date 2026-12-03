// Infrastructure for the end-to-end harness: scratch database, real server process,
// a recording reverse proxy, a stub GitHub API, and a check recorder.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createWriteStream, readFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireFrom = (pkg) => createRequire(join(ROOT, pkg, "package.json"));
export const importFrom = (pkg, specifier) => import(pathToFileURL(requireFrom(pkg).resolve(specifier)).href);
export const serverDist = (file) => import(pathToFileURL(join(ROOT, "apps/server/dist", file)).href);
export const pkgDist = (pkg, file = "index.js") => import(pathToFileURL(join(ROOT, "packages", pkg, "dist", file)).href);

export const results = [];
export function check(scenario, name, ok, evidence = "") {
  results.push({ scenario, name, ok: Boolean(ok), evidence: String(evidence).slice(0, 1500) });
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${scenario} ${name}${ok || !evidence ? "" : "\n         " + String(evidence).slice(0, 600).replace(/\n/g, "\n         ")}`);
  return Boolean(ok);
}
export function section(title) {
  console.log(`\n=== ${title} ===`);
}
export function show(label, text) {
  console.log(`    $ ${label}`);
  for (const line of String(text).trimEnd().split("\n")) console.log(`      ${line}`);
}

// Async on purpose: the recording proxy lives in this process, so a sync spawn would block it.
export function run(cmd, args, options = {}) {
  return new Promise((ok) => {
    const child = spawn(cmd, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("close", (status) => ok({ status, stdout, stderr }));
  });
}

function runSync(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...options });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

export function git(cwd, ...args) {
  const r = runSync("git", args, { cwd });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

export async function waitFor(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch { /* retry */ }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function freePort() {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
    s.on("error", fail);
  });
}

/** Creates a database + non-owner runtime role, migrates, applies runtime grants. */
export async function provisionDatabase(baseUrl) {
  const pg = await importFrom("apps/server", "pg");
  const Pool = pg.Pool ?? pg.default.Pool;
  const { migrate } = await serverDist("migrate.js");
  const suffix = randomBytes(5).toString("hex");
  const db = `divina_e2e_${suffix}`;
  const role = `divina_e2e_${suffix}`;
  const password = randomBytes(15).toString("hex");
  const control = new Pool({ connectionString: baseUrl });
  control.on("error", () => {});
  await control.query(`create database ${db}`);
  await control.query(`create role ${role} login password '${password}' nosuperuser nocreatedb nocreaterole nobypassrls`);
  const url = new URL(baseUrl);
  url.pathname = `/${db}`;
  const owner = new Pool({ connectionString: url.href });
  owner.on("error", () => {});
  await migrate(owner);
  const grants = readFileSync(join(ROOT, "infra/scripts/runtime-grants.sql"), "utf8");
  await owner.query(grants.replaceAll(/\bdivina_app\b/g, `"${role}"`));
  const runtime = new URL(url.href);
  runtime.username = role;
  runtime.password = password;
  return {
    db, role, owner, runtimeUrl: runtime.href,
    async drop() {
      await owner.end().catch(() => {});
      await control.query(`drop database if exists ${db} with (force)`).catch(() => {});
      await control.query(`drop role if exists ${role}`).catch(() => {});
      await control.end().catch(() => {});
    },
  };
}

/** Starts apps/server/dist/main.js as a real process. All output goes to logPath. */
export async function startServer({ runtimeUrl, port, logPath, webhookKey }) {
  const log = createWriteStream(logPath);
  const child = spawn(process.execPath, [join(ROOT, "apps/server/dist/main.js")], {
    cwd: join(ROOT, "apps/server"),
    env: { ...process.env, DATABASE_URL: runtimeUrl, PORT: String(port), HOST: "127.0.0.1", DIVINA_WEBHOOK_ENCRYPTION_KEY: webhookKey },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const exited = new Promise((r) => child.once("exit", r));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).ok, "server /healthz");
  return {
    url: `http://127.0.0.1:${port}`,
    async stop() {
      child.kill("SIGTERM");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
      log.end();
    },
  };
}

/** Reverse proxy that records every raw exchange so responses can be scanned later. */
export async function startRecordingProxy(targetPort) {
  const exchanges = [];
  /** Fault injection: requests whose URL matches a pattern get this status without reaching the server. */
  const failures = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const failure = failures.find(({ pattern }) => pattern.test(req.url));
      if (failure) {
        exchanges.push({ method: req.method, url: req.url, bearer: (req.headers.authorization ?? "").replace(/^Bearer /, ""), reqBody: body.toString("utf8"), status: failure.status, respHeaders: {}, respBody: "" });
        res.writeHead(failure.status, { "content-type": "application/problem+json" });
        res.end(JSON.stringify({ status: failure.status, code: "injected_failure" }));
        return;
      }
      const upstream = httpRequest({ host: "127.0.0.1", port: targetPort, method: req.method, path: req.url, headers: req.headers }, (up) => {
        const out = [];
        up.on("data", (c) => out.push(c));
        up.on("end", () => {
          const respBody = Buffer.concat(out);
          exchanges.push({
            method: req.method, url: req.url, bearer: (req.headers.authorization ?? "").replace(/^Bearer /, ""),
            reqBody: body.toString("utf8"), status: up.statusCode, respHeaders: up.headers, respBody: respBody.toString("utf8"),
          });
          res.writeHead(up.statusCode, up.headers);
          res.end(respBody);
        });
      });
      upstream.on("error", () => { res.writeHead(502); res.end(); });
      upstream.end(body);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, exchanges, failures, stop: () => new Promise((r) => server.close(r)) };
}

/** A tiny GitHub API stub: serves a PR diff, records comments and the export-pr branch/PR calls. */
export async function startGitHubStub({ diff, promisesFile }) {
  const calls = [];
  const state = { comments: [], branchExists: false, pulls: [], files: {} };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : undefined;
      const url = new URL(req.url, "http://stub");
      calls.push({ method: req.method, path: url.pathname + url.search, body });
      const json = (code, value, headers = {}) => { res.writeHead(code, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(value)); };
      const p = url.pathname;
      const base = "/repos/acme/web";
      if (req.method === "GET" && p === `${base}/pulls/12`) { res.writeHead(200, { "content-type": "application/vnd.github.diff" }); return res.end(diff); }
      if (req.method === "GET" && p === `${base}/issues/12/comments`) return json(200, state.comments);
      if (req.method === "POST" && p === `${base}/issues/12/comments`) { const c = { id: state.comments.length + 1, body: body.body }; state.comments.push(c); return json(201, c); }
      if (req.method === "PATCH" && p.startsWith(`${base}/issues/comments/`)) { const c = state.comments.find((x) => `${x.id}` === p.split("/").pop()); c.body = body.body; return json(200, c); }
      if (req.method === "GET" && p === base) return json(200, { default_branch: "main" });
      if (req.method === "GET" && p === `${base}/git/ref/heads/main`) return json(200, { object: { sha: "a".repeat(40) } });
      if (req.method === "GET" && p === `${base}/git/ref/heads/divina/promises-sync`) return state.branchExists ? json(200, { object: { sha: "a".repeat(40) } }) : json(404, { message: "Not Found" });
      if (req.method === "POST" && p === `${base}/git/refs`) { state.branchExists = true; return json(201, {}); }
      if (req.method === "GET" && p === `${base}/contents/PROMISES.md`) {
        const branch = url.searchParams.get("ref");
        const text = state.files[branch] ?? (branch === "main" ? promisesFile : undefined);
        if (text === undefined) return json(404, { message: "Not Found" });
        return json(200, { content: Buffer.from(text).toString("base64"), encoding: "base64", sha: createHash("sha1").update(text).digest("hex") });
      }
      if (req.method === "PUT" && p === `${base}/contents/PROMISES.md`) { state.files[body.branch] = Buffer.from(body.content, "base64").toString("utf8"); return json(201, {}); }
      if (req.method === "GET" && p === `${base}/pulls`) return json(200, state.pulls);
      if (req.method === "POST" && p === `${base}/pulls`) { const pull = { number: 99, html_url: "https://github.example/acme/web/pull/99", body }; state.pulls.push(pull); return json(201, pull); }
      return json(404, { message: `stub: no route for ${req.method} ${p}` });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, state, stop: () => new Promise((r) => server.close(r)) };
}

export const sha256 = (v) => createHash("sha256").update(v).digest();
export { randomBytes, randomUUID };
