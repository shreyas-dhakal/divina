import { Pool } from "pg";
import { connectorSyncSchedule, startConnectorScheduler } from "./connectors/scheduler.js";
import { databaseCode, runtimeTimeouts } from "./db.js";
import { readGitHubOidcConfig } from "./github-oidc.js";
import { buildServer } from "./server.js";

const connectionString = process.env.DATABASE_URL;
const port = Number(process.env.PORT ?? 3000);
if (!connectionString || !Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error("Set DATABASE_URL and use a PORT between 1 and 65535");
  process.exitCode = 1;
} else {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5_000, ...runtimeTimeouts() });
  pool.on("error", (error) => {
    console.error(JSON.stringify({ event: "database_pool_error", code: databaseCode(error) }));
  });
  let app: Awaited<ReturnType<typeof buildServer>> | undefined;
  let stopScheduler: (() => Promise<void>) | undefined;
  try {
    const githubOidc = readGitHubOidcConfig(process.env.DIVINA_GITHUB_OIDC_AUDIENCE, process.env.DIVINA_GITHUB_OIDC_MAPPINGS);
    app = await buildServer(pool, githubOidc ? { githubOidc: { config: githubOidc } } : undefined);
    await app.listen({ port, host: process.env.HOST ?? "127.0.0.1" });
    const schedule = connectorSyncSchedule();
    if (schedule) {
      const log = app.log;
      stopScheduler = startConnectorScheduler(app.connectorSync, schedule, () => log.error("connector scheduler operation failed"));
    }
    const shutdown = async () => {
      try {
        await stopScheduler?.();
        await app?.close();
        await pool.end();
      } catch {
        console.error(JSON.stringify({ event: "shutdown_failed" }));
        process.exitCode = 1;
      }
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  } catch (error) {
    const message = error instanceof Error && /^(DATABASE_URL|Set DIVINA_GITHUB_OIDC_AUDIENCE)/.test(error.message)
      ? error.message : "Could not start the Divina server";
    console.error(JSON.stringify({ event: "startup_failed", message, code: databaseCode(error) }));
    await stopScheduler?.();
    await app?.close();
    await pool.end();
    process.exitCode = 1;
  }
}
