#!/usr/bin/env node
import { createLocalStore } from "@divina/core";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./index.js";

try {
  const server = createServer(createLocalStore(process.env.DIVINA_PROMISES));
  await server.connect(new StdioServerTransport());
} catch (error) {
  console.error("divina-mcp failed to start:", error);
  process.exitCode = 1;
}
