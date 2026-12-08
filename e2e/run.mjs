// End-to-end verification of the hosted loop against the REAL apps/server.
// Usage: DATABASE_URL=postgres://$(whoami)@localhost:5432/postgres node e2e/run.mjs   (see e2e/run.sh)
import { createHmac } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ROOT, check, freePort, git, importFrom, pkgDist, provisionDatabase, randomBytes, randomUUID, results, run, section,
  serverDist, sha256, show, startGitHubStub, startRecordingProxy, startServer, waitFor,
} from "./lib.mjs";

const baseUrl = process.env.DATABASE_URL;
if (!baseUrl) throw new Error('Set DATABASE_URL, e.g. export DATABASE_URL="postgres://$(whoami)@localhost:5432/postgres"');
const work = process.env.E2E_WORKDIR ?? mkdtempSync(join(tmpdir(), "divina-e2e-"));
mkdirSync(work, { recursive: true });
const repo = join(work, "repo");
const logPath = join(work, "server.log");
const cacheDir = join(work, "cache");
console.log(`workdir: ${work}`);

const { HostedClient, HostedError } = await pkgDist("remote-store");
const { parsePromisesMarkdown } = await importFrom("packages/cli", "@getdivina/spec");
const { bootstrap, issueToken } = await serverDist("bootstrap.js");
const { WebhookNotifier, webhookTarget } = await serverDist("notify.js");
const { Client } = await importFrom("packages/mcp", "@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = await importFrom("packages/mcp", "@modelcontextprotocol/sdk/client/stdio.js");

// ---------------------------------------------------------------- setup
section("Setup: scratch database, real server, tokens");
const dbh = await provisionDatabase(baseUrl);
const cleanup = async () => { await dbh.drop().catch(() => {}); };
process.on("uncaughtException", async (error) => { console.error(error); await cleanup(); process.exit(2); });
process.on("unhandledRejection", async (error) => { console.error(error); await cleanup(); process.exit(2); });
const owner = dbh.owner;
const webhookKey = randomBytes(32).toString("base64url");
const serverPort = await freePort();
const server = await startServer({ runtimeUrl: dbh.runtimeUrl, port: serverPort, logPath, webhookKey });
const proxy = await startRecordingProxy(serverPort);
const secretsSeen = new Set(); // every credential we mint, for the log scan

const admin = await bootstrap(owner, "acme", "web", ["promises:read", "promises:write", "admin"]);
const ci = await issueToken(owner, admin.orgId, admin.projectId, ["promises:read", "sync:write", "findings:write", "impact:read", "approvals:request"]);
const orgAdmin = await issueToken(owner, admin.orgId, null, ["admin"]);
const readOnly = await issueToken(owner, admin.orgId, admin.projectId, ["promises:read"]);
for (const t of [admin.token, ci, orgAdmin, readOnly]) secretsSeen.add(t);
await owner.query("select 1");
async function humanSession(role) {
  const userId = randomUUID();
  const bearer = `dvs_${admin.orgId}.${randomBytes(32).toString("base64url")}`;
  await owner.query("insert into users (id, email) values ($1, $2)", [userId, `${userId}@example.test`]);
  await owner.query("insert into memberships values ($1, $2, $3)", [admin.orgId, userId, role]);
  await owner.query("insert into approval_sessions (org_id, user_id, secret_hash, expires_at) values ($1, $2, $3, now() + interval '2 hours')", [admin.orgId, userId, sha256(bearer)]);
  secretsSeen.add(bearer);
  return bearer;
}
const human = await humanSession("admin");
console.log(`  server ${server.url} (pid log: ${logPath}), recording proxy ${proxy.url}, db ${dbh.db} as non-owner role ${dbh.role}`);

const hc = (token, project = "web") => new HostedClient({ url: proxy.url, org: "acme", project, token });
// Operator writes (publish, replace, account import) need a human session since F-05; tokens are refused.
const adminClient = hc(human);
const ciClient = hc(ci);
const orgClient = hc(orgAdmin);

// Seed promises from examples/PROMISES.md through the real admin route.
const examples = parsePromisesMarkdown(readFileSync(join(ROOT, "examples/PROMISES.md"), "utf8")).promises;
for (const record of examples) await adminClient.publishPromise(record);
console.log(`  published ${examples.length} promises from examples/PROMISES.md`);

// Scratch git repo with a tiny code base containing the refund constant.
rmSync(repo, { recursive: true, force: true });
mkdirSync(join(repo, "src/billing/refunds"), { recursive: true });
mkdirSync(join(repo, "src/auth/sso"), { recursive: true });
writeFileSync(join(repo, "src/billing/refunds/index.ts"), "// Annual refund policy\nexport const refundWindowDays = 30;\nexport function canRefund(daysSincePurchase: number): boolean {\n  return daysSincePurchase <= refundWindowDays;\n}\n");
writeFileSync(join(repo, "src/auth/sso/index.ts"), "export const ssoEnabled = true;\n");
writeFileSync(join(repo, "divina.json"), JSON.stringify({ store: "remote", remote: { url: proxy.url, org: "acme", project: "web", cacheDir } }, null, 2));
writeFileSync(join(repo, ".gitignore"), ".divina/\n");
git(repo, "init", "-q", "-b", "main");
git(repo, "config", "user.email", "dev@example.test");
git(repo, "config", "user.name", "Dev");
git(repo, "add", "-A");
git(repo, "commit", "-qm", "initial code");

const cliEnv = { ...process.env, DIVINA_TOKEN: ci, GITHUB_REPOSITORY: "acme/web" };
const cliOutputs = [];
async function cli(args, env = cliEnv) {
  const r = await run(process.execPath, [join(ROOT, "packages/cli/dist/index.js"), ...args], { cwd: repo, env });
  cliOutputs.push(r.stdout, r.stderr);
  show(`divina ${args.join(" ")}   (exit ${r.status})`, [r.stdout, r.stderr].filter(Boolean).join(""));
  return r;
}
const exportHeader = async () => (await fetch(`${server.url}/v1/orgs/acme/projects/web/export`, { headers: { authorization: `Bearer ${ci}`, accept: "text/markdown" } })).headers.get("x-divina-base-hash");
const readPromises = () => readFileSync(join(repo, "PROMISES.md"), "utf8");
const writePromises = (s) => writeFileSync(join(repo, "PROMISES.md"), s);
const state = () => JSON.parse(readFileSync(join(repo, ".divina/sync.json"), "utf8"));

// ---------------------------------------------------------------- scenario 1
section("Scenario 1: divina sync status/push/pull");
let repoEditApprovalId;
{
  let r = await cli(["sync", "status"]);
  check("S1", "status with no local file exits 0 and says so", r.status === 0 && r.stdout.includes("Local file is missing"), r.stdout + r.stderr);

  r = await cli(["sync", "pull"]);
  const base0 = await exportHeader();
  check("S1", "pull writes PROMISES.md + .divina/sync.json, exit 0, base matches server header", r.status === 0 && existsSync(join(repo, "PROMISES.md")) && state().baseHash === base0, r.stdout + r.stderr);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "pulled promises");

  // anchors-only edit
  const before = readPromises();
  const refundAnchor = "src/billing/refunds/**";
  if (!before.includes(refundAnchor)) throw new Error("expected refund anchors in pulled PROMISES.md");
  writePromises(before.replace(`files: ${refundAnchor}`, `files: ${refundAnchor}, src/billing/invoices/**`));
  r = await cli(["sync", "status"]);
  check("S1", "status reports the anchors-only edit", r.stdout.includes("refund-window-annual: anchors-only"), r.stdout);
  const revBefore = (await ciClient.getPromise("refund-window-annual")).anchorRevision;
  r = await cli(["sync", "push"]);
  const afterPromise = await ciClient.getPromise("refund-window-annual");
  check("S1", "anchors-only push applies (status updated, exit 0, server anchors + revision changed)",
    r.status === 0 && r.stdout.includes("refund-window-annual: updated") && afterPromise.anchors?.files?.includes("src/billing/invoices/**") && afterPromise.anchorRevision > revBefore,
    `${r.stdout}\nserver files=${JSON.stringify(afterPromise.anchors?.files)} rev ${revBefore}->${afterPromise.anchorRevision}`);
  check("S1", "anchors-only push leaves the project base hash unchanged", (await exportHeader()) === base0, `${base0} vs ${await exportHeader()}`);
  const noApprovals = await owner.query("select count(*)::int as n from approvals");
  check("S1", "anchors-only push creates no approval", noApprovals.rows[0].n === 0, JSON.stringify(noApprovals.rows));
  git(repo, "commit", "-qam", "anchors edit");

  // business-field edit -> conflict
  const originalText = (await ciClient.getPromise("refund-window-annual")).promise;
  writePromises(readPromises().replace(originalText, "Annual plans can be refunded within 7 days of purchase"));
  r = await cli(["sync", "status"]);
  check("S1", "status flags business edit with conflicts on push", /refund-window-annual: business fields \(promise\)/.test(r.stdout), r.stdout);
  r = await cli(["sync", "push"]);
  repoEditApprovalId = /repo-edit approval ([0-9a-f-]{36})/.exec(r.stdout)?.[1];
  const serverText = (await ciClient.getPromise("refund-window-annual")).promise;
  const ap = await owner.query("select kind, status, proposed_change from approvals");
  check("S1", "business-field edit is a recorded conflict, exit 1, server value wins",
    r.status === 1 && /refund-window-annual: conflict \(promise\) — repo-edit approval [0-9a-f-]{36} \(pending\)/.test(r.stdout) && serverText === originalText
      && ap.rows.length === 1 && ap.rows[0].kind === "repo_edit" && ap.rows[0].status === "pending",
    `${r.stdout}\nserver text=${serverText}\napprovals=${JSON.stringify(ap.rows)}`);

  // pull refuses a dirty file; --force restores server value while preserving local anchors
  r = await cli(["sync", "pull"]);
  check("S1", "pull refuses to overwrite uncommitted PROMISES.md (exit 2)", r.status === 2 && r.stderr.includes("uncommitted changes"), r.stdout + r.stderr);
  r = await cli(["sync", "pull", "--force"]);
  const pulled = readPromises();
  check("S1", "pull --force restores server business value AND preserves local anchors",
    r.status === 0 && pulled.includes(originalText) && !pulled.includes("within 7 days") && pulled.includes("src/billing/invoices/**"), r.stdout + r.stderr);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "after force pull", "--allow-empty");

  // stale base: server business edit advances base, local anchors edit still pushes
  const staleBase = state().baseHash;
  const uptime = await ciClient.getPromise("uptime-sla");
  await adminClient.replacePromise({ ...uptime, severity: "review" });
  const newBase = await exportHeader();
  writePromises(readPromises().replace("keys: audit_log_retention_days", "keys: audit_log_retention_days, retention_window_days"));
  r = await cli(["sync", "push"]);
  const retention = await ciClient.getPromise("log-retention");
  check("S1", "stale base: push succeeds, reports advanced base + changedOnServer, anchors applied, exit 0",
    staleBase !== newBase && r.status === 0 && r.stdout.includes(`Server base advanced to ${newBase}`) && r.stdout.includes("uptime-sla")
      && retention.anchors?.keys?.includes("retention_window_days"), r.stdout + r.stderr);
  git(repo, "commit", "-qam", "stale push", "--allow-empty");

  // unknown base hash
  const s = state();
  const saved = JSON.stringify(s, null, 2) + "\n";
  s.baseHash = "0".repeat(64);
  writeFileSync(join(repo, ".divina/sync.json"), JSON.stringify(s));
  writePromises(readPromises().replace("keys: audit_log_retention_days, retention_window_days", "keys: audit_log_retention_days, retention_window_days, retention_ttl"));
  r = await cli(["sync", "push"]);
  check("S1", "unknown base hash: exit 2 with unknown_base_hash message", r.status === 2 && r.stderr.includes("unknown_base_hash"), r.stdout + r.stderr);
  writeFileSync(join(repo, ".divina/sync.json"), saved);
  git(repo, "checkout", "--", "PROMISES.md");

  // mixed edit (business + anchors on one promise) and an unknown promise id
  const cur = readPromises();
  const uptimeText = (await ciClient.getPromise("uptime-sla")).promise;
  writePromises(cur.replace(uptimeText, uptimeText + " (edited)").replace("keys: SLA_UPTIME_TARGET", "keys: SLA_UPTIME_TARGET, SLA_TARGET_V2")
    + "\n## brand-new-promise\n- promise: Brand new promise made only in the repo\n- source: Sales call\n- severity: review\n- owner: sales\n");
  const approvalsBefore = (await owner.query("select count(*)::int as n from approvals")).rows[0].n;
  r = await cli(["sync", "push"]);
  const up = await ciClient.getPromise("uptime-sla");
  const approvalsAfter = (await owner.query("select count(*)::int as n from approvals")).rows[0].n;
  check("S1", "mixed edit: business field conflicts (server wins) while the same promise's anchors still apply; unknown id reported, nothing created",
    r.status === 1 && /uptime-sla: conflict \(promise\)/.test(r.stdout) && /brand-new-promise: unknown/.test(r.stdout) && up.promise === uptimeText
      && up.anchors?.keys?.includes("SLA_TARGET_V2") && approvalsAfter === approvalsBefore + 1
      && (await ciClient.listPromises()).items.every((i) => i.id !== "brand-new-promise"), `${r.stdout}\nserver anchors keys=${JSON.stringify(up.anchors?.keys)}`);
  r = await cli(["sync", "status"]);
  console.log(`    (status after the mixed push is shown above; saved base anchors fingerprint now includes the applied anchors: ${!/uptime-sla: anchors-only/.test(r.stdout)})`);
  await cli(["sync", "pull", "--force"]);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "after mixed", "--allow-empty");

  // a push with no saved base (file never pulled) is accepted and compared field by field
  rmSync(join(repo, ".divina"), { recursive: true, force: true });
  writePromises(readPromises().replace("keys: SLA_UPTIME_TARGET, SLA_TARGET_V2", "keys: SLA_UPTIME_TARGET, SLA_TARGET_V3"));
  r = await cli(["sync", "push"]);
  check("S1", "push with no saved base (.divina/sync.json absent): exit 0 and anchors applied", r.status === 0 && /uptime-sla: updated/.test(r.stdout), r.stdout + r.stderr);
  await cli(["sync", "pull", "--force"]);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "after nobase", "--allow-empty");

  // missing sync:write is a clean failure, not a crash
  writePromises(readPromises() + "\n");
  r = await cli(["sync", "push"], { ...cliEnv, DIVINA_TOKEN: readOnly });
  check("S1", "push with a read-only token fails with exit 2 (403), no crash", r.status === 2 && /403|insufficient|scope/i.test(r.stderr), r.stdout + r.stderr);
  git(repo, "checkout", "--", "PROMISES.md");
}

