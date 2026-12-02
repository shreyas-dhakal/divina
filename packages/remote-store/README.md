# @divina/remote-store

Read Divina promises through the same `PromiseStore` interface from a local file or a hosted project. Node.js 20 or later is required.

Run this example from a directory containing `PROMISES.md`, such as the repository's `examples/` directory.

```js
import { createStore, resolveConfig } from "@divina/remote-store";

const store = createStore(resolveConfig(process.env, process.cwd()));
console.log((await store.list()).map(({ id }) => id));
```

To select a hosted project, set `DIVINA_STORE=remote` or add a `divina.json` file to the repository root.

```json
{
  "store": "remote",
  "local": { "path": "PROMISES.md" },
  "remote": {
    "url": "https://divina.example.com",
    "org": "acme",
    "project": "web-app"
  }
}
```

Supply a token with `promises:read` in `DIVINA_TOKEN` or the environment variable named by `remote.tokenEnv`. A token alone leaves the store local. Settings resolve in order from flags, environment, `divina.json`, then defaults. `DIVINA_PROMISES` sets the local file path. `DIVINA_URL`, `DIVINA_ORG`, and `DIVINA_PROJECT` override the hosted connection settings.

The client revalidates the collection and item ETags on reads. For a network failure or timeout, the default `remote.onUnavailable: "snapshot"` warns and uses the last complete cached list, then the exported local file if there is no usable cache. The cache defaults to `~/.cache/divina`. Set `remote.onUnavailable` to `"fail"` to propagate the network error directly. Hosted write and decision methods are stubs.

In a Vitest suite, import `runStoreConformance` from `@divina/remote-store/conformance`. Pass a factory that returns a populated store for `"ready"` and one whose reads throw for `"unavailable"`.
