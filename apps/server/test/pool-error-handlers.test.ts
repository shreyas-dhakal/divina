import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Every test pool needs an `error` listener. Tearing down a throwaway database terminates
// connected clients (Postgres 57P01); without a listener pg re-throws that as an unhandled
// error and fails the whole run, intermittently. This has failed CI three times, once per
// test file that forgot the listener, so this guard checks every test file.
const dir = fileURLToPath(new URL(".", import.meta.url));
const files = readdirSync(dir).filter((name) => name.endsWith(".test.ts") && name !== "pool-error-handlers.test.ts");

describe("test pools handle error events", () => {
  it("finds the test files", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it.each(files)("%s attaches an error listener to every Pool it creates", (name) => {
    const source = readFileSync(`${dir}${name}`, "utf8");
    const pools = source.match(/new Pool\(/g)?.length ?? 0;
    const listeners = source.match(/\.on\(\s*["']error["']/g)?.length ?? 0;
    expect(listeners, `${name} creates ${pools} Pool(s) but registers ${listeners} error listener(s)`).toBeGreaterThanOrEqual(pools);
  });
});