// ---------------------------------------------------------------- scenario 2
section("Scenario 2: divina check --report stores no diff");
let diffText;
{
  const file = join(repo, "src/billing/refunds/index.ts");
  writeFileSync(file, readFileSync(file, "utf8").replace("refundWindowDays = 30", "refundWindowDays = 14"));
  diffText = git(repo, "diff", "HEAD");
  const r = await cli(["check", "--report"]);
  check("S2", "check --report exits 0 and prints 'reported finding <uuid>'", r.status === 0 && /reported finding [0-9a-f-]{36}/.test(r.stderr), r.stdout + r.stderr);
  const rows = await owner.query("select to_jsonb(f) as f from findings f");
  const matches = await owner.query("select to_jsonb(m) || jsonb_build_object('promise_slug', p.slug) as m from finding_matches m join promises p on p.id = m.promise_id");
  const dump = JSON.stringify([rows.rows, matches.rows]);
  show("select to_jsonb(f) from findings", JSON.stringify(rows.rows, null, 1));
  show("select to_jsonb(m) from finding_matches", JSON.stringify(matches.rows, null, 1));
  const changedLines = diffText.split("\n").filter((l) => /^[+-][^+-]/.test(l)).map((l) => l.slice(1).trim());
  const leaked = [...changedLines, "diff --git", "@@ ", "refundWindowDays = 14", "refundWindowDays = 30"].filter((needle) => needle && dump.includes(needle));
  check("S2", "finding row(s) exist with a match for refund-window-annual", rows.rowCount >= 1 && dump.includes("refund-window-annual"), dump.slice(0, 400));
  check("S2", "stored finding + match rows contain NO diff text / changed lines", leaked.length === 0, `leaked: ${JSON.stringify(leaked)}`);
  const cols = await owner.query("select table_name, column_name from information_schema.columns where table_schema='public' and table_name in ('findings','finding_matches')");
  show("columns", cols.rows.map((c) => `${c.table_name}.${c.column_name}`).join(", "));
  const notRequired = await cli(["check", "--report"], { ...cliEnv, DIVINA_TOKEN: readOnly });
  const required = await cli(["check", "--report-required"], { ...cliEnv, DIVINA_TOKEN: readOnly });
  check("S2", "--report with a token lacking findings:write only warns (exit 0); --report-required exits 2",
    notRequired.status === 0 && /could not report finding/.test(notRequired.stderr) && required.status === 2, `${notRequired.status}/${required.status}`);
  git(repo, "checkout", "--", "src");
}

