// End-to-end check: real Postgres, the real server, bootstrap script, and the built web app.
//
//   pnpm build
//   DATABASE_URL=postgresql://localhost/postgres node apps/web/scripts/e2e.mjs
//
// DATABASE_URL must be an operator login that can create databases and roles (as in the server
// tests). The script creates and drops a temporary database. Needs Node 22.18+ (it imports the
// web app's session.ts to forge the same sealed cookie that sign-in sets).
import { spawn, execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { createServer } from "node:net"
import { createRequire } from "node:module"
import { migrate } from "../../server/dist/migrate.js"
import { loginNonceCookie } from "../lib/login-csrf.ts"
import { newSession, seal, cookieName } from "../lib/session.ts"

const { Pool } = createRequire(new URL("../../server/package.json", import.meta.url))("pg")
const base = process.env.DATABASE_URL
if (!base) throw new Error("Set DATABASE_URL to an operator login (can create databases and roles)")
const suffix = randomBytes(5).toString("hex")
const db = `divina_e2e_${suffix}`
const role = `divina_e2e_app_${suffix}`
const password = randomBytes(24).toString("hex")
const sessionSecret = randomBytes(32).toString("hex")
const cookieSecure = process.env.DIVINA_COOKIE_SECURE === "true"
const procs = []
let failures = 0

const free = () => new Promise((res) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)) }) })
const check = (name, ok, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? `  ${extra}` : ""}`); if (!ok) failures++ }
const start = (cmd, args, env, cwd) => { const p = spawn(cmd, args, { env: { ...process.env, ...env }, cwd, stdio: ["ignore", "pipe", "pipe"] }); p.stderr.on("data", (d) => process.stderr.write(d)); procs.push(p); return p }
async function until(url, init) { for (let i = 0; i < 120; i++) { try { const r = await fetch(url, init); if (r.status < 500) return r } catch {} await new Promise((r) => setTimeout(r, 500)) } throw new Error(`${url} did not come up`) }

const control = new Pool({ connectionString: base })
try {
  await control.query(`create database ${db}`)
  await control.query(`create role ${role} login password '${password}'`)
  const admin = new URL(base); admin.pathname = `/${db}`
  const owner = new Pool({ connectionString: admin.href })
  await migrate(owner)
  // The same runtime grants the real deployment uses (infra/scripts/runtime-grants.sql), for this test role.
  const grants = await readFile(new URL("../../../infra/scripts/runtime-grants.sql", import.meta.url), "utf8")
  await owner.query(grants.replaceAll(/\bdivina_app\b/g, role))
  await owner.end()

  // The bootstrap script creates the org, project and an org-wide admin token (the only kind that can sign in).
  const token = execFileSync("node", ["apps/server/dist/bootstrap.js", "acme", "web", "promises:read,promises:write,admin", "1", "org-wide"], {
    env: { ...process.env, DATABASE_ADMIN_URL: admin.href }, cwd: new URL("../../..", import.meta.url).pathname, encoding: "utf8",
  }).trim()
  check("bootstrap printed a token", /^dvn_/.test(token))

  const app = new URL(admin); app.username = role; app.password = password
  const serverPort = await free()
  start("node", ["apps/server/dist/main.js"], { DATABASE_URL: app.href, PORT: String(serverPort) }, new URL("../../..", import.meta.url).pathname)
  const serverUrl = `http://127.0.0.1:${serverPort}`
  await until(`${serverUrl}/healthz`)

  const { parsePromisesMarkdown } = await import("@getdivina/spec")
  const { promises } = parsePromisesMarkdown(await readFile(new URL("../../../examples/PROMISES.md", import.meta.url), "utf8"))
  // Operator writes need a human session (F-05): exchange the token for one, as the web sign-in does.
  const signIn = await fetch(`${serverUrl}/v1/orgs/acme/auth/token-signin`, { method: "POST", headers: { authorization: `Bearer ${token}` } })
  const issued = await signIn.json()
  check("token sign-in mints a human session", signIn.status === 201 && /^dvs_/.test(issued.session), `${signIn.status}`)
  const direct = await fetch(`${serverUrl}/v1/orgs/acme/projects/web/promises`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(promises[0]) })
  check("an admin API token can no longer publish", direct.status === 403 && (await direct.json()).code === "human_required", `${direct.status}`)
  for (const p of promises) {
    const r = await fetch(`${serverUrl}/v1/orgs/acme/projects/web/promises`, { method: "POST", headers: { authorization: `Bearer ${issued.session}`, "content-type": "application/json" }, body: JSON.stringify(p) })
    if (r.status !== 201) throw new Error(`publish ${p.id}: ${r.status} ${await r.text()}`)
  }
  console.log(`published ${promises.length} promises`)

  const webPort = await free()
  const webDir = new URL("..", import.meta.url).pathname
  start("pnpm", ["exec", "next", "start", "-p", String(webPort)], {
    DIVINA_SERVER_URL: serverUrl, DIVINA_ORG: "acme", DIVINA_PROJECT: "web", DIVINA_SESSION_SECRET: sessionSecret, DIVINA_COOKIE_SECURE: String(cookieSecure),
  }, webDir)
  const web = `http://127.0.0.1:${webPort}`
  await until(`${web}/login`)

  const webSession = newSession(issued)
  const cookie = `${cookieName(cookieSecure)}=${seal(webSession, sessionSecret)}`
  const get = (path, c = cookie) => fetch(`${web}${path}`, { redirect: "manual", headers: c ? { cookie: c } : {} })

  let r = await get("/promises", "")
  check("/promises without a session redirects to /login", r.status >= 300 && r.status < 400 && r.headers.get("location")?.includes("/login"), `${r.status} -> ${r.headers.get("location")}`)

  r = await get("/promises"); let html = await r.text()
  check("/promises with a session shows server promises", r.status === 200 && promises.every((p) => html.includes(p.id)) && html.includes("Server ·"), `${r.status}, ${promises.length} ids found`)
  check("/promises shows revisions", /r1/.test(html))
  check("neither the API token nor the session bearer appears in HTML", !html.includes(token) && !html.includes(token.split(".")[2]) && !html.includes(issued.session) && !html.includes(issued.session.split(".")[1]))

  r = await get(`/promises/${promises[0].id}`); html = await r.text()
  check("detail shows revision and anchors confirmed", r.status === 200 && html.includes("Revision") && html.includes("Anchors confirmed by a human"), `${r.status}`)
  r = await get("/promises/does-not-exist"); html = await r.text(); check("unknown promise shows not-found", html.includes("Promise not found"), `${r.status}`)

  r = await get("/settings/tokens"); html = await r.text()
  check("/settings/tokens lists the bootstrap token by prefix", r.status === 200 && html.includes(token.slice(0, 12)) && html.includes("promises:read"), `${r.status}`)
  check("the token secret is not in the tokens page", !html.includes(token.split(".")[2]))

  // A token created through the API shows up, and a revoked one is marked.
  const created = await (await fetch(`${serverUrl}/v1/orgs/acme/tokens`, { method: "POST", headers: { authorization: `Bearer ${issued.session}`, "content-type": "application/json" }, body: JSON.stringify({ name: "e2e-agent", kind: "agent", scopes: ["promises:read"], project: "web" }) })).json()
  html = await (await get("/settings/tokens")).text()
  check("a newly created token is listed", html.includes("e2e-agent") && html.includes(created.item.prefix) && !html.includes(created.token.split(".")[2]))

  const fake = { session: "dvs_" + "0".repeat(8) + "-0000-0000-0000-000000000000." + "A".repeat(43), id: "x", expiresAt: new Date(Date.now() + 3600_000).toISOString(), user: { role: "admin" } }
  const bad = `${cookieName(cookieSecure)}=${seal(newSession(fake), sessionSecret)}`
  // The redirect happens while streaming (the page has a loading state), so it arrives in the body.
  html = await (await get("/promises", bad)).text()
  check("an unknown session redirects to /login?error=unauthorised", html.includes("/login?error=unauthorised"))
  r = await get("/promises", `${cookieName(cookieSecure)}=${seal(newSession(issued), "x".repeat(40))}`)
  check("a cookie sealed with another secret is ignored", r.status >= 300 && r.status < 400)

  // The sign-in form carries a CSRF token bound to a nonce cookie that /login sets.
  r = await fetch(`${web}/login`, { redirect: "manual" }); html = await r.text()
  const nonceCookie = r.headers.getSetCookie().find((c) => c.startsWith(`${loginNonceCookie(cookieSecure)}=`))
  check("/login sets an httpOnly SameSite=Strict nonce cookie and renders a form token",
    !!nonceCookie && /httponly/i.test(nonceCookie) && /samesite=strict/i.test(nonceCookie)
      && /;\s*secure(?:;|$)/i.test(nonceCookie) === cookieSecure
      && /name="loginToken"/.test(html) && !/name="loginToken"[^>]*value=""/.test(html))

  // Ending the session revokes it on the server.
  const out = await fetch(`${serverUrl}/v1/orgs/acme/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${issued.session}` } })
  check("logout revokes the session: the web cookie stops working", out.status === 200 && /unauthorised/.test(await (await get("/promises")).text()))

  // Local preview mode still runs with no server at all.
  const localPort = await free()
  start("pnpm", ["exec", "next", "start", "-p", String(localPort)], { DIVINA_WEB_SOURCE: "local", DIVINA_SERVER_URL: "" }, webDir)
  await until(`http://127.0.0.1:${localPort}/login`)
  r = await fetch(`http://127.0.0.1:${localPort}/promises`); html = await r.text()
  check("local preview mode lists promises from the file", r.status === 200 && html.includes("Local preview ·") && promises.every((p) => html.includes(p.id)), `${r.status}`)
  // Optional: run a browser script (e.g. Playwright screenshots) against the live stack.
  if (process.env.E2E_BROWSER_SCRIPT) {
    execFileSync("node", [process.env.E2E_BROWSER_SCRIPT], { stdio: "inherit", env: { ...process.env, WEB_URL: web, API_TOKEN: token, API_SESSION: issued.session } })
  }
} catch (e) {
  console.error(e); failures++
} finally {
  for (const p of procs) p.kill("SIGTERM")
  await new Promise((r) => setTimeout(r, 500))
  await control.query(`drop database if exists ${db} with (force)`).catch(() => {})
  await control.query(`drop role if exists ${role}`).catch(() => {})
  await control.end()
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed")
process.exit(failures ? 1 : 0)
