import { readFile } from "node:fs/promises";
import type { Pool } from "pg";

export async function installRuntimeGrants(owner: Pool, role: string): Promise<void> {
  // Test databases share a Postgres cluster and each fixture has its own role.
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error("Invalid test database role");
  const grants = await readFile(new URL("../../../infra/scripts/runtime-grants.sql", import.meta.url), "utf8");
  await owner.query(grants.replaceAll(/\bdivina_app\b/g, `"${role}"`));
}
