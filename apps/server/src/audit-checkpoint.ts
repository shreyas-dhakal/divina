import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Pool } from "pg";
import { UUID } from "./audit.js";
import { runtimeTimeouts, setTenant, transaction } from "./db.js";

type Head = { seq: string; hash: string };
type Checkpoint = Head & { version: 1; orgId: string; mac: string };
type Event = Head & { prevHash: string | null; canonical: string };
const hashHex = /^[0-9a-f]{64}$/;
const usage = "Usage: audit-checkpoint create ORG_UUID [--previous PATH] [--file PATH] | audit-checkpoint verify ORG_UUID PATH";

class CheckpointError extends Error {}

function checkpointKey(value: string | undefined) {
  const key = Buffer.from(value ?? "", "base64url");
  if (key.length !== 32 || key.toString("base64url") !== value) {
    throw new CheckpointError("DIVINA_AUDIT_CHECKPOINT_KEY must be 32 bytes in unpadded base64url");
  }
  return key;
}

function macFor(key: Buffer, { version, orgId, seq, hash }: Omit<Checkpoint, "mac">) {
  return createHmac("sha256", key)
    .update(JSON.stringify(["divina-audit-checkpoint", version, orgId, seq, hash]))
    .digest();
}

async function readCheckpoint(path: string, key: Buffer, orgId: string): Promise<Checkpoint> {
  const value: unknown = await readFile(path, "utf8").then(JSON.parse).catch(() => {
    throw new CheckpointError("Cannot read checkpoint JSON");
  });
  if (!value || typeof value !== "object") throw new CheckpointError("Invalid checkpoint format");
  const { version, orgId: signedOrgId, seq, hash, mac } = value as Partial<Checkpoint>;
  if (Object.keys(value).length !== 5 || version !== 1 || typeof signedOrgId !== "string" || !UUID.test(signedOrgId)
    || typeof seq !== "string" || !/^[1-9][0-9]{0,18}$/.test(seq)
    || typeof hash !== "string" || !hashHex.test(hash) || typeof mac !== "string" || !hashHex.test(mac)) {
    throw new CheckpointError("Invalid checkpoint format");
  }
  const checkpoint = { version, orgId: signedOrgId, seq, hash, mac };
  if (!timingSafeEqual(macFor(key, checkpoint), Buffer.from(mac, "hex"))) {
    throw new CheckpointError("Checkpoint authentication failed");
  }
  if (signedOrgId !== orgId) throw new CheckpointError("Checkpoint belongs to a different organization");
  return checkpoint;
}

async function checkedHead(pool: Pool, orgId: string, checkpoint?: Checkpoint): Promise<Head> {
  return transaction(pool, async (client) => {
    await client.query("set local search_path = pg_catalog");
    await setTenant(client, orgId);
    const { rows: [stored] } = await client.query<Head>(`
      select seq::text, encode(hash, 'hex') as hash from public.audit_heads where org_id = $1`, [orgId]);
    let seq = "0";
    let hash: string | null = null;
    let matched = false;
    for (;;) {
      // Match migration 0030's canonical encoding using Postgres built-ins and the stored columns.
      // Recompute hashes here without invoking database-owned audit functions.
      const { rows } = await client.query<Event>(`
        select a.seq::text, encode(a.prev_hash, 'hex') as "prevHash", encode(a.hash, 'hex') as hash,
          ((to_jsonb(a) - 'prev_hash' - 'hash') || jsonb_build_object('at',
            to_char(a.at at time zone 'UTC', case when date_trunc('milliseconds', a.at) = a.at
              then 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"' else 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"' end)))::text as canonical
        from public.audit_events a where a.org_id = $1 and a.seq > $2 order by a.seq limit 500`, [orgId, seq]);
      for (const event of rows) {
        const expected = createHash("sha256").update(Buffer.from(hash ?? "", "hex")).update(event.canonical).digest("hex");
        if (event.prevHash !== hash || event.hash !== expected) throw new CheckpointError("Audit chain is invalid");
        ({ seq, hash } = event);
        if (seq === checkpoint?.seq) matched = hash === checkpoint.hash;
      }
      if (rows.length < 500) break;
    }
    if (checkpoint && !matched) throw new CheckpointError("Audit history differs from the external checkpoint");
    if (!hash || !stored || stored.seq !== seq || stored.hash !== hash) {
      throw new CheckpointError("Audit chain is empty or does not match its database head");
    }
    return { seq, hash };
  }, true);
}

export async function auditCheckpointCommand(args: string[], env = process.env) {
  const [action, org, ...options] = args;
  if (!org || !UUID.test(org) || (action !== "create" && action !== "verify")) throw new CheckpointError(usage);
  let previous: string | undefined;
  let path: string | undefined;
  if (action === "create") {
    try {
      const { values } = parseArgs({ args: options, options: { previous: { type: "string" }, file: { type: "string" } } });
      ({ previous, file: path } = values);
    } catch {
      throw new CheckpointError(usage);
    }
    if (previous === "" || path === "") throw new CheckpointError(usage);
  } else {
    if (options.length !== 1 || !options[0]) throw new CheckpointError(usage);
    [previous] = options;
  }
  const orgId = org.toLowerCase();
  const key = checkpointKey(env.DIVINA_AUDIT_CHECKPOINT_KEY);
  if (!env.DATABASE_URL) throw new CheckpointError("Set DATABASE_URL to a connection with audit read access");
  const checkpoint = previous ? await readCheckpoint(previous, key, orgId) : undefined;
  const pool = new Pool({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 5000, ...runtimeTimeouts(env) });
  pool.on("error", () => { /* An idle connection can close during shutdown. */ });
  try {
    const head = await checkedHead(pool, orgId, checkpoint);
    if (action === "verify") return "Audit checkpoint verified";
    const payload = { version: 1 as const, orgId, ...head };
    const document = JSON.stringify({ ...payload, mac: macFor(key, payload).toString("hex") });
    if (!path) return document;
    await writeFile(path, document + "\n", { flag: "wx", mode: 0o600 }).catch(() => {
      throw new CheckpointError("Could not create checkpoint file (existing files are preserved)");
    });
  } finally {
    await pool.end();
  }
}

const entry = process.argv[1] && await realpath(process.argv[1]).catch(() => undefined);
if (entry && import.meta.url === pathToFileURL(entry).href) {
  try {
    const output = await auditCheckpointCommand(process.argv.slice(2));
    if (output) console.log(output);
  } catch (error) {
    console.error(error instanceof CheckpointError ? error.message : "Audit checkpoint command failed");
    process.exitCode = 1;
  }
}
