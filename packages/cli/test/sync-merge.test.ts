import { parsePromisesMarkdown } from "@getdivina/spec";
import { expect, it } from "vitest";
import { mergeSyncMarkdown } from "../src/sync-merge.js";

const remote = `# Promises

## existing
<!-- divina:sync rev=2 base=bbbbbbbbbbbb -->
- promise: Server terms
- source: Contract
- severity: block
- enforce: true
- anchors:
  - files: server/**

## new
- promise: A new promise
- source: Contract
- severity: info
- anchors:
  - keys: new_flag
`;

function local(anchors: string) {
  return `## retired
- promise: A retired promise
- source: Terms
- severity: review

## \`existing\`
- promise: Local terms
- source: Terms
- severity: review
${anchors}`;
}

it("takes the server's records and business fields with the repo's full anchor block", () => {
  const merged = mergeSyncMarkdown(remote, local(`* anchors:
  <!-- a comment with a fake heading
## hidden
  -->
  * files: \`src/a,b.ts\`, src/local.ts
  * symbols: refund
  * literals: \`a, b\` near refund
  * headings: include
  * comments: include
  * confirmed: true
`));
  expect(merged).toContain("<!-- divina:sync rev=2 base=bbbbbbbbbbbb -->");
  expect(parsePromisesMarkdown(merged)).toEqual({ errors: [], promises: [
    { id: "existing", promise: "Server terms", source: "Contract", severity: "block", enforce: true,
      anchors: { files: ["src/a,b.ts", "src/local.ts"], symbols: ["refund"], literals: ["`a, b` near refund"],
        headings: "include", comments: "include", confirmed: true } },
    { id: "new", promise: "A new promise", source: "Contract", severity: "info", anchors: { keys: ["new_flag"] } },
  ] });
});

it("preserves a local anchor deletion and uses server anchors when there is no local promise", () => {
  const merged = mergeSyncMarkdown(remote, local(""));
  expect(parsePromisesMarkdown(merged).promises[0]?.anchors).toBeUndefined();
  expect(mergeSyncMarkdown(remote, "")).toBe(remote);
});

it("rejects invalid Markdown instead of dropping unreadable anchors", () => {
  expect(() => mergeSyncMarkdown(remote, "## invalid\n")).toThrow("PROMISES.md:1:");
});
