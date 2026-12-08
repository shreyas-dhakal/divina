// Standalone extraction worker: claims durable jobs from the same database as the API and runs them. Use it to scale
// extraction separately, or run the API with DIVINA_EXTRACT_WORKER=off. It serves no HTTP.
import { AnthropicModelClient } from "@getdivina/importers";
import { Pool } from "pg";
import { assertRuntimeRole, databaseCode, runtimeTimeouts } from "./db.js";
import { ExtractionWorker } from "./extraction-worker.js";
import { resolveRetry, resolveWorkerTiming } from "./imports.js";

const connectionString = process.env.DATABASE_URL;
const log = (level: "info" | "warn" | "error") => (fields: object, message: string) =>
  console.log(JSON.stringify({ level, message, ...fields }));

if (!connectionString || process.env.DIVINA_EXTRACTION !== "on" || !process.env.ANTHROPIC_API_KEY) {
  console.error("Set DATABASE_URL, DIVINA_EXTRACTION=on and ANTHROPIC_API_KEY to run the extraction worker");
  process.exitCode = 1;
} else {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5_000, ...runtimeTimeouts() });
  pool.on("error", (error) => {
    console.error(JSON.stringify({ event: "database_pool_error", code: databaseCode(error) }));
  });
  const concurrency = Number(process.env.DIVINA_EXTRACT_CONCURRENCY);
  const worker = new ExtractionWorker({
    pool,
    model: new AnthropicModelClient({ allowRestricted: process.env.DIVINA_EXTRACTION_ALLOW_RESTRICTED === "on" }),
    retry: resolveRetry(),
    timing: resolveWorkerTiming(),
    ...(Number.isInteger(concurrency) && concurrency > 0 ? { concurrency } : {}),
    log: { info: log("info"), warn: log("warn"), error: log("error") },
  });
  const shutdown = async () => {
    try {
      await worker.stop();
      await pool.end();
    } catch {
      console.error(JSON.stringify({ event: "shutdown_failed" }));
      process.exitCode = 1;
    }
  };
  try {
    await assertRuntimeRole(pool);
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    worker.start();
    log("info")({ workerId: worker.workerId }, "extraction worker started");
  } catch (error) {
    log("error")({ code: databaseCode(error) }, "extraction worker could not connect as a restricted runtime role");
    process.exitCode = 1;
    await pool.end();
  }
}
