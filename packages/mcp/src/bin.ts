#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./index.js";
import { openStore } from "./store.js";

try {
  const { store, source, hosted } = openStore(process.env, process.cwd());
  const server = createServer(store, { source, hosted });
  await server.connect(new StdioServerTransport());
} catch (error) {
  console.error("divina-mcp failed to start:", error);
  process.exitCode = 1;
}
