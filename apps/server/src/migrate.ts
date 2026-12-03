import { readFile, readdir, realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { databaseCode, transaction } from "./db.js";

const directory = new URL("../migrations/", import.meta.url);

export async function migrate(pool: Pool, runtimeGrants?: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => {
    throw new Error("Migration directory is missing or unreadable");
  });
  const files = entries.filter((entry) => entry.isFile() && /^\d{4}_[a-z0-9_]+\.sql$/.test(entry.name))
    .map(({ name }) => name).sort();
  if (!files.length) throw new Error("Migration directory contains no numbered SQL files");
  await transaction(pool, async (client) => {
    await client.query("select pg_advisory_xact_lock(184301, 1)");
    await client.query(`
      create table if not exists schema_migrations (
        filename text primary key,
        applied_at timestamptz not null default now()
      )`);
    const applied = new Set((await client.query<{ filename: string }>(
      "select filename from schema_migrations",
    )).rows.map(({ filename }) => filename));
    for (const filename of files) {
      if (applied.has(filename)) continue;
      try {
        await client.query(await readFile(new URL(filename, directory), "utf8"));
        await client.query("insert into schema_migrations (filename) values ($1)", [filename]);
      } catch (error) {
        throw new Error(`Migration ${filename} failed (${databaseCode(error) ?? "unknown error"})`);
      }
    }
    if (runtimeGrants !== undefined) {
      try {
        await client.query(runtimeGrants);
      } catch (error) {
        throw new Error(`Migration runtime grants failed (${databaseCode(error) ?? "unknown error"})`);
      }
    }
  });
}

// Node resolves symlinks in import.meta.url, including symlinked checkout paths.
const entry = process.argv[1] && await realpath(process.argv[1]).catch(() => undefined);
if (entry && import.meta.url === pathToFileURL(entry).href) {
  const connectionString = process.env.DATABASE_ADMIN_URL;
  const [flag, grantsPath, ...extra] = process.argv.slice(2);
  if (!connectionString) {
    console.error("Set DATABASE_ADMIN_URL to the migration owner's connection string");
    process.exitCode = 1;
  } else if (flag !== undefined && (flag !== "--runtime-grants" || !grantsPath || extra.length)) {
    console.error("Usage: migrate [--runtime-grants PATH]");
    process.exitCode = 1;
  } else {
    const pool = new Pool({ connectionString });
    try {
      const grants = grantsPath === undefined ? undefined : await readFile(grantsPath, "utf8").catch(() => {
        throw new Error("Migration runtime grants file is unreadable");
      });
      if (grants !== undefined && !grants.trim()) throw new Error("Migration runtime grants file is empty");
      await migrate(pool, grants);
      console.log("Database migrations applied");
    } catch (error) {
      console.error(error instanceof Error && error.message.startsWith("Migration ")
        ? error.message
        : `Could not apply migrations (${databaseCode(error) ?? "connection or configuration error"})`);
      process.exitCode = 1;
    } finally {
      await pool.end();
    }
  }
}