// ---------------------------------------------------------------- scenario 3 (suppressed phase)
section("Scenario 3: accounts + impact");
const names = ["Globex Corporation", "Initech Holdings", "Umbrella Trading Co"];
const refs = ["ext-globex-7731", "ext-initech-2208", "ext-umbrella-9054"];
const extraNames = ["Hooli Systems", "Stark Industrial", "Wayne Logistics", "Wonka Confectionery", "Cyberdyne Labs", "Tyrell Biotech"];
const extraRefs = extraNames.map((_n, i) => `ext-extra-${4100 + i}`);
const csv = (ns, rs, terms) => ["id,display_name,plan,region,term.refund_window_days", ...ns.map((n, i) => `${rs[i]},${n},annual,au,${terms[i]}`)].join("\n") + "\n";
const forbidden = [...names, ...refs, ...extraNames, ...extraRefs];
{
  const linkOnly = await ciClient.getImpact(["refund-window-annual"]);
  check("S3", "default project exposure is link-only (no counts at all)", linkOnly.mode === "link-only" && /^\/v1\/orgs\/acme\/impact\?promises=/.test(linkOnly.url), JSON.stringify(linkOnly));
  await owner.query("update projects set impact_exposure = 'counts' where id = $1", [admin.projectId]);
  const imported = await hc(human).importAccounts(csv(names, refs, [30, 30, 14]));
  check("S3", "HostedClient.importAccounts against the real endpoint returns {imported:3}", imported.imported === 3, JSON.stringify(imported));
  const impact = await ciClient.getImpact(["refund-window-annual", "uptime-sla"]);
  show("HostedClient.getImpact(refund-window-annual, uptime-sla)", JSON.stringify(impact, null, 1));
  const entry = impact.mode === "counts" ? impact.promises[0] : undefined;
  check("S3", "fewer than the floor (3 < 5): HostedClient returns the suppressed form \"<5\" for both counts",
    entry?.accounts.inScope === "<5" && entry?.conflicting.count === "<5", JSON.stringify(entry));
  const ex = proxy.exchanges.filter((e) => e.url.includes("/impact?") && e.bearer === ci).at(-1);
  check("S3", "raw HTTP response carries the literal string \"<5\" (not 3/1)", ex?.respBody.includes('"<5"') && !/"inScope":3/.test(ex.respBody), ex?.respBody);
}

// ---------------------------------------------------------------- scenario 4
section("Scenario 4: MCP over stdio with the SDK client");
let approvalId;
{
  const env = (extra) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DIVINA_"))), ...extra });
  const bin = join(ROOT, "packages/mcp/dist/bin.js");
  // local mode needs a local PROMISES.md and no hosted env
  const localDir = join(work, "local-repo");
  mkdirSync(localDir, { recursive: true });
  cpSync(join(ROOT, "examples/PROMISES.md"), join(localDir, "PROMISES.md"));
  const local = new Client({ name: "e2e", version: "1" });
  await local.connect(new StdioClientTransport({ command: process.execPath, args: [bin], cwd: localDir, env: env({}) }));
  const localTools = (await local.listTools()).tools.map((t) => t.name).sort();
  await local.close();
  check("S4", "local mode: exactly five tools", localTools.length === 5, localTools.join(", "));

  const remoteEnv = env({ DIVINA_STORE: "remote", DIVINA_URL: proxy.url, DIVINA_ORG: "acme", DIVINA_PROJECT: "web", DIVINA_TOKEN: ci });
  const remote = new Client({ name: "e2e", version: "1" });
  await remote.connect(new StdioClientTransport({ command: process.execPath, args: [bin], cwd: repo, env: { ...remoteEnv, DIVINA_CACHE_DIR: cacheDir }, stderr: "pipe" }));
  const remoteTools = (await remote.listTools()).tools.map((t) => t.name).sort();
  check("S4", "remote mode: hosted tools appear (get_impact, request_decision, decision_status, report_finding)",
    ["get_impact", "request_decision", "decision_status", "report_finding"].every((n) => remoteTools.includes(n)) && remoteTools.length === localTools.length + 4, remoteTools.join(", "));
  const call = async (name, args) => {
    const res = await remote.callTool({ name, arguments: args });
    const text = res.content.map((c) => c.text).join("");
    show(`MCP ${name}(${JSON.stringify(args).slice(0, 100)}) isError=${Boolean(res.isError)}`, text.slice(0, 700));
    return { res, text, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() };
  };

  const listed = await call("list_promises", {});
  check("S4", "remote list_promises serves the server's promises", listed.json?.promises?.length === examples.length || listed.text.includes("refund-window-annual"), listed.text.slice(0, 200));

  const imp = await call("get_impact", { promiseIds: ["refund-window-annual"] });
  check("S4", "MCP get_impact renders the suppressed \"<5\" verbatim", !imp.res.isError && imp.text.includes('"<5"') && imp.json?.promises?.[0]?.accountsInScope === "<5", imp.text);

  const req = await call("request_decision", {
    promiseId: "refund-window-annual", summary: "Sales wants to shorten the annual refund window from 30 to 14 days for new customers.",
    requestedOutcome: "approve changing the annual refund window from 30 to 14 days", prUrl: "https://github.com/acme/web/pull/12",
  });
  approvalId = req.json?.approvalId;
  const row = approvalId ? (await owner.query("select id, status, kind, promise_id, requested_by from approvals where id = $1", [approvalId])).rows[0] : undefined;
  check("S4", "request_decision creates a real approval row (pending) in Postgres", Boolean(row) && row.status === "pending" && req.json?.state === "pending", JSON.stringify(row ?? req.text));
  const again = await call("request_decision", {
    promiseId: "refund-window-annual", summary: "Sales wants to shorten the annual refund window from 30 to 14 days for new customers.",
    requestedOutcome: "approve changing the annual refund window from 30 to 14 days", prUrl: "https://github.com/acme/web/pull/12",
  });
  const count = (await owner.query("select count(*)::int as n from approvals where pr_url = 'https://github.com/acme/web/pull/12'")).rows[0].n;
  check("S4", "retrying request_decision with identical arguments returns the same approval (idempotent, one row)", again.json?.approvalId === approvalId && count === 1, `${again.json?.approvalId} vs ${approvalId}, rows=${count}`);
  const st = await call("decision_status", { approvalId });
  check("S4", "decision_status shows pending", st.json?.state === "pending", st.text);

  // agent token cannot decide its own request
  let denied;
  try { await ciClient.decide(approvalId, { decision: "approve", note: "self-approve", source: "n/a" }); } catch (e) { denied = e; }
  check("S4", "agent (machine) token deciding its own request is refused with 403", denied instanceof HostedError && denied.status === 403, denied ? `${denied.status} ${denied.code}` : "no error");
  let deniedOrg;
  try { await orgClient.decide(approvalId, { decision: "approve", note: "admin machine", source: "n/a" }); } catch (e) { deniedOrg = e; }
  check("S4", "an admin machine token cannot decide either (403)", deniedOrg instanceof HostedError && deniedOrg.status === 403, deniedOrg ? `${deniedOrg.status} ${deniedOrg.code}` : "no error");

  const decided = await hc(human).decide(approvalId, { decision: "approve", note: "Agreed for new customers only.", source: "Terms of Service §4.2 (rev. 2026-12)" });
  check("S4", "human session decides via the real human route", decided.state === "approved" && decided.decision === "approve", JSON.stringify(decided));
  const st2 = await call("decision_status", { approvalId });
  check("S4", "decision_status now shows approved and omits the human's note", st2.json?.state === "approved" && st2.json?.decision === "approve" && !st2.text.includes("Agreed for new customers"), st2.text);

  const rep = await call("report_finding", { repo: "acme/web", prRef: "acme/web#12", severity: "review", verdict: "Refund window change touches an annual-plan promise.", matches: [{ promiseId: "refund-window-annual", reasons: [{ kind: "file", path: "src/billing/refunds/index.ts", anchor: "src/billing/refunds/**" }] }] });
  check("S4", "report_finding stores a finding", !rep.res.isError && Boolean(rep.json?.findingId), rep.text);
  await remote.close();
  const weak = new Client({ name: "e2e", version: "1" });
  await weak.connect(new StdioClientTransport({ command: process.execPath, args: [bin], cwd: repo, env: { ...remoteEnv, DIVINA_TOKEN: readOnly, DIVINA_CACHE_DIR: cacheDir }, stderr: "pipe" }));
  const w = await weak.callTool({ name: "get_impact", arguments: { promiseIds: ["refund-window-annual"] } });
  const wtext = w.content.map((c) => c.text).join("");
  show("MCP get_impact with a promises:read-only token", wtext);
  check("S4", "a token without impact:read gets a short fixed 403 message naming the scope (no token/URL in it)", w.isError && /403/.test(wtext) && /impact:read/.test(wtext) && !wtext.includes(readOnly) && !wtext.includes(proxy.url), wtext);
  await weak.close();
}

