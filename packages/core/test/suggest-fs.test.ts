import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { createFsRepoReader } from "../src/index.js";

it("reads bounded repository text and honors nested ignore rules", async () => {
  const root = await mkdtemp(join(tmpdir(), "divina-suggest-"));
  try {
    for (const [path, content] of Object.entries({
      ".gitignore": "*.log\n!keep.log\n/root-only\nblocked/\n!blocked/file\ngenerated/**\n!generated/keep\n",
      "src/.gitignore": "/temp\n!nested.log\ncache/**/generated?.ts\n",
      ".git/config": "metadata",
      "node_modules/pkg/index.js": "dependency",
      "packages/pkg/dist/main.js": "generated",
      "blocked/file": "ignored parent",
      "generated/keep": "unignored",
      "generated/drop": "ignored",
      "src/root-only": "nested valid",
      "root-only": "ignored",
      "src/temp": "ignored",
      "src/cache/generated1.ts": "ignored",
      "src/cache/deep/generated2.ts": "ignored",
      "src/other/temp": "nested valid",
      "src/nested.log": "unignored",
      "src/debug.log": "ignored",
      "keep.log": "unignored",
      "src/policy.ts": "policy",
      "huge.txt": "x".repeat(256),
      "binary": Buffer.from([0xff, 0, 0x41]),
    })) {
      const full = join(root, path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content);
    }
    await symlink(join(root, "src/policy.ts"), join(root, "link"));
    const reader = createFsRepoReader(root, { maxFileBytes: 128 });
    const paths = await reader.listFiles();
    expect(paths).toEqual([
      ".gitignore", "generated/keep", "keep.log", "src/.gitignore", "src/nested.log", "src/other/temp", "src/policy.ts",
      "src/root-only",
    ]);
    expect(await reader.readFile("src/policy.ts")).toBe("policy");
    expect(await reader.readFile("src/debug.log")).toBeUndefined();
    expect(await reader.readFile("../outside")).toBeUndefined();
    expect(await reader.readFile("link")).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
