import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";

/** Inserts a human session as the migration owner and returns its bearer (`dvs_…`). */
export async function humanSession(
  owner: Pool, orgId: string, role: "admin" | "editor" | "approver" | "viewer" = "admin",
): Promise<string> {
  const userId = randomUUID();
  const bearer = `dvs_${orgId}.${randomBytes(32).toString("base64url")}`;
  await owner.query("insert into users (id, email) values ($1, $2)", [userId, `${userId}@example.test`]);
  await owner.query("insert into memberships values ($1, $2, $3)", [orgId, userId, role]);
  await owner.query(
    `insert into approval_sessions (org_id, user_id, secret_hash, expires_at)
     values ($1, $2, $3, now() + interval '1 hour')`,
    [orgId, userId, createHash("sha256").update(bearer).digest()]);
  return bearer;
}
