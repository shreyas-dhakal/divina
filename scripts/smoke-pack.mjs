import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = await realpath(fileURLToPath(new URL("..", import.meta.url)));
const packages = ["spec", "core", "remote-store", "mcp", "cli"];
const shebang = "#!/usr/bin/env node";
const bins = {
  cli: ["divina", "dist/index.js"],
  mcp: ["divina-mcp", "dist/bin.js"],
};
const promiseId = "refund-window-annual";
const promises = `# Promises

## ${promiseId}
- promise: Annual plans can be refunded within 30 days
- source: Example terms of service
- severity: review
- anchors:
  - files: src/refunds.ts
`;
const diff = `diff --git a/src/refunds.ts b/src/refunds.ts
--- a/src/refunds.ts
+++ b/src/refunds.ts
@@ -1 +1 @@
-const refundDays = 30;
+const refundDays = 14;
`;

function run(command, args, options) {
  return execFileSync(command, args, { encoding: "utf8", stdio: "inherit", ...options });
}

async function checkMcp(command, cwd, version) {
  const require = createRequire(join(cwd, "package.json"));
  const fromMcp = createRequire(require.resolve("@getdivina/mcp"));
  const { Client } = fromMcp("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = fromMcp("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "divina-pack-smoke", version });
  const transport = new StdioClientTransport({ command, cwd });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map(({ name }) => name).sort();
    assert.deepEqual(names, [
      "explain_promise",
      "list_promises",
      "promises_for_diff",
      "promises_for_files",
      "suggest_anchors",
    ]);
    console.log(`divina-mcp initialize + tools/list: ${names.join(", ")}`);
    // The server must report the version it was published as, not a placeholder.
    assert.equal(client.getServerVersion()?.version, version, "divina-mcp reports its package version");
    console.log(`divina-mcp reports version ${version}`);
  } finally {
    await client.close();
  }
}

const temp = await realpath(tmpdir());
const fromRoot = relative(root, temp);
assert.ok(fromRoot === ".." || fromRoot.startsWith(`..${sep}`), "Temporary directory must be outside the repo");
const scratch = await mkdtemp(join(temp, "divina-pack-"));
try {
  run("pnpm", ["build"], { cwd: root });
  const manifests = new Map();
  for (const name of packages) {
    const manifest = JSON.parse(await readFile(join(root, "packages", name, "package.json"), "utf8"));
    manifests.set(manifest.name, manifest);
  }

  const tarballs = [];
  for (const name of packages) {
    const cwd = join(root, "packages", name);
    const manifest = manifests.get(`@getdivina/${name}`);
    const { version } = manifest;
    if (bins[name]) {
      const [command, target] = bins[name];
      assert.equal(manifest.bin[command], target);
      const built = await readFile(join(cwd, target), "utf8");
      assert.equal(built.split("\n", 1)[0], shebang, `${command} built shebang`);
    }

    run("pnpm", ["pack", "--silent", "--pack-destination", scratch], { cwd });
    const tarball = join(scratch, `getdivina-${name}-${version}.tgz`);
    tarballs.push(tarball);
    const packed = JSON.parse(run("tar", ["-xOf", tarball, "package/package.json"], {
      stdio: ["ignore", "pipe", "inherit"],
    }));
    assert.equal(packed.name, manifest.name);
    assert.equal(packed.version, version);
    const rewritten = [];
    for (const [dependency, range] of Object.entries(manifest.dependencies ?? {})) {
      if (range !== "workspace:*") continue;
      const dependencyVersion = manifests.get(dependency).version;
      assert.equal(packed.dependencies?.[dependency], dependencyVersion, `${packed.name} dependency ${dependency}`);
      rewritten.push(`${dependency}@${dependencyVersion}`);
    }
    console.log(`Packed ${packed.name}@${version}${rewritten.length ? ` (${rewritten.join(", ")})` : ""}`);
  }

  await writeFile(join(scratch, "package.json"), JSON.stringify({ private: true }));
  run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", ...tarballs], { cwd: scratch });
  for (const [name, [command, target]] of Object.entries(bins)) {
    const installed = join(scratch, "node_modules", "@getdivina", name, target);
    const source = await readFile(installed, "utf8");
    assert.equal(source.split("\n", 1)[0], shebang, `${command} installed shebang`);
    await access(join(scratch, "node_modules", ".bin", command), constants.X_OK);
    await access(installed, constants.X_OK);
    console.log(`Verified ${command} shebang and installed executable`);
  }

  const divina = join(scratch, "node_modules", ".bin", "divina");
  const promisesFile = join(scratch, "PROMISES.md");
  assert.equal(run(divina, ["--version"], { cwd: scratch, stdio: ["ignore", "pipe", "inherit"] }).trim(), manifests.get("@getdivina/cli").version, "divina --version matches the package");
  const initOut = run(divina, ["init"], { cwd: scratch, stdio: ["ignore", "pipe", "inherit"] });
  assert.match(initOut, /npx -y @getdivina\/mcp/, "init hints work without a checkout");
  assert.doesNotMatch(initOut, /packages\/mcp\/README\.md/, "init does not point at repository paths");
  await rm(join(scratch, "PROMISES.md"), { force: true });
  run("npx", ["--no", "--offline", "divina", "init"], { cwd: scratch });
  await access(promisesFile);
  await writeFile(promisesFile, promises);
  run(divina, ["validate"], { cwd: scratch });
  const check = run(divina, ["check", "--diff", "-"], {
    cwd: scratch,
    stdio: ["pipe", "pipe", "inherit"],
    input: diff,
  });
  assert.match(check, new RegExp(`Touches 1 promise\\b[\\s\\S]*${promiseId}`));
  process.stdout.write(check);

  // The skill is bundled into the CLI package: it must be in the tarball and installable without a checkout.
  const skillDir = join(scratch, "skill-project");
  await mkdir(skillDir, { recursive: true });
  const installedSkill = run(divina, ["skill", "install", "--agent", "all"], { cwd: skillDir, stdio: ["ignore", "pipe", "inherit"] });
  for (const file of [".claude/skills/divina/SKILL.md", ".agents/skills/divina/SKILL.md", ".cursor/rules/divina.mdc"]) {
    const text = await readFile(join(skillDir, file), "utf8");
    assert.match(text, /promises_for_files/, `${file} carries the divina skill`);
  }
  assert.match(await readFile(join(skillDir, ".claude/skills/divina/SKILL.md"), "utf8"), /^---\nname: divina\n/, "Claude skill keeps its frontmatter");
  assert.match(await readFile(join(skillDir, ".cursor/rules/divina.mdc"), "utf8"), /^---\ndescription: .*\nalwaysApply: true\n---\n/, "Cursor rule has rule frontmatter");
  process.stdout.write(installedSkill);
  console.log("Verified divina skill install from the packed tarball");

  await checkMcp(join(scratch, "node_modules", ".bin", "divina-mcp"), scratch, manifests.get("@getdivina/mcp").version);
  console.log("Package smoke test passed.");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
