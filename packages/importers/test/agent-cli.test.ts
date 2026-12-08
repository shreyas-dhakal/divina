import { describe, expect, it } from "vitest";
import { AgentCliError, AgentCliModelClient, strictifySchema, type SpawnRequest, type Spawner } from "../src/agent-cli.js";
import { extractionJsonSchema, extractionSchema } from "../src/model.js";
import { readFileSync, existsSync } from "node:fs";

const prompt = { system: "SYS", user: "DOC-TEXT-SECRET" };
const payload = { candidates: [], unconverted: [] };

function claudeSpawner(replies: Array<string | Error>): { spawner: Spawner; calls: SpawnRequest[] } {
  const calls: SpawnRequest[] = [];
  return {
    calls,
    spawner: async (req) => {
      calls.push(req);
      const r = replies.shift()!;
      if (r instanceof Error) throw r;
      return { code: 0, stdout: r, stderr: "" };
    },
  };
}
const claudeOut = (o: unknown) => JSON.stringify({ is_error: false, structured_output: o, result: JSON.stringify(o) });

describe("AgentCliModelClient claude", () => {
  it("passes tool-disabling flags, no shell, prompt on stdin only, and parses structured_output", async () => {
    const f = claudeSpawner([claudeOut(payload)]);
    const c = new AgentCliModelClient({ agent: "claude", spawner: f.spawner });
    expect(c.id).toBe("agent:claude");
    expect(c.allowRestricted).toBe(false);
    expect(await c.complete(prompt, extractionSchema)).toEqual(payload);
    const [req] = f.calls;
    expect(req.command).toBe("claude");
    const i = req.args.indexOf("--tools");
    expect(req.args[i + 1]).toBe("");
    expect(req.args).toContain("--no-session-persistence");
    expect(req.args).toContain("--json-schema");
    expect(req.args.some((a) => a.includes("DOC-TEXT-SECRET"))).toBe(false);
    expect(req.stdin).toBe("DOC-TEXT-SECRET");
    expect(req.args.every((a) => typeof a === "string")).toBe(true);
  });

  it("honors allowRestricted", () => {
    expect(new AgentCliModelClient({ agent: "claude", allowRestricted: true }).allowRestricted).toBe(true);
  });

  it("retries once on invalid output, then fails without echoing document text", async () => {
    const f = claudeSpawner(["not json", claudeOut(payload)]);
    const c = new AgentCliModelClient({ agent: "claude", spawner: f.spawner });
    expect(await c.complete(prompt, extractionSchema)).toEqual(payload);
    expect(f.calls).toHaveLength(2);

    const g = claudeSpawner(["nope", "still nope"]);
    const err = await new AgentCliModelClient({ agent: "claude", spawner: g.spawner })
      .complete(prompt, extractionSchema).catch((e) => e);
    expect(err).toBeInstanceOf(AgentCliError);
    expect(err.kind).toBe("invalid_output");
    expect(err.message).not.toContain("DOC-TEXT-SECRET");
  });

  it("surfaces timeouts and oversized output from the spawner without retrying", async () => {
    for (const kind of ["timeout", "output_too_large"] as const) {
      const f = claudeSpawner([new AgentCliError("x", kind), claudeOut(payload)]);
      const err = await new AgentCliModelClient({ agent: "claude", spawner: f.spawner })
        .complete(prompt, extractionSchema).catch((e) => e);
      expect(err.kind).toBe(kind);
      expect(f.calls).toHaveLength(1);
    }
  });

  it("passes timeout and output cap to the spawner (defaults 180s)", async () => {
    const f = claudeSpawner([claudeOut(payload), claudeOut(payload)]);
    await new AgentCliModelClient({ agent: "claude", spawner: f.spawner }).complete(prompt, extractionSchema);
    await new AgentCliModelClient({ agent: "claude", spawner: f.spawner, timeoutMs: 5, maxOutputBytes: 9 })
      .complete(prompt, extractionSchema);
    expect(f.calls[0].timeoutMs).toBe(180_000);
    expect(f.calls[1]).toMatchObject({ timeoutMs: 5, maxOutputBytes: 9 });
  });

  it("fails on nonzero exit without including stderr or document text", async () => {
    const spawner: Spawner = async () => ({ code: 2, stdout: "DOC-TEXT-SECRET", stderr: "DOC-TEXT-SECRET" });
    const err = await new AgentCliModelClient({ agent: "claude", spawner }).complete(prompt, extractionSchema).catch((e) => e);
    expect(err.kind).toBe("exit");
    expect(err.message).not.toContain("DOC-TEXT-SECRET");
  });
});

