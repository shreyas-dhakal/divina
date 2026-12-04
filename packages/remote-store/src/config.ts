import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createLocalStore, DEFAULT_PROMISES_PATH, type PromiseStore } from "@getdivina/core";
import { RemoteStore, type UnavailablePolicy } from "./remote-store.js";

export interface StoreFlags {
  store?: "local" | "remote";
  file?: string;
  remoteUrl?: string;
  org?: string;
  project?: string;
}

export type DivinaConfig = { local: { path: string } } & (
  | { store: "local" }
  | { store: "remote"; remote: {
    url: string;
    org: string;
    project: string;
    tokenEnv: string;
    token: string;
    onUnavailable: UnavailablePolicy;
    cacheDir: string;
  } }
);

function configObject(value: unknown, key: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${key} must be an object`);
  }
  return value as Record<string, unknown>;
}

function readConfig(cwd: string): Record<string, unknown> {
  const path = resolve(cwd, "divina.json");
  try {
    return configObject(JSON.parse(readFileSync(path, "utf8")), "divina.json");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot load ${path}: ${(error as Error).message}`, { cause: error });
  }
}

function required(value: unknown, key: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${key} must be a non-empty string`);
  }
  return value;
}

export function resolveConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  flags: StoreFlags = {},
): DivinaConfig {
  const file = readConfig(cwd);
  const store = flags.store ?? env.DIVINA_STORE ?? file.store ?? "local";
  if (store !== "local" && store !== "remote") throw new Error('store must be "local" or "remote"');
  const fileLocal = configObject(file.local ?? {}, "local");
  const path = required(flags.file ?? env.DIVINA_PROMISES ?? fileLocal.path ?? DEFAULT_PROMISES_PATH, "local.path");
  const local = { path: resolve(cwd, path) };
  if (store === "local") return { store, local };

  const fileRemote = configObject(file.remote ?? {}, "remote");
  const url = required(flags.remoteUrl ?? env.DIVINA_URL ?? fileRemote.url, "remote.url");
  if (!URL.canParse(url)) throw new Error("remote.url must be an HTTPS URL");
  const parsed = new URL(url);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(loopback && parsed.protocol === "http:")) {
    throw new Error("remote.url must be an HTTPS URL (plain http is accepted only for localhost)");
  }
  const org = required(flags.org ?? env.DIVINA_ORG ?? fileRemote.org, "remote.org");
  const project = required(flags.project ?? env.DIVINA_PROJECT ?? fileRemote.project, "remote.project");
  const tokenEnv = required(fileRemote.tokenEnv ?? "DIVINA_TOKEN", "remote.tokenEnv");
  const token = required(env[tokenEnv], tokenEnv);
  const onUnavailable = fileRemote.onUnavailable ?? "snapshot";
  if (onUnavailable !== "snapshot" && onUnavailable !== "fail") {
    throw new Error('remote.onUnavailable must be "snapshot" or "fail"');
  }
  const cachePath = required(fileRemote.cacheDir ?? "~/.cache/divina", "remote.cacheDir");
  const cacheDir = cachePath.startsWith("~/") ? resolve(homedir(), cachePath.slice(2)) : resolve(cwd, cachePath);
  return { store, local, remote: { url, org, project, tokenEnv, token, onUnavailable, cacheDir } };
}

export function createStore(config: DivinaConfig): PromiseStore {
  if (config.store === "local") return createLocalStore(config.local.path);
  return new RemoteStore({ ...config.remote, snapshotPath: config.local.path });
}
