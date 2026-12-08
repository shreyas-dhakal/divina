// End-to-end check for /sources and /reports: real Postgres, the real server (with a fake model client, so no
// network and no API key), and the built web app.
//
//   pnpm build
//   DATABASE_URL=postgresql://localhost/postgres node apps/web/scripts/e2e-sources.mjs
//
// Same requirements as e2e.mjs. Server actions (accept, reject, run extraction) are not driven here: the
// script calls the same API endpoints the actions call and checks what the pages show afterwards.
import { spawn } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { createServer } from "node:net"
import { createRequire } from "node:module"
import { migrate } from "../../server/dist/migrate.js"
import { bootstrap } from "../../server/dist/bootstrap.js"
import { buildServer } from "../../server/dist/server.js"
import { newSession, seal, cookieName } from "../lib/session.ts"

const { Pool } = createRequire(new URL("../../server/package.json", import.meta.url))("pg")
const base = process.env.DATABASE_URL
if (!base) throw new Error("Set DATABASE_URL to an operator login (can create databases and roles)")
const suffix = randomBytes(5).toString("hex")
const db = `divina_e2e_src_${suffix}`
const role = `divina_e2e_src_app_${suffix}`
const password = randomBytes(24).toString("hex")
const sessionSecret = randomBytes(32).toString("hex")
const procs = []
let failures = 0
let api

const free = () => new Promise((res) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)) }) })
const check = (name, ok, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? `  ${extra}` : ""}`); if (!ok) failures++ }
async function until(url) { for (let i = 0; i < 120; i++) { try { const r = await fetch(url); if (r.status < 500) return r } catch {} await new Promise((r) => setTimeout(r, 500)) } throw new Error(`${url} did not come up`) }

const REFUND = "Annual plans can be refunded pro rata within 30 days of purchase."
const FLUFF = "We aim to make the service pleasant for everyone."
const DOC = `# Terms of Service\n\n## 4.2 Refunds\n${REFUND}\n${FLUFF}\n`
const fake = {
  id: "fake-1",
  allowRestricted: false,
  async complete() {
    return {
      candidates: [{ quote: REFUND, promise: "Annual plans can be refunded within 30 days", value: [{ key: "refund_window_days", value: "30" }],
        scope: [{ key: "plan", value: "annual" }], severity: "block", confidence: 0.92, rationale: "States a measurable refund window." }],
      unconverted: [{ quote: FLUFF, reason: "Aspirational, not measurable" }],
    }
  },
}