// ---------------------------------------------------------------- scenario 5
section("Scenario 5: GitHub Action bundle against the real server");
const prDiff = (() => {
  const file = join(repo, "src/billing/refunds/index.ts");
  writeFileSync(file, readFileSync(file, "utf8").replace("refundWindowDays = 30", "refundWindowDays = 14"));
  const d = git(repo, "diff", "HEAD");
  git(repo, "checkout", "--", "src");
  return d;
})();
const bundle = join(ROOT, "action/dist/index.cjs");
async function runAction({ isPrivate, mode = "review", promisesFile, token = ci, extra = {}, diff = prDiff, number = 12 }) {
  const stub = await startGitHubStub({ diff, promisesFile: promisesFile ?? readPromises() });
  const eventPath = join(work, `event-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(eventPath, JSON.stringify({
    number, repository: { private: isPrivate, full_name: "acme/web" },
    pull_request: { head: { sha: "b".repeat(40), repo: { full_name: "acme/web" } }, user: { login: "dev" } }, sender: { login: "dev" },
  }));
  const inputs = {
    "github-token": "ghs_stubtoken", store: "remote", "server-url": proxy.url, org: "acme", project: "web", token, mode,
    "report-findings": "true", "report-required": "true", impact: "true", "public-impact-counts": "false", "fail-on-enforced": "true", "comment-when-clean": "false", ...extra,
  };
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DIVINA_")));
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase()}`] = v;
  Object.assign(env, {
    GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: mode === "export-pr" ? "workflow_dispatch" : "pull_request", GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: "acme/web", GITHUB_API_URL: stub.url, GITHUB_WORKSPACE: repo,
  });
  const r = await run(process.execPath, [bundle], { cwd: repo, env });
  const out = r.stdout + r.stderr;
  show(`node action/dist/index.cjs (${mode}, ${isPrivate ? "private" : "public"} repo)   (exit ${r.status})`, out.slice(0, 1500));
  await stub.stop();
  return { r, out, stub, comment: stub.state.comments.at(-1)?.body ?? "" };
}
{
  const fresh = join(work, "fresh-bundle.cjs");
  const build = await run(join(ROOT, "action/node_modules/.bin/esbuild"), ["src/index.ts", "--bundle", "--platform=node", "--target=node20", "--format=cjs", `--outfile=${fresh}`], { cwd: join(ROOT, "action") });
  check("S5", "committed action/dist/index.cjs is byte-identical to a fresh esbuild of action/src", build.status === 0 && readFileSync(fresh, "utf8") === readFileSync(bundle, "utf8"), build.stderr);
}
let action1;
{
  // suppressed counts, private repo
  action1 = await runAction({ isPrivate: true });
  show("PR comment body recorded by the stub", action1.comment);
  check("S5", "Action posts one comment containing the suppressed count verbatim (rendered \"<5\")",
    /Affects (&lt;|<)5 accounts; (&lt;|<)5 with a conflicting contract term/.test(action1.comment), action1.comment);
  const findings = await owner.query("select via, pr_ref, head_sha, severity, to_jsonb(f) as j from findings f where via = 'action'");
  check("S5", "Action reported a finding (via=action, acme/web#12, head sha) to the real server", findings.rowCount >= 1 && findings.rows[0].pr_ref === "acme/web#12", JSON.stringify(findings.rows.map((x) => [x.via, x.pr_ref, x.head_sha, x.severity])));
  check("S5", "enforced block promise => Action fails the check (exit 1)", action1.r.status === 1, `exit ${action1.r.status}`);
  check("S5", "Action sent no diff text to the Divina server", !proxy.exchanges.some((e) => e.method !== "GET" && /refundWindowDays = \d|diff --git|@@ -\d|^\+export const/m.test(e.reqBody)), "request bodies scanned: " + proxy.exchanges.filter((e) => e.method !== "GET").length);
  const mentionsApprovalScope = /findings:read/.test(action1.out);
  console.log(`    note: approvals lookup warning present with the 5-scope CI token: ${mentionsApprovalScope}`);
}

{
  const snaps = await owner.query("select via, impact from findings order by created_at");
  show("stored finding impact snapshots (taken while only 3 accounts existed)", JSON.stringify(snaps.rows));
  const raw = snaps.rows.filter((x) => x.impact && /"(inScope|count)":\s*[0-4]\b/.test(JSON.stringify(x.impact)));
  check("S3", "finding impact snapshots never store a raw count below the floor", raw.length === 0, JSON.stringify(raw));
}

