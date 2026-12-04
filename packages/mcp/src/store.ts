import { relative } from "node:path";
import type { PromiseStore } from "@getdivina/core";
import { createStore, HostedClient, RemoteStore, resolveConfig } from "@getdivina/remote-store";

/**
 * Builds the store from flags-free settings (env + divina.json) and a short,
 * secret-free label saying which store serves results. Local is the default;
 * a token alone never selects the hosted store.
 */
export function openStore(env: NodeJS.ProcessEnv, cwd: string): { store: PromiseStore; source: () => string; hosted?: HostedClient } {
  const config = resolveConfig(env, cwd);
  const store = createStore(config);
  const source = () => {
    if (config.store === "local") return `local:${relative(cwd, config.local.path) || config.local.path}`;
    const label = `remote:${config.remote.org}/${config.remote.project}`;
    return store instanceof RemoteStore && store.fellBack ? `${label} (offline snapshot; server unreachable)` : label;
  };
  return { store, source, ...(config.store === "remote" ? { hosted: new HostedClient(config.remote) } : {}) };
}
