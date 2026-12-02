import type { Diff, PromiseRecord } from "@divina/core";
import { describe, expect, it, vi } from "vitest";
import { reviewPullRequest } from "./review.js";

const promise: PromiseRecord = {
  id: "billing",
  promise: "Preserve monthly billing",
  source: "Customer terms",
  severity: "block",
  enforce: true,
};
const diff: Diff = { files: [{ path: "billing.ts", added: ["+1"], removed: [] }] };

function setup(touched = true) {
  const list = vi.fn(async () => [promise]);
  return {
    list,
    ports: {
      getDiff: vi.fn(async () => "patch"),
      upsertComment: vi.fn(async (_body: string) => {}),
      createLocalStore: vi.fn(() => ({ list, get: async () => promise })),
      parseUnifiedDiff: vi.fn(() => diff),
      detect: vi.fn(() => touched ? [{ promiseId: promise.id, reasons: [] }] : []),
    },
  };
}

describe("reviewPullRequest", () => {
  it("passes the configured policy path and API patch to core and publishes review results", async () => {
    const { ports, list } = setup();
    const report = await reviewPullRequest({
      promisesPath: "policies.json", failOnEnforced: true, commentWhenClean: false,
    }, ports);

    expect(ports.createLocalStore).toHaveBeenCalledWith("policies.json");
    expect(list).toHaveBeenCalledOnce();
    expect(ports.parseUnifiedDiff).toHaveBeenCalledWith("patch");
    expect(ports.detect).toHaveBeenCalledWith([promise], diff);
    expect(ports.upsertComment).toHaveBeenCalledWith(expect.stringContaining(promise.promise));
    expect(report).toMatchObject({ touchedCount: 1, blockingCount: 1, shouldFail: true });
  });

  it.each([true, false])("posts a clean result only when comment-when-clean is %s", async (commentWhenClean) => {
    const { ports } = setup(false);
    const report = await reviewPullRequest({
      promisesPath: "policies.json", failOnEnforced: true, commentWhenClean,
    }, ports);

    expect(report).toMatchObject({ touchedCount: 0, blockingCount: 0, shouldFail: false });
    if (commentWhenClean) {
      expect(ports.upsertComment).toHaveBeenCalledWith(expect.stringContaining("No promises were touched."));
    } else {
      expect(ports.upsertComment).not.toHaveBeenCalled();
    }
  });
});