// ---------------------------------------------------------------- scenario 3b + 5b: exact counts
{
  await hc(human).importAccounts(csv(extraNames, extraRefs, [30, 30, 14, 14, 14, 14]));
  const impact = await ciClient.getImpact(["refund-window-annual"]);
  const e = impact.mode === "counts" ? impact.promises[0] : undefined;
  show("getImpact after 9 accounts (4 conflicting accounts were added to the 1 existing)", JSON.stringify(impact));
  check("S3", "at/above the floor HostedClient returns exact numbers (9 in scope, 5 conflicting)", e?.accounts.inScope === 9 && e?.conflicting.count === 5, JSON.stringify(e));
  const priv = await runAction({ isPrivate: true });
  check("S5", "private repo: comment prints exact counts", /Affects 9 accounts; 5 with a conflicting contract term/.test(priv.comment), priv.comment);
  const pub = await runAction({ isPrivate: false });
  check("S5", "public repo: counts hidden (no numbers, no account line)", !/Affects \d+ account/.test(pub.comment) && !/Affects (&lt;|<)5/.test(pub.comment), pub.comment);
  await owner.query("update projects set impact_exposure = 'link-only' where id = $1", [admin.projectId]);
  const link = await runAction({ isPrivate: true });
  check("S5", "link-only project: comment shows a server link, no counts", /\/v1\/orgs\/acme\/impact\?promises=/.test(link.comment) && !/Affects \d+ account/.test(link.comment), link.comment);
  await owner.query("update projects set impact_exposure = 'counts' where id = $1", [admin.projectId]);
}

