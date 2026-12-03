import type { PromiseStore } from "@divina/core";
import { createStore, RemoteStore, resolveConfig, type StoreFlags } from "@divina/remote-store";

/** A store plus, for the hosted store, what the report must say about where promises came from. */
export interface StoreHandle {
  store: PromiseStore;
  remote?: {
    /** e.g. `acme/web-app`. Never contains the server URL or the token. */
    project: string;
    /** Set when the last read used an offline snapshot because the server was unreachable. */
    fellBack(): string | undefined;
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
  promisesPath: string;
}

/** createStore(resolveConfig(...)), with the Action inputs as flags. Local PROMISES.md stays the default. */
export function openStore(inputs: StoreInputs, env: NodeJS.ProcessEnv, cwd: string): StoreHandle {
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
  const withToken = inputs.token ? { ...env, DIVINA_TOKEN: inputs.token } : env;
  const config = resolveConfig(withToken, cwd, flags);
  const store = createStore(config);
  if (config.store === "local" || !(store instanceof RemoteStore)) return { store };
  return {
    store,
    remote: { project: `${config.remote.org}/${config.remote.project}`, fellBack: () => store.fellBack },
  };
}
