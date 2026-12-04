import { readFileSync } from "node:fs";
import {
  detect,
  parseUnifiedDiff,
  promisesForFiles,
  type Match,
  type PromiseRecord,
  type PromiseStore,
} from "@getdivina/core";
import type { Anchors } from "@getdivina/spec";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { HostedClient } from "@getdivina/remote-store";
import { z } from "zod";
import { registerHostedTools } from "./hosted.js";
import { scanAnchors } from "./suggest.js";

/** This package's own version (from package.json, which sits next to dist/ and src/), for the MCP serverInfo. */
function serverVersion(): string {
  try {
    return String(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  } catch {
    return "0.0.0";
  }
}

const anchorShape = {
  files: z.array(z.string()).optional().describe("Repository-relative file globs."),
  symbols: z.array(z.string()).optional().describe("Exact function, class, or variable names."),
  keys: z.array(z.string()).optional().describe("Configuration or feature-flag keys."),
  literals: z.array(z.string()).optional().describe("Distinctive literal values from the code. Grammar: `<text> [near a|b] [in <glob>]`, e.g. `30 near refund|window in src/billing/**`. Use near/in for short or common values like numbers. Backticks protect spaces and commas."),
  ignore: z.array(z.string()).optional().describe("File globs to exclude from all matching for this promise, e.g. tests and fixtures."),
  confirmed: z.boolean().optional().describe("Leave unset or false until a human confirms."),
// `comments` and `headings` are opt-ins a human sets in PROMISES.md; agents do not propose them.
} satisfies Record<Exclude<keyof Anchors, "comments" | "headings">, z.ZodType>;

const anchorSchema = z.strictObject(anchorShape) satisfies z.ZodType<Anchors>;
const anchorsSchema = z.toJSONSchema(anchorSchema);

const idInput = { id: z.string().min(1).describe("ID of an existing promise.") };
const readOnly = { readOnlyHint: true, openWorldHint: false };

export interface ServerOptions {
  /**
   * Which store serves the results, e.g. `local:PROMISES.md` or `remote:acme/web-app`.
   * Added to every tool result as `source`. Must not contain secrets. Omitted when not set.
   */
  source?: string | (() => string);
  /** Registers the hosted tools. Pass it only when the store is remote; without it exactly five tools exist. */
  hosted?: HostedClient;
}

function summarize({ id, promise, severity, source, owner }: PromiseRecord) {
  return { id, promise, severity, source, ...(owner === undefined ? {} : { owner }) };
}

function describeMatches(promises: PromiseRecord[], matches: Match[]) {
  const byId = new Map(promises.map((promise) => [promise.id, promise]));
  return matches.map(({ promiseId, reasons }) => {
    const promise = byId.get(promiseId);
    if (!promise) {
      throw new Error(`Match refers to unknown promise ID ${JSON.stringify(promiseId)}.`);
    }
    return { ...summarize(promise), reasons };
  });
}

export function createServer(store: PromiseStore, options: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: "divina", version: serverVersion() });

  /** Called after the store was read, so a snapshot fallback shows up in `source`. */
  function result(data: Record<string, unknown>): CallToolResult {
    const label = typeof options.source === "function" ? options.source() : options.source;
    const body = label === undefined ? data : { ...data, source: label };
    return {
      structuredContent: body,
      content: [{ type: "text", text: JSON.stringify(body, null, 2) }],
    };
  }

  async function getPromise(id: string): Promise<PromiseRecord> {
    const promise = await store.get(id);
    if (!promise) {
      throw new Error(`Unknown promise ID ${JSON.stringify(id)}. Use list_promises to find available IDs.`);
    }
    return promise;
  }

  server.registerTool("list_promises", {
    description: "Call when you need an inventory of recorded commitments or need to look up a promise ID. Returns each promise's summary, severity, source, and owner when available.",
    inputSchema: z.strictObject({}),
    annotations: readOnly,
  }, async () => result({ promises: (await store.list()).map(summarize) }));

  server.registerTool("explain_promise", {
    description: "Call when you need the full record for a known promise ID, for example to check its source, scope, structured value, or anchors before making a decision.",
    inputSchema: idInput,
    annotations: readOnly,
  }, async ({ id }) => result({ promise: await getPromise(id) }));

  server.registerTool("promises_for_files", {
    description: "Call before editing code. Provide the repository-relative paths you plan to edit to see which promises may apply and why.",
    inputSchema: { paths: z.array(z.string()).describe("Repository-relative paths of files you plan to edit.") },
    annotations: readOnly,
  }, async ({ paths }) => {
    const promises = await store.list();
    return result({ promises: describeMatches(promises, promisesForFiles(promises, paths)) });
  });

  server.registerTool("promises_for_diff", {
    description: "Call after editing or when reviewing a change. Provide a unified diff to find which promises the change touches and why. Use the reasons and promise details to judge whether the change breaks a commitment.",
    inputSchema: { diff: z.string().describe("Unified diff text, such as the output of git diff.") },
    annotations: readOnly,
  }, async ({ diff }) => {
    const parsed = parseUnifiedDiff(diff);
    const promises = await store.list();
    return result({ promises: describeMatches(promises, detect(promises, parsed)) });
  });

  server.registerTool("suggest_anchors", {
    description: "Call when a new or changed promise needs anchors that tie it to the code. Returns ranked local repository evidence and a schema for anchors a human can review.",
    inputSchema: {
      ...idInput,
      root: z.string().min(1).optional().describe("Repository to scan. Defaults to DIVINA_ROOT or the server working directory."),
    },
    annotations: readOnly,
  }, async ({ id, root }) => {
    const promise = await getPromise(id);
    const scan = await scanAnchors(root ?? (process.env.DIVINA_ROOT || process.cwd()), promise);
    return result({
      promise,
      guidance: "Inspect the repository for the code or configuration that implements this promise. Use the scope, structured value, and any existing anchors to choose specific paths, symbols, keys, or literals. Prefer precise anchors: constrain short or common literals (numbers) with `near` and `in`, and add `ignore` globs for tests and fixtures. Reply with an Anchors object matching anchorsSchema and ask a human to confirm the proposal. Leave confirmed unset or false until then.",
      anchorsSchema,
      ...scan,
    });
  });

  if (options.hosted) registerHostedTools(server, options.hosted, result);

  return server;
}