describe("AgentCliModelClient codex", () => {
  it("runs read-only in a temp dir with a strict schema, cleans up, and drops nulls", async () => {
    const seen: { req?: SpawnRequest; schema?: any } = {};
    const spawner: Spawner = async (req) => {
      seen.req = req;
      seen.schema = JSON.parse(readFileSync(req.args[req.args.indexOf("--output-schema") + 1], "utf8"));
      const out = {
        candidates: [{ quote: "q", promise: "p", value: [], scope: [], severity: "info", owner: null, confidence: 1, rationale: "r" }],
        unconverted: [],
      };
      const { writeFileSync } = await import("node:fs");
      writeFileSync(req.args[req.args.indexOf("-o") + 1], JSON.stringify(out));
      return { code: 0, stdout: "", stderr: "" };
    };
    const c = new AgentCliModelClient({ agent: "codex", spawner });
    expect(c.id).toBe("agent:codex");
    const res = await c.complete(prompt, extractionSchema);
    expect(res.candidates[0]).not.toHaveProperty("owner", null);
    const { args, cwd, stdin } = seen.req!;
    expect(args.slice(0, 2)).toEqual(["exec", "--sandbox"]);
    expect(args[args.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(args).toContain("--ephemeral");
    expect(args).toContain("--skip-git-repo-check");
    expect(args[args.length - 1]).toBe("-");
    expect(args.some((a) => a.includes("DOC-TEXT-SECRET"))).toBe(false);
    expect(stdin).toContain("SYS");
    expect(stdin).toContain("DOC-TEXT-SECRET");
    const item = seen.schema.properties.candidates.items;
    expect(item.required).toContain("owner");
    expect(item.properties.owner.type).toEqual(["string", "null"]);
    expect(existsSync(cwd)).toBe(false);
  });

  it("leaves the API schema untouched and strictifies a copy", () => {
    const before = JSON.stringify(extractionJsonSchema);
    strictifySchema(extractionJsonSchema);
    expect(JSON.stringify(extractionJsonSchema)).toBe(before);
  });

  it("retries once on invalid JSON", async () => {
    let n = 0;
    const spawner: Spawner = async (req) => {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(req.args[req.args.indexOf("-o") + 1], n++ === 0 ? "garbage" : JSON.stringify(payload));
      return { code: 0, stdout: "", stderr: "" };
    };
    expect(await new AgentCliModelClient({ agent: "codex", spawner }).complete(prompt, extractionSchema)).toEqual(payload);
    expect(n).toBe(2);
  });
});

describe("defaultSpawner", () => {
  it("kills on timeout and on oversized output, with no shell", async () => {
    const { defaultSpawner } = await import("../src/agent-cli.js");
    const base = { cwd: process.cwd(), stdin: "" };
    const t = await defaultSpawner({ ...base, command: process.execPath, args: ["-e", "setTimeout(()=>{},10000)"], timeoutMs: 200, maxOutputBytes: 100 }).catch((e) => e);
    expect(t.kind).toBe("timeout");
    const o = await defaultSpawner({ ...base, command: process.execPath, args: ["-e", "process.stdout.write('x'.repeat(5000))"], timeoutMs: 5000, maxOutputBytes: 100 }).catch((e) => e);
    expect(o.kind).toBe("output_too_large");
    const echo = await defaultSpawner({ ...base, command: process.execPath, args: ["-e", "process.stdin.pipe(process.stdout)"], stdin: "$(whoami) ; hi", timeoutMs: 5000, maxOutputBytes: 100 });
    expect(echo.stdout).toBe("$(whoami) ; hi");
  });
});
