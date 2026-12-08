import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelClient, ModelPrompt, OutputSchema } from "./model.js";

export type AgentCliName = "claude" | "codex";

export interface SpawnRequest {
  command: string;
  args: string[];
  stdin: string;
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
}
export interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
}
/** Runs a process without a shell. Rejects on timeout, spawn failure or oversized output. Injected in tests. */
export type Spawner = (req: SpawnRequest) => Promise<SpawnResult>;

export class AgentCliError extends Error {
  constructor(message: string, readonly kind: "timeout" | "exit" | "output_too_large" | "spawn" | "invalid_output") {
    super(message);
    this.name = "AgentCliError";
  }
}

export const defaultSpawner: Spawner = (req) =>
  new Promise((resolve, reject) => {
    const child = spawn(req.command, req.args, { cwd: req.cwd, shell: false, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new AgentCliError(`${req.command} timed out after ${req.timeoutMs}ms`, "timeout")));
    }, req.timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > req.maxOutputBytes) {
        child.kill("SIGKILL");
        finish(() => reject(new AgentCliError(`${req.command} output exceeded ${req.maxOutputBytes} bytes`, "output_too_large")));
        return;
      }
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => { if (stderr.length < 4096) stderr += chunk; });
    child.on("error", () => finish(() => reject(new AgentCliError(`Could not start ${req.command}`, "spawn"))));
    child.on("close", (code) => finish(() => resolve({ code, stdout, stderr })));
    child.stdin.on("error", () => {});
    child.stdin.end(req.stdin);
  });

export interface AgentCliModelClientOptions {
  agent: AgentCliName;
  /** Executable name or path. Default: the agent name. */
  command?: string;
  /** Per-call timeout, ms. Default 180000. */
  timeoutMs?: number;
  /** Stdout cap in bytes. Default 4 MiB. */
  maxOutputBytes?: number;
  /** Extra attempts when the reply is not valid for the schema. Default 1. */
  validationRetries?: number;
  /** Optional model override passed to the agent (`--model`). */
  model?: string;
  allowRestricted?: boolean;
  /** Injected for tests. */
  spawner?: Spawner;
}

/**
 * Codex structured outputs need every property in `required` and `additionalProperties: false`.
 * Properties that were optional become nullable; `stripNulls` removes those nulls again after parsing.
 */
export function strictifySchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(strictifySchema);
  if (!schema || typeof schema !== "object") return schema;
  const s: Record<string, unknown> = { ...(schema as Record<string, unknown>) };
  const props = s.properties as Record<string, unknown> | undefined;
  if (props && typeof props === "object") {
    const required = new Set((s.required as string[] | undefined) ?? []);
    const next: Record<string, unknown> = {};
    for (const [name, sub] of Object.entries(props)) {
      const strict = strictifySchema(sub) as Record<string, unknown>;
      if (!required.has(name) && strict && typeof strict.type === "string") {
        next[name] = { ...strict, type: [strict.type, "null"] };
      } else {
        next[name] = strict;
      }
    }
    s.properties = next;
    s.required = Object.keys(next);
    s.additionalProperties = false;
  }
  if (s.items) s.items = strictifySchema(s.items);
  return s;
}

function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNulls);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (v !== null) out[k] = stripNulls(v);
    return out;
  }
  return value;
}

/**
 * ModelClient backed by a locally installed, already signed-in coding agent CLI (Claude Code or Codex), so no API key
 * is needed. The agent runs with tools disabled (claude) or a read-only sandbox in an empty temp dir (codex), so
 * document text cannot reach files or a shell. Document text is only ever sent on stdin, never in argv, logs or errors.
 */
export class AgentCliModelClient implements ModelClient {
  readonly id: string;
  readonly allowRestricted: boolean;
  private readonly agent: AgentCliName;
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly validationRetries: number;
  private readonly model?: string;
  private readonly spawner: Spawner;

  constructor(opts: AgentCliModelClientOptions) {
    this.agent = opts.agent;
    this.id = `agent:${opts.agent}`;
    this.command = opts.command ?? opts.agent;
    this.timeoutMs = opts.timeoutMs ?? 180_000;
    this.maxOutputBytes = opts.maxOutputBytes ?? 4 * 1024 * 1024;
    this.validationRetries = opts.validationRetries ?? 1;
    this.model = opts.model;
    this.allowRestricted = opts.allowRestricted ?? false;
    this.spawner = opts.spawner ?? defaultSpawner;
  }

  async complete<T>(prompt: ModelPrompt, schema: OutputSchema<T>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.validationRetries; attempt++) {
      const raw = this.agent === "claude" ? await this.runClaude(prompt, schema) : await this.runCodex(prompt, schema);
      try {
        return schema.parse(raw());
      } catch (e) {
        lastErr = e;
      }
    }
    // Zod messages can echo input values, so only the error class is reported.
    throw new AgentCliError(`Agent output failed validation (${(lastErr as Error)?.name ?? "Error"})`, "invalid_output");
  }

  private async exec(args: string[], stdin: string, cwd: string): Promise<SpawnResult> {
    const res = await this.spawner({
      command: this.command, args, stdin, cwd, timeoutMs: this.timeoutMs, maxOutputBytes: this.maxOutputBytes,
    });
    if (res.code !== 0) {
      throw new AgentCliError(`${this.agent} exited with code ${res.code}`, "exit");
    }
    return res;
  }

  private async withTempDir<R>(work: (dir: string) => Promise<R>): Promise<R> {
    const dir = await mkdtemp(join(tmpdir(), "divina-agent-"));
    try {
      return await work(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Returns a thunk so that JSON parse failures are retried like schema failures. */
  private runClaude<T>(prompt: ModelPrompt, schema: OutputSchema<T>): Promise<() => unknown> {
    return this.withTempDir(async (dir) => {
      const args = [
        "-p", "--output-format", "json",
        "--json-schema", JSON.stringify(schema.jsonSchema),
        "--tools", "",
        "--no-session-persistence",
        "--disable-slash-commands",
        "--system-prompt", prompt.system,
        ...(this.model ? ["--model", this.model] : []),
      ];
      const res = await this.exec(args, prompt.user, dir);
      return () => {
        const out = JSON.parse(res.stdout) as { is_error?: boolean; structured_output?: unknown; result?: unknown };
        if (out.is_error) throw new AgentCliError("claude reported an error", "exit");
        if (out.structured_output !== undefined && out.structured_output !== null) return out.structured_output;
        return JSON.parse(String(out.result));
      };
    });
  }

  private runCodex<T>(prompt: ModelPrompt, schema: OutputSchema<T>): Promise<() => unknown> {
    return this.withTempDir(async (dir) => {
      const schemaFile = join(dir, "schema.json");
      const outFile = join(dir, "out.json");
      await writeFile(schemaFile, JSON.stringify(strictifySchema(schema.jsonSchema)));
      const args = [
        "exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral",
        "--output-schema", schemaFile, "-o", outFile,
        ...(this.model ? ["--model", this.model] : []),
        "-",
      ];
      await this.exec(args, `${prompt.system}\n\n${prompt.user}`, dir);
      const text = await readFile(outFile, "utf8").catch(() => {
        throw new AgentCliError("codex produced no output", "invalid_output");
      });
      if (Buffer.byteLength(text) > this.maxOutputBytes) {
        throw new AgentCliError(`codex output exceeded ${this.maxOutputBytes} bytes`, "output_too_large");
      }
      return () => stripNulls(JSON.parse(text));
    });
  }
}