// ---------------------------------------------------------------- scenario 5c export-pr
{
  const serverMd = (await ciClient.exportPromises()).markdown;
  const stale = readPromises().replace("severity: review\n- owner: platform", "severity: block\n- owner: platform");
  const mainFile = stale === readPromises() ? readPromises().replace(/(## uptime-sla[\s\S]*?- severity: )\w+/, "$1info") : stale;
  const first = await runAction({ isPrivate: true, mode: "export-pr", promisesFile: mainFile });
  const calls = first.stub.calls.map((c) => `${c.method} ${c.path.split("?")[0].replace("/repos/acme/web", "")}`);
  show("GitHub stub calls (export-pr)", calls.join("\n"));
  const putMain = first.stub.calls.some((c) => c.method === "PUT" && c.body?.branch === "main");
  const refCreate = first.stub.calls.find((c) => c.method === "POST" && c.path.endsWith("/git/refs"));
  const pull = first.stub.calls.find((c) => c.method === "POST" && c.path.endsWith("/pulls"));
  const committed = first.stub.state.files["divina/promises-sync"];
  check("S5", "export-pr: creates branch divina/promises-sync, commits PROMISES.md there, opens one PR into main, never writes main",
    first.r.status === 0 && refCreate?.body?.ref === "refs/heads/divina/promises-sync" && pull?.body?.head === "divina/promises-sync" && pull?.body?.base === "main" && !putMain && committed !== undefined,
    `${first.out}\n${calls.join("\n")}`);
  check("S5", "export-pr: committed file takes server business fields and keeps repo anchors",
    committed?.includes("severity: review") && committed?.includes("src/billing/invoices/**"), committed?.slice(0, 300));
  const same = await runAction({ isPrivate: true, mode: "export-pr", promisesFile: committed ?? mainFile });
  check("S5", "export-pr: when main already matches the server it opens nothing", !same.stub.calls.some((c) => c.method === "POST" && c.path.endsWith("/pulls")) && same.r.status === 0, same.out);
  void serverMd;
}

// ---------------------------------------------------------------- scenario 6
const accountListing = await fetch(`${server.url}/v1/orgs/acme/accounts`, { headers: { authorization: `Bearer ${orgAdmin}` } });
check("S3", "there is no account-listing route for an admin machine token (404/405)", [404, 405].includes(accountListing.status), `status ${accountListing.status}`);

// ---------------------------------------------------------------- scenario 1b: is a sync conflict actionable?
section("Scenario 1b: the approvalId printed by a sync conflict is a real repo-edit approval");
{
  const humanClient = hc(human);
  const detail = await humanClient.getDecisionDetail(repoEditApprovalId).catch((e) => e);
  check("S1b", "a human opens the approval id printed by `sync push`: kind repo_edit, prUrl null, pending", detail?.kind === "repo_edit" && detail.prUrl === null && detail.state === "pending", JSON.stringify(detail, null, 0)?.slice(0, 300));
  const machine = await ciClient.getDecisionStatus(repoEditApprovalId).catch((e) => e);
  check("S1b", "the CI token's getDecisionStatus (what the MCP decision_status tool calls) decodes it: pending, no decision", machine?.state === "pending" && machine.decision === null && machine.id === repoEditApprovalId, JSON.stringify(machine));
  const listed = await humanClient.listDecisions({ kind: "repo_edit" }).catch((e) => e);
  check("S1b", "listDecisions({kind:'repo_edit'}) decodes and contains it; the default list omits repo_edit",
    listed?.items?.some((i) => i.id === repoEditApprovalId && i.kind === "repo_edit") && !(await humanClient.listDecisions()).items.some((i) => i.id === repoEditApprovalId),
    JSON.stringify(listed?.items?.map((i) => i.kind)));
  let stale; try { await humanClient.decide(repoEditApprovalId, { decision: "approve", note: "Accept", source: "Terms of Service §4.2" }); } catch (e) { stale = e; }
  check("S1b", "approving it after the promise was revised since is refused: 409 approval_stale (server value kept)", stale?.status === 409 && stale.code === "approval_stale", stale ? `${stale.status} ${stale.code}` : "no error");

  // A fresh conflict on a current base can be approved, and approval applies the repo wording.
  const current = (await ciClient.getPromise("log-retention")).promise;
  await cli(["sync", "pull", "--force"]);
  writePromises(readPromises().replace(current, current + " (wording from the repo)"));
  const r = await cli(["sync", "push"]);
  const freshId = /repo-edit approval ([0-9a-f-]{36})/.exec(r.stdout)?.[1];
  const decided = freshId ? await humanClient.decide(freshId, { decision: "approve", note: "Accept the repo wording", source: "Data Processing Addendum §3.4" }).catch((e) => e) : undefined;
  const after = (await ciClient.getPromise("log-retention")).promise;
  const status = freshId ? await ciClient.getDecisionStatus(freshId).catch((e) => e) : undefined;
  check("S1b", "a current repo-edit approved by a human applies the proposed wording; decision_status then says approved",
    r.status === 1 && decided?.state === "approved" && status?.state === "approved" && after === current + " (wording from the repo)",
    `${r.stdout}\ndecide=${JSON.stringify(decided)}\nserver text=${after}`);
  await cli(["sync", "pull", "--force"]);
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "after repo-edit approval", "--allow-empty");
}

// ---------------------------------------------------------------- scenario 5d + 8
section("Scenario 5d: Action approval lookup with findings:read, and Scenario 8: HostedClient contract sweep");
const reader = await issueToken(owner, admin.orgId, admin.projectId, ["promises:read", "findings:write", "findings:read", "impact:read", "approvals:request", "sync:write"]);
const orgImpactToken = await issueToken(owner, admin.orgId, null, ["impact:read"]);
secretsSeen.add(reader); secretsSeen.add(orgImpactToken);
const readerClient = hc(reader);
{
  const actionFindings = (await owner.query("select count(*)::int as n from findings where via = 'action' and pr_ref = 'acme/web#12'")).rows[0].n;
  check("S5", "the Action's finding is idempotent: one stored finding for the same PR head across four re-runs", actionFindings === 1, `rows=${actionFindings}`);
}
const humanClient0 = hc(human);
let exceptionApprovalA;
{
  const mine = await readerClient.listFindings({ prRef: "acme/web#12" });
  const finding = mine.items.find((f) => f.via === "action" && f.matches.some((m) => m.promiseId === "refund-window-annual"));
  check("S8", "listFindings({prRef}) decodes the Action's finding", Boolean(finding), JSON.stringify(mine.items.map((f) => [f.id, f.via])));
  const pending = await readerClient.requestDecision({ promiseId: "refund-window-annual", findingId: finding?.id, summary: "Linked to the PR finding", prUrl: "https://github.com/acme/web/pull/12" });
  const withApproval = await runAction({ isPrivate: true, token: reader });
  check("S5", "with findings:read the Action looks up the linked approval and prints its state (pending)", !/could not look up approvals/.test(withApproval.out) && /pending/i.test(withApproval.comment), withApproval.out + "\n" + withApproval.comment);
  await hc(human).decide(pending.id, { decision: "exception", note: "One-off for this PR", expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString() });
  const afterException = await runAction({ isPrivate: true, token: reader });
  check("S5", "after a human grants an exception the Action shows it (exception active)", /exception/i.test(afterException.comment) && /approved|exception/i.test(afterException.comment), afterException.comment);
  check("S5", "design 5: after a human grants an exception for THIS PR, the Action exits 0 for that promise and says who/until when/which approval",
    afterException.r.status === 0 && new RegExp(`Exception approved by admin, expires \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC, approval ${pending.id}`).test(afterException.comment), `exit ${afterException.r.status}\n${afterException.comment}`);
  const readOnlyRun = await runAction({ isPrivate: true, token: readOnly, extra: { "report-findings": "false", "report-required": "false", impact: "false" } });
  check("S5", "the exception lookup needs only promises:read (a promises:read-only token turns the check green)", readOnlyRun.r.status === 0 && /Exception approved by admin/.test(readOnlyRun.comment), `exit ${readOnlyRun.r.status}\n${readOnlyRun.out}`);
  exceptionApprovalA = pending.id;
}
{
  const t = async (name, fn) => {
    try {
      const value = await fn();
      check("S8", name, true, JSON.stringify(value)?.slice(0, 200));
      return value;
    } catch (error) {
      check("S8", name, false, error instanceof HostedError ? `HostedError ${error.status} ${error.code}: ${error.message}` : String(error?.stack ?? error));
    }
  };
  const p1 = await t("listPromises({limit:2}) paginates with nextCursor", async () => {
    const first = await readerClient.listPromises({ limit: 2 });
    const second = await readerClient.listPromises({ limit: 2, cursor: first.nextCursor });
    if (first.items.length !== 2 || !first.nextCursor || second.items.length < 1) throw new Error(JSON.stringify([first, second]));
    return [first.items.map((i) => i.id), second.items.map((i) => i.id)];
  });
  void p1;
  await t("listPromises filters owner/severity/updatedSince", async () => {
    const a = await readerClient.listPromises({ owner: "legal", severity: "block", updatedSince: "2020-01-01T00:00:00Z" });
    if (!a.items.length || a.items.some((i) => i.owner !== "legal" || i.severity !== "block")) throw new Error(JSON.stringify(a));
    return a.items.map((i) => i.id);
  });
  await t("listFindings filters (repo, severity, promise) and getFinding(id)", async () => {
    const list = await readerClient.listFindings({ repo: "acme/web", severity: "block", promise: "refund-window-annual", limit: 1 });
    const one = await readerClient.getFinding(list.items[0].id);
    return { n: list.items.length, id: one.id, impact: one.impact };
  });
  await t("getOrgImpact (org-wide impact:read)", async () => hc(orgImpactToken).getOrgImpact(["refund-window-annual", "uptime-sla"]));
  await t("previewOrgImpact with a proposed value", async () => hc(orgImpactToken).previewOrgImpact({ promiseIds: ["refund-window-annual"], proposed: { "refund-window-annual": { refund_window_days: 14 } } }));
  await t("putAnchors replaces then restores anchors with If-Match", async () => {
    const detail = await readerClient.getPromise("export-no-ads");
    const put = await readerClient.putAnchors("export-no-ads", { ...detail.anchors, symbols: [...(detail.anchors?.symbols ?? []), "e2eTemp"] }, detail.anchorRevision, { repoSha: "c".repeat(40), confirmedBy: "dev@example.test" });
    const restored = await readerClient.putAnchors("export-no-ads", detail.anchors ?? null, put.revision);
    return [detail.anchorRevision, put.revision, restored.revision];
  });
  await t("putAnchors with a stale revision fails with a typed 412", async () => {
    try { await readerClient.putAnchors("export-no-ads", null, 1); } catch (e) { if (e instanceof HostedError && e.status === 412) return e.code; throw e; }
    throw new Error("no error");
  });
  const second = await t("requestDecision (kind exception, proposedChange) + withdrawDecision", async () => {
    const a = await readerClient.requestDecision({ promiseId: "uptime-sla", kind: "promise_change", summary: "Lower the uptime target for a pilot", prUrl: "https://github.com/acme/web/pull/21", proposedChange: { value: { uptime_percent: 99.5 } } });
    const w = await readerClient.withdrawDecision(a.id);
    return [a.state, w.state];
  });
  void second;
  await t("getDecisionDetail + listDecisions (human admin session)", async () => {
    const detail = await humanClient0.getDecisionDetail(approvalId);
    const list = await humanClient0.listDecisions({ status: "approved" });
    return { detailKeys: Object.keys(detail), n: list.items.length };
  });
  await t("reject path: request then human reject", async () => {
    const a = await readerClient.requestDecision({ promiseId: "log-retention", summary: "Shorten retention", prUrl: "https://github.com/acme/web/pull/22" });
    return hc(human).decide(a.id, { decision: "reject", note: "No." });
  });
  await t("approval routing: put, list, delete (human admin session)", async () => {
    const groupId = randomUUID();
    await owner.query("insert into groups (org_id, id, name) values ($1, $2, 'Legal')", [admin.orgId, groupId]);
    await humanClient0.putApprovalRouting({ owner: "legal", groupId, requiredDecisions: 1 });
    const listed = await humanClient0.listApprovalRouting();
    const removed = await humanClient0.deleteApprovalRouting("legal");
    return [listed.items.length, removed];
  });
  await t("exportAudit (ndjson), exportAuditCsv and verifyAudit", async () => {
    const events = await humanClient0.exportAudit();
    const csvText = await humanClient0.exportAuditCsv();
    const verified = await humanClient0.verifyAudit();
    if (!verified.valid) throw new Error("audit chain invalid");
    return { events: events.length, csvBytes: csvText.length, verified };
  });
  const machineApprovals = proxy.exchanges.filter((e) => e.bearer.startsWith("dvn_") && e.url.includes("/approvals"));
  check("S3", `machine-token approval responses carry no impact counts or notes (${machineApprovals.length} responses)`, machineApprovals.length > 3 && machineApprovals.every((e) => !/impactCounts|inScope|"note"|sourceCitation/.test(e.respBody)), machineApprovals.find((e) => /impactCounts|inScope|"note"/.test(e.respBody))?.respBody);
  const stored = await owner.query("select impact_counts from approvals where impact_counts is not null limit 1");
  console.log(`    observation: approvals.impact_counts stored for the human/webhook view = ${JSON.stringify(stored.rows[0]?.impact_counts)} (unsuppressed; not exposed to machine tokens)`);
}

// ---------------------------------------------------------------- scenario 9: approved exceptions in the Action
section("Scenario 9: an approved exception greens the Action for that promise, that PR and that revision only");
{
  const A = "refund-window-annual";
  const B = "sso-enforcement";
  await adminClient.publishPromise({ id: B, promise: "Single sign-on stays available to enterprise accounts", source: "Enterprise MSA §4", severity: "block", enforce: true, owner: "platform", anchors: { files: ["src/auth/sso/**"], confirmed: true } });
  const bothDiff = (() => {
    const refunds = join(repo, "src/billing/refunds/index.ts");
    const sso = join(repo, "src/auth/sso/index.ts");
    writeFileSync(refunds, readFileSync(refunds, "utf8").replace("refundWindowDays = 30", "refundWindowDays = 14"));
    writeFileSync(sso, readFileSync(sso, "utf8").replace("ssoEnabled = true", "ssoEnabled = false"));
    const d = git(repo, "diff", "HEAD", "--", "src");
    git(repo, "checkout", "--", "src");
    return d;
  })();
  const quiet = { "report-findings": "false", "report-required": "false", impact: "false" };
  const act = (over = {}) => runAction({ isPrivate: true, diff: bothDiff, extra: quiet, ...over });
  const section_ = (comment, id) => comment.split(/\n(?=### )/).find((part) => part.startsWith(`### ${id}`)) ?? "";
  const exception = async (promiseId, pr, expiresAt = new Date(Date.now() + 7 * 86400_000).toISOString()) => {
    const request = await ciClient.requestDecision({ kind: "exception", promiseId, summary: `Temporary waiver for ${promiseId}`, prUrl: `https://github.com/acme/web/pull/${pr}` });
    await hc(human).decide(request.id, { decision: "exception", note: "Approved for this PR only", expiresAt });
    return request.id;
  };
  const ask = (pr, ids) => ciClient.getExceptions({ prRef: `acme/web#${pr}`, promiseIds: ids });

  // (a) A has an exception for PR 12 from scenario 5d; B has none.
  const onlyA = await ask(12, [A, B]);
  check("S9a", "getExceptions against the real server: A active for PR 12 (approval id, role, expiry), B inactive",
    onlyA.items[0]?.active === true && onlyA.items[0].approvalId === exceptionApprovalA && onlyA.items[0].deciderRole === "admin" && onlyA.items[1]?.active === false, JSON.stringify(onlyA));
  let run9 = await act();
  check("S9a", "A excepted, B enforced without one: the check still FAILS (exit 1) and only A's comment entry carries the exception",
    run9.r.status === 1 && /Exception approved by admin/.test(section_(run9.comment, A)) && !/Exception approved by/.test(section_(run9.comment, B)) && run9.comment.match(/Exception approved by/g)?.length === 1,
    `exit ${run9.r.status}\n${run9.comment}`);
  await exception(B, 12);
  run9 = await act();
  check("S9a", "once B also has an approved exception for this PR, the check is green (exit 0) and both entries say so",
    run9.r.status === 0 && /Exception approved by admin/.test(section_(run9.comment, A)) && /Exception approved by admin/.test(section_(run9.comment, B)), `exit ${run9.r.status}\n${run9.out}`);

  // (b) a revised promise invalidates its exception
  const current = await ciClient.getPromise(B);
  await adminClient.replacePromise({ ...current, promise: "Single sign-on stays available to enterprise accounts, revised" });
  const afterRevision = await ask(12, [A, B]);
  run9 = await act();
  check("S9b", "revising B invalidates B's exception (server answers inactive for B, still active for A); the Action fails again for B only",
    afterRevision.items[0].active === true && afterRevision.items[1].active === false && run9.r.status === 1
      && /Exception approved by/.test(section_(run9.comment, A)) && !/Exception approved by/.test(section_(run9.comment, B)), `exit ${run9.r.status}\n${JSON.stringify(afterRevision)}\n${run9.comment}`);

  // (c) another PR does not match
  const otherPr = await ask(13, [A, B]);
  run9 = await act({ number: 13 });
  check("S9c", "the same promises on PR 13 have no exception (server inactive for both) and the Action fails with no exception lines",
    otherPr.items.every((item) => item.active === false) && run9.r.status === 1 && !/Exception approved by/.test(run9.comment), `exit ${run9.r.status}\n${run9.comment}`);
  const lookup = proxy.exchanges.filter((e) => /\/exceptions\?/.test(e.url)).at(-1);
  check("S9c", "the Action asked for exactly its own PR: prRef=acme/web#13 and only enforced promise ids", /prRef=acme%2Fweb%2313/.test(lookup?.url ?? "") && /promises=[a-z,-]+/.test(lookup?.url ?? ""), lookup?.url);

  // (e) an exception that has expired is not active
  const expiring = await exception(B, 14);
  check("S9e", "control: the PR 14 exception is active before it is expired", (await ask(14, [B])).items[0]?.active === true, "");
  await owner.query("update approvals set exception_expires_at = now() - interval '1 minute' where id = $1", [expiring]).catch((e) => console.log("    (could not expire in SQL: " + e.message + ")"));
  const expired = await ask(14, [B]);
  check("S9e", "an expired exception is not active", expired.items[0]?.active === false, JSON.stringify(expired));

  // (d) lookup failure fails closed
  const onlyAAction = () => runAction({ isPrivate: true, extra: quiet });
  let baseline = await onlyAAction();
  check("S9d", "control: with A excepted and the lookup healthy, the A-only PR is green", baseline.r.status === 0, `exit ${baseline.r.status}\n${baseline.out}`);
  for (const status of [403, 500]) {
    proxy.failures.push({ pattern: /\/exceptions\?/, status });
    const failed_ = await onlyAAction();
    proxy.failures.length = 0;
    check("S9d", `lookup answered HTTP ${status}: fail closed (exit 1), the log and comment say why`,
      failed_.r.status === 1 && /could not look up approved exceptions \(the server answered HTTP \d+\)/.test(failed_.out) && /Enforcement stays in effect/.test(failed_.comment) && !/Exception approved by/.test(failed_.comment), `exit ${failed_.r.status}\n${failed_.out}\n${failed_.comment}`);
  }
  baseline = await onlyAAction();
  check("S9d", "after the fault is cleared the same PR is green again", baseline.r.status === 0, `exit ${baseline.r.status}`);
}

section("Scenario 6: security spot checks");
let webhookSecretBytes;
{
  const direct = (path, token, init = {}) => fetch(`${server.url}${path}`, { ...init, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers } });
  const wanted = { "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "x-divina-format": "0" };
  const lacking = [];
  for (const [label, res] of [["healthz", await direct("/healthz")], ["200 promises", await direct("/v1/orgs/acme/projects/web/promises", ci)], ["401", await direct("/v1/orgs/acme/projects/web/promises")], ["404", await direct("/nope", ci)]]) {
    for (const [h, v] of Object.entries(wanted)) if (res.headers.get(h) !== v) lacking.push(`${label}: ${h}=${res.headers.get(h)}`);
  }
  check("S6", "security headers present on 200/401/404/healthz", lacking.length === 0, lacking.join("\n"));
  const hsts = (await direct("/healthz")).headers.get("strict-transport-security");
  console.log(`    note: HSTS over plain http = ${hsts} (only sent when request.protocol is https; not verifiable without TLS)`);

  // webhook: configure route + secret as the human admin, then request an approval
  webhookSecretBytes = randomBytes(32);
  const secretB64 = webhookSecretBytes.toString("base64url");
  secretsSeen.add(secretB64);
  const humanClient = hc(human);
  await humanClient.setApprovalWebhookSecret(secretB64);
  let rejected;
  try { await humanClient.putApprovalRouting({ owner: null, webhookUrl: "https://localhost/hook" }); } catch (e) { rejected = e; }
  check("S6", "SSRF guard: a loopback/localhost webhook URL is refused at configuration (400)", rejected instanceof HostedError && rejected.status === 400, rejected ? `${rejected.status} ${rejected.code}` : "accepted");
  let rejectedHttp;
  try { await humanClient.putApprovalRouting({ owner: null, webhookUrl: "http://hooks.example.test/x" }); } catch (e) { rejectedHttp = e; }
  check("S6", "plain-http webhook URL refused (400)", rejectedHttp instanceof HostedError && rejectedHttp.status === 400, rejectedHttp ? `${rejectedHttp.status} ${rejectedHttp.code}` : "accepted");
  await humanClient.putApprovalRouting({ owner: null, webhookUrl: "https://hooks.example.test/divina" });
  const stored = await owner.query("select secret from approval_webhook_secrets");
  check("S6", "webhook secret is stored encrypted (ciphertext != raw secret bytes)", stored.rowCount === 1 && !stored.rows[0].secret.includes(webhookSecretBytes) && stored.rows[0].secret.length === 61, `len=${stored.rows[0]?.secret.length}`);
  const created = await ciClient.requestDecision({ promiseId: "log-retention", summary: "Retention change for webhook test", prUrl: "https://github.com/acme/web/pull/13" });
  const attempt = await waitFor(async () => (await owner.query("select j.kind, a.attempt, a.result from approval_webhook_attempts a join approval_webhook_jobs j on j.id = a.job_id where j.approval_id = $1", [created.id])).rows[0], "a webhook delivery attempt", 20000).catch(() => undefined);
  console.log(`    server-side delivery attempt to the (unreachable, https-only) receiver: ${JSON.stringify(attempt)}`);
  check("S6", "real server queued and attempted the webhook delivery (attempt row recorded)", Boolean(attempt), JSON.stringify(attempt));

  // Signature: exercise the real WebhookNotifier with an injected resolver/transport (the guard forbids a local receiver).
  let captured;
  const notifier = new WebhookNotifier(async () => ["93.184.216.34"], async (_t, _a, body, headers) => { captured = { body, headers }; return 204; });
  const deliveryId = randomUUID();
  const result = await notifier.send({ id: deliveryId, target: "https://hooks.example.test/divina", secret: webhookSecretBytes, payload: { event: "requested", approvalId: created.id } });
  const header = captured?.headers["x-divina-signature"] ?? "";
  const m = /^t=(\d{10}),v1=([0-9a-f]{64})$/.exec(header);
  const expected = m ? createHmac("sha256", webhookSecretBytes).update(`${m[1]}.${deliveryId}.`).update(captured.body).digest("hex") : "";
  check("S6", "webhook signature header is t=<unix>,v1=<hex> and verifies as HMAC-SHA256(secret, `${t}.${deliveryId}.${body}`) (function-level; guard blocks a local receiver)",
    result.result === "sent" && Boolean(m) && m[2] === expected && captured.headers["x-divina-delivery"] === deliveryId && Math.abs(Date.now() / 1000 - Number(m[1])) < 300, `${header} result=${result.result}`);
  check("S6", "webhookTarget() rejects private/loopback/link-local/IPv6-local targets", ["https://127.0.0.1/x", "https://169.254.169.254/x", "https://10.0.0.5/x", "https://[::1]/x", "https://localhost/x", "https://user:pw@hooks.example.test/x"].every((u) => webhookTarget(u) === undefined), "");

  // token usage tracking
  const used = await owner.query("select count(*) filter (where last_used_at is not null)::int as used from api_tokens where id = $1", [ci.slice(4, 40)]);
  check("S6", "token usage tracking: last_used_at recorded for the CI token", used.rows[0].used === 1, JSON.stringify(used.rows));
}

// Pre-auth rate limit last: it exhausts this address's budget.
{
  const stat = async () => (await owner.query("select xact_commit + xact_rollback as n from pg_stat_database where datname = current_database()")).rows[0].n;
  await new Promise((r) => setTimeout(r, 2500));
  const before = Number(await stat());
  const fakeBearer = () => `dvn_${randomUUID()}.${randomUUID()}.${randomBytes(32).toString("base64url")}`;
  const counts = {};
  let retryAfter;
  const total = 1500;
  let next = 0;
  await Promise.all(Array.from({ length: 40 }, async () => {
    while (next < total) {
      next++;
      const res = await fetch(`${server.url}/v1/orgs/acme/projects/web/promises`, { headers: { authorization: `Bearer ${fakeBearer()}` } });
      counts[res.status] = (counts[res.status] ?? 0) + 1;
      if (res.status === 429) retryAfter ??= res.headers.get("retry-after");
      await res.arrayBuffer();
    }
  }));
  await new Promise((r) => setTimeout(r, 3000));
  const delta = Number(await stat()) - before;
  console.log(`    ${total} bad-token requests: statuses ${JSON.stringify(counts)}, Retry-After=${retryAfter}, DB transactions during burst: ${delta}`);
  check("S6", `1500 bad-token requests: 429s returned (>=500) with Retry-After`, (counts[429] ?? 0) >= 500 && Boolean(retryAfter), JSON.stringify(counts));
  check("S6", "429s are served before DB work: DB transactions during the burst << 1500", delta < total - 300, `delta=${delta}`);
  const probe = await fetch(`${server.url}/healthz`);
  console.log(`    (healthz during exhaustion: ${probe.status}; the limit is per address and also covers /healthz)`);
}

// ---------------------------------------------------------------- scenario 3 scan + 7
section("Scenario 3 (scan) and 7: leaks in responses, logs, client output");
{
  const machine = proxy.exchanges.filter((e) => e.bearer.startsWith("dvn_"));
  const hits = [];
  for (const e of machine) for (const needle of forbidden) if (e.respBody.includes(needle) || JSON.stringify(e.respHeaders).includes(needle)) hits.push(`${e.method} ${e.url} contains ${needle}`);
  check("S3", `no account name or external ref in ANY response a machine token received (${machine.length} raw responses scanned)`, machine.length > 40 && hits.length === 0, hits.slice(0, 5).join("\n"));
  const keyHits = machine.filter((e) => /"external_ref"|"display_name"|"contract_terms"/.test(e.respBody)).map((e) => `${e.method} ${e.url}`);
  check("S3", "no account attribute keys (display_name/external_ref/contract_terms) in machine responses", keyHits.length === 0, keyHits.join("\n"));
}
await server.stop();
{
  const log = readFileSync(logPath, "utf8");
  const leaked = [...secretsSeen].filter((s) => log.includes(s) || log.includes(s.split(".").at(-1)));
  const secretBytesHex = webhookSecretBytes?.toString("hex");
  check("S7", `no token / session / webhook secret appears in the captured server log (${log.split("\n").length} lines, ${secretsSeen.size} secrets checked)`, leaked.length === 0 && !log.includes(secretBytesHex) && !log.includes(webhookKey), `leaked: ${leaked.map((s) => s.slice(0, 12)).join(",")}`);
  check("S7", "server log is non-empty (so the check is meaningful) and contains request lines", log.length > 1000 && log.includes('"msg":"request"'), `${log.length} bytes`);
  const cliLeak = [...secretsSeen].filter((s) => cliOutputs.some((o) => o.includes(s)));
  check("S7", "no token appears in CLI stdout/stderr", cliLeak.length === 0, cliLeak.join(","));
  const wire = proxy.exchanges.filter((e) => [...secretsSeen].some((s) => e.respBody.includes(s)));
  check("S7", "no credential is echoed back in any HTTP response body", wire.length === 0, wire.map((e) => `${e.method} ${e.url}`).join("\n"));
}

// ---------------------------------------------------------------- done
await proxy.stop();
await dbh.drop();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
writeFileSync(join(work, "results.json"), JSON.stringify(results, null, 2));
if (!process.env.E2E_KEEP && !process.env.E2E_WORKDIR) rmSync(work, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
