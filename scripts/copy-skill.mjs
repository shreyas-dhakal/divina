#!/usr/bin/env node
// Copies skills/divina/SKILL.md (the single source of truth) into packages/cli/skill/ so the
// published @getdivina/cli carries it and `divina skill install` works without a checkout.
// Run from the cli build; the destination is git-ignored.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "skills", "divina", "SKILL.md");
const destination = join(root, "packages", "cli", "skill", "SKILL.md");

const text = readFileSync(source, "utf8");
if (!/^---\r?\nname: divina\r?\n/.test(text)) throw new Error(`${source} does not look like the divina skill (missing frontmatter)`);
mkdirSync(dirname(destination), { recursive: true });
copyFileSync(source, destination);
console.log(`bundled ${source.replace(`${root}/`, "")} -> ${destination.replace(`${root}/`, "")} (${text.length} bytes)`);
