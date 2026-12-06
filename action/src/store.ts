import type { PromiseStore } from "@getdivina/core";
import { createStore, RemoteStore, resolveConfig, type HostedClientOptions, type StoreFlags } from "@getdivina/remote-store";

/** A store plus, for the hosted store, what the report must say about where promises came from. */
export interface StoreHandle {
  store: PromiseStore;
  remote?: {
    /** e.g. `acme/web-app`. Never contains the server URL or the token. */
    project: string;
    /** Set when the last read used an offline snapshot because the server was unreachable. */
    fellBack(): string | undefined;
    /** For the typed HostedClient. Holds the token: never log or render it. */
    connection: HostedClientOptions;
  };
}

export interface StoreInputs {
  /** `local`, `remote` or empty (then env and divina.json decide). */
  store: string;
  serverUrl: string;
  org: string;
  project: string;
  /** From a secret. Empty when not supplied. */
  token: string;
  /** A short-lived token obtained from the configured server. */
  oidcToken?: string;
  promisesPath: string;
}

/** createStore(resolveConfig(...)), with the Action inputs as flags. Local PROMISES.md stays the default. */
export function openStore(inputs: StoreInputs, env: NodeJS.ProcessEnv, cwd: string): StoreHandle {
  const { config, store } = resolve(inputs, env, cwd);
  if (config.store === "local" || !(store instanceof RemoteStore)) return { store };
  return {
    store,
    remote: {
      project: `${config.remote.org}/${config.remote.project}`,
      fellBack: () => store.fellBack,
      connection: connection(config.remote),
    },
  };
}

/** The remote connection alone, for `mode: export-pr`. Throws when the configuration is local. */
export function resolveRemoteConnection(inputs: StoreInputs, env: NodeJS.ProcessEnv, cwd: string): HostedClientOptions {
  const { config } = resolve({ ...inputs, store: "remote" }, env, cwd);
  if (config.store !== "remote") throw new Error('mode "export-pr" needs a remote store.');
  return connection(config.remote);
}

function connection(remote: { url: string; org: string; project: string; token: string }): HostedClientOptions {
  return { url: remote.url, org: remote.org, project: remote.project, token: remote.token };
}

function resolve(inputs: StoreInputs, env: NodeJS.ProcessEnv, cwd: string) {
  if (inputs.store !== "" && inputs.store !== "local" && inputs.store !== "remote") {
    throw new Error('Input "store" must be "local" or "remote".');
  }
  const flags: StoreFlags = {
    store: inputs.store === "" ? undefined : inputs.store,
    file: inputs.promisesPath || undefined,
    remoteUrl: inputs.serverUrl || undefined,
    org: inputs.org || undefined,
    project: inputs.project || undefined,
  };
  // The token input feeds the default variable only; a token never selects the store.
  const token = inputs.oidcToken ?? inputs.token;
  const withToken = token ? { ...env, DIVINA_TOKEN: token } : env;
  const config = resolveConfig(withToken, cwd, flags);
  if (config.store === "remote" && inputs.oidcToken) config.remote.token = inputs.oidcToken;
  return { config, store: createStore(config) };
}
