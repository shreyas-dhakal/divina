import type { Pool, PoolClient, PoolConfig } from "pg";

export function runtimeTimeouts(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  const timeout = (name: string, fallback: number) => {
    const value = env[name];
    return value && /^[1-9][0-9]{0,8}$/.test(value) ? Number(value) : fallback;
  };
  return {
    statement_timeout: timeout("DIVINA_DB_STATEMENT_TIMEOUT_MS", 10_000),
    idle_in_transaction_session_timeout: timeout("DIVINA_DB_IDLE_TRANSACTION_TIMEOUT_MS", 15_000),
  };
}

export async function transaction<T>(
  pool: Pool,
  run: (client: PoolClient) => Promise<T>,
  readOnly = false,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    return await clientTransaction(client, run, readOnly, () => { discard = true; });
  } finally {
    client.release(discard);
  }
}

/** Run a transaction on a connection whose lifetime is managed by the caller. */
export async function clientTransaction<T>(
  client: PoolClient,
  run: (client: PoolClient) => Promise<T>,
  readOnly: boolean,
  onRollbackFailure: () => void,
): Promise<T> {
  try {
    await client.query(readOnly ? "begin isolation level repeatable read read only" : "begin");
    await client.query("set local search_path = public, pg_temp");
    const result = await run(client);
    await client.query("commit");
    return result;
  } catch (error) {
    try {
      await client.query("rollback");
    } catch {
      onRollbackFailure();
    }
    throw error;
  }
}

export async function setTenant(client: PoolClient, orgId: string): Promise<void> {
  // set_config(..., true) is the parameterized SQL equivalent of SET LOCAL.
  await client.query("select set_config('app.org_id', $1, true)", [orgId]);
}

export async function assertRuntimeRole(pool: Pool): Promise<void> {
  const result = await pool.query<{ safe: boolean }>(`
    select not r.rolsuper and not r.rolbypassrls and not r.rolcreaterole
      and not exists (
        select from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
          and pg_has_role(r.oid, c.relowner, 'MEMBER')
      )
      and row_security_active('public.promises'::regclass) as safe
    from pg_roles r where r.rolname = current_user`);
  if (!result.rows[0]?.safe) {
    throw new Error("DATABASE_URL must connect as a non-owner role subject to row-level security");
  }
}

export function databaseCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return;
  if (typeof error.code === "string" && /^[A-Z0-9]{5}$/.test(error.code)) return error.code;
}
