import { defineConfig } from "vitest/config";

// Corpus snapshots contain files named *.test.ts on purpose; only run this package's own tests.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
