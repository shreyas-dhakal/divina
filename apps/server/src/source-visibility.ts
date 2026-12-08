import type { PoolClient } from "pg";
import { invalid } from "./problem.js";

const roles = ["admin", "editor", "approver", "viewer"] as const;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
type Visibility =
  | { mode: "org-wide" | "project-only" }
  | { mode: "restricted"; roles?: string[]; groupIds?: string[]; tokenIds?: string[] };

export function readVisibility(value: unknown): Visibility {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("visibility must be an object");
  const { mode, ...audience } = value as Record<string, unknown>;
  if ((mode === "org-wide" || mode === "project-only") && Object.keys(audience).length === 0) return { mode };
  if (mode !== "restricted" || Object.keys(audience).some((key) => !["roles", "groupIds", "tokenIds"].includes(key))) {
    invalid("visibility must be org-wide, project-only, or restricted with an audience");
  }
  const result: Extract<Visibility, { mode: "restricted" }> = { mode };
  for (const key of ["roles", "groupIds", "tokenIds"] as const) {
    const values = audience[key];
    if (values === undefined) continue;
    if (!Array.isArray(values) || values.length === 0 || values.length > 100 ||
      values.some((entry) => typeof entry !== "string" || (key === "roles"
        ? !roles.includes(entry as (typeof roles)[number]) : !uuid.test(entry)))) {
      invalid(`Provide 1 to 100 valid visibility.${key}`);
    }
    result[key] = [...new Set((values as string[]).map((entry) => entry.toLowerCase()))].sort();
  }
  if (!result.roles && !result.groupIds && !result.tokenIds) invalid("Restricted visibility needs an audience");
  return result;
}

export async function setSourceReader(client: PoolClient, actor: string): Promise<void> {
  await client.query("select set_config('app.source_reader', $1, true)", [actor]);
}

export async function canReadPromiseSlugs(client: PoolClient, project: string, ids: string[]): Promise<boolean> {
  const hidden = await client.query(`
    select from promises p where p.slug = any($2::text[]) and not promise_is_visible(p.org_id, p.id, $1) limit 1`,
  [project, ids]);
  return !hidden.rowCount;
}
