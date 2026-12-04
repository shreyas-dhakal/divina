#!/usr/bin/env node
// Stages (or dry-runs staging of) every public workspace package with `npm stage publish`.
//
// Why not `pnpm publish`: a "stage-only" npm token cannot publish directly, only stage a version
// that a maintainer then approves with 2FA. And why pack with pnpm first: npm does not rewrite
// pnpm's `workspace:*` dependency ranges, but `pnpm pack` does, so we stage the packed tarball.
//
// Usage: node scripts/stage-release.mjs [--dry-run] [--provenance]
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dryRun = process.argv.includes("--dry-run");
const provenance = process.argv.includes("--provenance");
const root = new URL("..", import.meta.url).pathname;

const dirs = readdirSync(join(root, "packages"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join("packages", d.name));
const packages = dirs
  .map((dir) => ({ dir, manifest: JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) }))
  .filter(({ manifest }) => manifest.private !== true && manifest.name);

// Dependencies first, so each package is staged after the ones it depends on.
const byName = new Map(packages.map((p) => [p.manifest.name, p]));
const ordered = [];
const seen = new Set();
const visit = (p) => {
  if (seen.has(p.manifest.name)) return;
  seen.add(p.manifest.name);
  for (const dep of Object.keys(p.manifest.dependencies ?? {})) if (byName.has(dep)) visit(byName.get(dep));
  ordered.push(p);
};
packages.forEach(visit);

const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const out = mkdtempSync(join(tmpdir(), "divina-stage-"));
console.log(`${dryRun ? "DRY RUN: " : ""}considering ${ordered.length} packages: ${ordered.map((p) => `${p.manifest.name}@${p.manifest.version}`).join(", ")}`);

/** True when this exact version is already live on the registry (public read, no credentials needed). */
function alreadyPublished(name, version) {
  try {
    const found = execFileSync("npm", ["view", `${name}@${version}`, "version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return found === version;
  } catch {
    return false; // npm view exits non-zero (E404) when the version does not exist
  }
}

const staged = [];
const skippedExisting = [];
for (const { dir, manifest } of ordered) {
  if (alreadyPublished(manifest.name, manifest.version)) {
    console.log(`\nskipping ${manifest.name}@${manifest.version}: already published`);
    skippedExisting.push(`${manifest.name}@${manifest.version}`);
    continue;
  }
  run("pnpm", ["pack", "--pack-destination", out], join(root, dir));
  const tarball = join(out, `${manifest.name.replace("@", "").replace("/", "-")}-${manifest.version}.tgz`);
  const packed = JSON.parse(execFileSync("tar", ["-xOf", tarball, "package/package.json"], { encoding: "utf8" }));
  const leftover = Object.entries({ ...packed.dependencies, ...packed.peerDependencies, ...packed.optionalDependencies }).filter(([, v]) => String(v).startsWith("workspace:"));
  if (leftover.length > 0) throw new Error(`${manifest.name}: tarball still has workspace ranges: ${leftover.map(([k, v]) => `${k}@${v}`).join(", ")}`);

  const args = ["stage", "publish", tarball, "--access", "public", "--tag", "latest"];
  if (provenance) args.push("--provenance");
  if (dryRun) args.push("--dry-run");
  console.log(`\n$ npm ${args.slice(0, 3).join(" ")} <tarball> ... (${manifest.name}@${manifest.version})`);
  const output = run("npm", args);
  process.stdout.write(output);
  staged.push(`${manifest.name}@${manifest.version}`);
}

console.log(`\n${dryRun ? "Dry run complete" : "Staged"}: ${staged.length > 0 ? staged.join(", ") : "(nothing new to stage)"}`);
if (skippedExisting.length > 0) console.log(`Already published, skipped: ${skippedExisting.join(", ")}`);
if (!dryRun && staged.length > 0) {
  console.log("Nothing is live yet. A maintainer must approve each staged version with 2FA:");
  console.log("  npmjs.com -> your profile -> Staged Packages -> Approve, or:  npm stage list  then  npm stage approve <stage-id>");
}
