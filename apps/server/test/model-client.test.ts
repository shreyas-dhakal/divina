import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createModelClient } from "../src/model-client.js";

const bin = mkdtempSync(join(tmpdir(), "divina-bin-"));
const empty = mkdtempSync(join(tmpdir(), "divina-empty-"));
afterAll(() => { rmSync(bin, { recursive: true, force: true }); rmSync(empty, { recursive: true, force: true }); });
const fakeBin = (name: string) => { const p = join(bin, name); writeFileSync(p, "#!/bin/sh\n"); chmodSync(p, 0o755); };

describe("createModelClient", () => {
  it("is undefined with no key and no agent on PATH", () => {
    expect(createModelClient({ PATH: empty })).toBeUndefined();
  });
  it("picks an explicit agent, even without a key", () => {
    expect(createModelClient({ PATH: empty, DIVINA_EXTRACTION_AGENT: "codex" })?.id).toBe("agent:codex");
    expect(createModelClient({ PATH: empty, DIVINA_EXTRACTION_AGENT: "claude", ANTHROPIC_API_KEY: "k" })?.id).toBe("agent:claude");
  });
  it("auto prefers the API key, then claude, then codex on PATH", () => {
    expect(createModelClient({ PATH: bin, ANTHROPIC_API_KEY: "k" })?.id).not.toMatch(/^agent:/);
    fakeBin("codex");
    expect(createModelClient({ PATH: bin })?.id).toBe("agent:codex");
    fakeBin("claude");
    expect(createModelClient({ PATH: bin, DIVINA_EXTRACTION_AGENT: "auto" })?.id).toBe("agent:claude");
  });
  it("honors DIVINA_EXTRACTION_ALLOW_RESTRICTED and rejects unknown agents", () => {
    expect(createModelClient({ PATH: empty, DIVINA_EXTRACTION_AGENT: "claude", DIVINA_EXTRACTION_ALLOW_RESTRICTED: "on" })?.allowRestricted).toBe(true);
    expect(() => createModelClient({ DIVINA_EXTRACTION_AGENT: "bogus" })).toThrow(/claude, codex or auto/);
  });
});
