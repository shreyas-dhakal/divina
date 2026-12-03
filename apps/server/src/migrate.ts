import { readFile, readdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { databaseCode, transaction } from "./db.js";

const directory = new URL("../migrations/", import.meta.url);

export async function migrate(pool: Pool): Promise<void> {
  const files = (await readdir(directory)).filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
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
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const connectionString = process.env.DATABASE_ADMIN_URL;
  if (!connectionString) {
    console.error("Set DATABASE_ADMIN_URL to the migration owner's connection string");
    process.exitCode = 1;
  } else {
    const pool = new Pool({ connectionString });
    try {
      await migrate(pool);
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
