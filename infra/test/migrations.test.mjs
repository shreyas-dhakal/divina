import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { randomBytes } from "node:crypto";

const server = fileURLToPath(new URL("../../apps/server/", import.meta.url));
const grantsFile = fileURLToPath(new URL("../scripts/runtime-grants.sql", import.meta.url));
const { Pool } = createRequire(join(server, "package.json"))("pg");
const operatorUrl = process.env.DATABASE_URL;

test("the packaged migration CLI works from another directory and reapplies runtime grants", {
  skip: !operatorUrl,
}, async (t) => {
  const suffix = randomBytes(6).toString("hex");
  const db = `divina_infra_${suffix}`;
  const role = db + "_app";
  const control = new Pool({ connectionString: operatorUrl });
  const scratch = mkdtempSync(join(tmpdir(), "divina infra "));
  t.after(async () => {
    try {
      await control.query(`drop database if exists ${db} with (force)`);
      await control.query(`drop role if exists ${role}`);
    } finally {
      await control.end();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  const url = new URL(operatorUrl);
  url.pathname = db;
  await control.query(`create database ${db}`);
  await control.query(`create role ${role}`);
  const owner = new Pool({ connectionString: url.href });
  const runtime = join(scratch, "runtime");
  mkdirSync(runtime);
  for (const asset of ["package.json", "dist"]) cpSync(join(server, asset), join(runtime, asset), { recursive: true });
  symlinkSync(join(server, "node_modules"), join(runtime, "node_modules"), "dir");
  const entry = join(scratch, "migrate.js");
  symlinkSync(join(runtime, "dist/migrate.js"), entry);
  const migrate = (...args) => execFileSync(process.execPath, [entry, ...args], {
    cwd: scratch, env: { ...process.env, DATABASE_ADMIN_URL: url.href }, stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    assert.throws(() => migrate(), (error) => error.status === 1 && /Migration directory/.test(error.stderr));
    cpSync(join(server, "migrations"), join(runtime, "migrations"), { recursive: true });
    // Use a unique role so concurrent test runs share no credentials or ACLs.
    const grants = join(scratch, "runtime-grants.sql");
    writeFileSync(grants, readFileSync(grantsFile, "utf8").replaceAll(/\bdivina_app\b/g, role));

    await owner.query(`alter default privileges in schema public grant select, insert, update, delete on tables to ${role}`);
    await owner.query(`alter default privileges in schema public grant usage, select on sequences to ${role}`);
    migrate("--runtime-grants", grants);
    migrate("--runtime-grants", grants);
    const { rows } = await owner.query("select filename from schema_migrations order by filename");
    const packaged = readdirSync(join(runtime, "migrations")).filter((name) => name.endsWith(".sql")).sort();
    assert.deepEqual(rows.map(({ filename }) => filename), packaged);

    await owner.query("create table unused_future_table (id int)");
    await owner.query("create sequence unused_future_sequence");
    const client = await owner.connect();
    try {
      await client.query(`set role ${role}`);
      assert.equal((await client.query("select has_function_privilege('public.approval_maintenance_orgs()', 'execute') as enabled")).rows[0].enabled, true);
      await client.query("select public.approval_maintenance_orgs()");
      await client.query("select public.prune_server_replay_state()");
      await client.query("select impact_count_floor, promise_limit from projects");
      await client.query("update api_tokens set last_used_at = statement_timestamp() where false");
      await client.query("select org_id, token_id, promise_id, hour, used from impact_preview_budget");
      await client.query("update impact_preview_budget set used = 1 where false");
      await client.query("select id, org_id, token_hash, scopes, project_ids, expires_at, revoked_at, created_by from api_tokens");
      await client.query("select org_id, user_id, secret_hash, revoked_at, expires_at, id, created_at, rotated_at, source, issuer_token_id from approval_sessions");
      // Human sessions: the runtime may rotate a secret and revoke, nothing else.
      await client.query("update approval_sessions set secret_hash = secret_hash, rotated_at = statement_timestamp(), revoked_at = revoked_at where false");
      assert.equal((await client.query("select has_function_privilege('public.issue_token_session(uuid, uuid, bytea, int)', 'execute') as enabled")).rows[0].enabled, true);
      await client.query("select id, connector_type, credentials_sealed from connectors");
      await client.query("update connectors set name = name, credentials_sealed = credentials_sealed where false");
      await client.query("update connector_runs set status = status where false");
      await client.query("select * from public.due_connectors(5)");
      await client.query("select id, subject_masked, body_masked from support_tickets");
      await client.query("update support_tickets set body_masked = body_masked where false");
      await client.query("delete from connectors where false");
      for (const statement of [
        "select * from api_tokens",
        "update api_tokens set token_hash = null",
        "update api_tokens set scopes = array['admin']",
        "insert into api_tokens (created_by) values (null)",
        "delete from api_tokens",
        "update projects set impact_count_floor = 0",
        "update impact_preview_budget set hour = statement_timestamp()",
        "delete from impact_preview_budget",
        "delete from idempotency_keys",
        "delete from sync_baselines",
        "delete from sync_baseline_entries",
        "delete from sync_baseline_members",
        "update sync_baselines set created_at = statement_timestamp()",
        "update sync_baseline_entries set rev = 0",
        "delete from check_idempotency_keys",
        "delete from approval_idempotency_keys",
        "update connectors set connector_type = 'x'",
        "update connectors set org_id = org_id",
        "update connectors set project_id = project_id",
        "update connectors set created_by = null",
        "delete from connector_runs",
        "delete from support_tickets",
        "update support_tickets set project_id = project_id",
        "update connector_runs set started_at = statement_timestamp()",
        "select * from users",
        "insert into users default values",
        "update users set email = null",
        "delete from users",
        "insert into approval_sessions default values",
        "update approval_sessions set expires_at = now() + interval '99 years'",
        "update approval_sessions set user_id = user_id",
        "update approval_sessions set source = 'oidc'",
        "insert into memberships (org_id, user_id, role) values (null, null, 'admin')",
        "update memberships set role = 'admin'",
        "delete from approval_sessions",
        "truncate approval_sessions",
        "update audit_events set data = null",
        "delete from audit_events",
        "truncate audit_events",
        "update audit_heads set hash = null",
        "select * from schema_migrations",
        "select * from unused_future_table",
        "select nextval('unused_future_sequence')",
      ]) {
        await assert.rejects(client.query(statement), { code: "42501" }, statement);
      }
    } finally {
      client.release(true);
    }
  } finally {
    await owner.end();
  }
});