const control = new Pool({ connectionString: base })
control.on("error", () => {})
let server
let owner
let pool
try {
  await control.query(`create database ${db}`)
  await control.query(`create role ${role} login password '${password}'`)
  const admin = new URL(base); admin.pathname = `/${db}`
  owner = new Pool({ connectionString: admin.href })
  owner.on("error", () => {})
  await migrate(owner)
  const grants = (await import("node:fs/promises")).readFile(new URL("../../../infra/scripts/runtime-grants.sql", import.meta.url), "utf8")
  await owner.query((await grants).replaceAll(/\bdivina_app\b/g, `"${role}"`))
  const { token } = await bootstrap(owner, "acme", "web", ["promises:read", "promises:write", "admin", "findings:write", "findings:read"], 30, true)
  const app = new URL(admin); app.username = role; app.password = password
  pool = new Pool({ connectionString: app.href, max: 4 })
  pool.on("error", () => {})
  server = await buildServer(pool, { logger: false, imports: { extraction: "on", modelClient: fake } })
  const serverPort = await free()
  await server.listen({ port: serverPort, host: "127.0.0.1" })
  const serverUrl = `http://127.0.0.1:${serverPort}`
  const p = `${serverUrl}/v1/orgs/acme/projects/web`
  // Operator routes (sources, review) need a human session; machine routes (findings) keep an API token.
  const signIn = await fetch(`${serverUrl}/v1/orgs/acme/auth/token-signin`, { method: "POST", headers: { authorization: `Bearer ${token}` } })
  const issued = await signIn.json()
  api = (path, init = {}, bearer = issued.session) => fetch(`${p}${path}`, { ...init, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", ...init.headers } })

  const webPort = await free()
  const webDir = new URL("..", import.meta.url).pathname
  const web = spawn("pnpm", ["exec", "next", "start", "-p", String(webPort)], {
    cwd: webDir, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, DIVINA_SERVER_URL: serverUrl, DIVINA_ORG: "acme", DIVINA_PROJECT: "web", DIVINA_SESSION_SECRET: sessionSecret, DIVINA_COOKIE_SECURE: "false" },
  })
  procs.push(web)
  const url = `http://127.0.0.1:${webPort}`
  await until(`${url}/login`)
  const cookie = `${cookieName(false)}=${seal(newSession(issued), sessionSecret)}`
  const get = (path, c = cookie) => fetch(`${url}${path}`, { redirect: "manual", headers: c ? { cookie: c } : {} })

  let r = await get("/sources", "")
  check("/sources without a session redirects to /login", r.status >= 300 && r.status < 400, `${r.status}`)
  r = await get("/reports", "")
  check("/reports without a session redirects to /login", r.status >= 300 && r.status < 400, `${r.status}`)

  let html = await (await get("/sources")).text()
  check("empty sources list", html.includes("No sources yet"))

  const src = await (await api("/sources", { method: "POST", body: JSON.stringify({ title: "Terms of Service 2026", kind: "terms", sensitivity: "internal", text: DOC }) })).json()
  html = await (await get("/sources")).text()
  check("source is listed with extraction not run", html.includes("Terms of Service 2026") && html.includes("Not extracted"))

  html = await (await get(`/sources/${src.id}`)).text()
  check("detail shows the source and offers extraction", html.includes("Run extraction") && html.includes("Run extraction to find clauses"))

  const ex = await (await api(`/sources/${src.id}/extract`, { method: "POST", body: "{}" })).json()
  for (let i = 0; i < 40; i++) { const im = await (await api(`/imports/${ex.import.id}`)).json(); if (im.status === "ready") break; await new Promise((r) => setTimeout(r, 250)) }
  html = await (await get("/sources")).text()
  check("list shows the source as extracted", html.includes("Extracted"))
  html = await (await get(`/sources/${src.id}`)).text()
  check("detail shows the proposed clause with quote, confidence and review controls",
    html.includes(REFUND) && html.includes("92% high") && html.includes("Accept as promise") && html.includes("Reject"))
  check("detail shows the skipped clause", html.includes(FLUFF) && html.includes("Aspirational, not measurable"))
  check("the session secret never appears in the page", !html.includes(issued.session.split(".")[1]))

  const cands = await (await api(`/sources/${src.id}/candidates`)).json()
  const cid = cands.items[0].id
  let cr = await api(`/candidates/${cid}/confirm`, { method: "POST", body: JSON.stringify({}) })
  const confirmed = await cr.json()
  check("confirm creates a promise", cr.status === 201 && confirmed.promise.id, `${cr.status}`)
  html = await (await get(`/sources/${src.id}?state=confirmed`)).text()
  check("confirmed filter links to the new promise", html.includes(`/promises/${confirmed.promise.id}`) && !html.includes("Accept as promise"))
  html = await (await get(`/sources/${src.id}`)).text()
  check("proposed filter is now empty", html.includes("No proposed clauses"))

  // The source text changes after extraction: the page says the extraction is stale.
  await api("/sources", { method: "POST", body: JSON.stringify({ title: "Terms of Service 2026", kind: "terms", sensitivity: "internal", text: `${DOC}\nA new paragraph.\n` }) })
  html = await (await get(`/sources/${src.id}`)).text()
  check("a changed source is marked stale", html.includes("Text changed since extraction"))

  // Reports: a finding on the confirmed promise.
  const f = await api("/findings", { method: "POST", body: JSON.stringify({
    repo: "acme/web", prRef: "acme/web#12", via: "action", severity: "review",
    matches: [{ promiseId: confirmed.promise.id, reasons: [{ kind: "file", path: "src/billing/refunds.ts", anchor: "src/billing/**" }] }],
  }) }, token)
  check("finding accepted by the server", f.status === 201, `${f.status}`)
  html = await (await get("/reports")).text()
  check("report shows coverage and the open finding", html.includes("Promise coverage") && html.includes("acme/web#12") && html.includes(confirmed.promise.id))
  check("report shows exceptions section", html.includes("active exceptions"))
  r = await get("/reports/export?format=csv&section=findings"); let body = await r.text()
  check("findings CSV downloads", r.status === 200 && r.headers.get("content-type")?.startsWith("text/csv") && body.includes("acme/web#12"), `${r.status}`)
  r = await get("/reports/export?format=md"); body = await r.text()
  check("Markdown export downloads", r.status === 200 && body.includes("# Divina report: acme / web") && body.includes("acme/web#12"), `${r.status}`)
  r = await get("/reports/export?format=csv&section=promises", ""); check("export needs a session", r.status >= 300 && r.status < 400, `${r.status}`)

  // A viewer session cannot open sources: the page explains why. Reports still work: a session may read findings.
  const viewerId = randomUUID()
  const viewerBearer = `dvs_${issued.user ? (await owner.query("select id from orgs where slug = 'acme'")).rows[0].id : ""}.${randomBytes(32).toString("base64url")}`
  const orgId = viewerBearer.slice(4).split(".")[0]
  await owner.query("insert into users (id, email) values ($1, $2)", [viewerId, `${viewerId}@example.test`])
  await owner.query("insert into memberships values ($1, $2, 'viewer')", [orgId, viewerId])
  await owner.query("insert into approval_sessions (org_id, user_id, secret_hash, expires_at) values ($1, $2, $3, now() + interval '1 hour')",
    [orgId, viewerId, createHash("sha256").update(viewerBearer).digest()])
  const viewerCookie = `${cookieName(false)}=${seal(newSession({ session: viewerBearer, id: randomUUID(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(), user: { id: viewerId, role: "viewer" } }), sessionSecret)}`
  html = await (await get("/sources", viewerCookie)).text()
  check("a viewer session gets an explained refusal on /sources", html.includes("Sources need a signed-in admin or editor session"))
  html = await (await get("/reports", viewerCookie)).text()
  check("a viewer session still gets promise coverage and findings", html.includes("Promise coverage") && html.includes("acme/web#12"))
  r = await get("/reports/export?format=csv&section=findings", viewerCookie)
  check("findings CSV downloads for a viewer session", r.status === 200 && r.headers.has("content-disposition"), `${r.status}`)
} catch (e) {
  console.error(e); failures++
} finally {
  for (const p of procs) p.kill("SIGTERM")
  await server?.close().catch(() => {})
  await pool?.end().catch(() => {})
  await owner?.end().catch(() => {})
  await new Promise((r) => setTimeout(r, 500))
  await control.query(`drop database if exists ${db} with (force)`).catch(() => {})
  await control.query(`drop role if exists ${role}`).catch(() => {})
  await control.end()
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed")
process.exit(failures ? 1 : 0)
