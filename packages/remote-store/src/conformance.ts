import type { PromiseStore } from "@getdivina/core";
import { validatePromiseRecord } from "@getdivina/spec";
import { describe, expect, it } from "vitest";

/**
 * Register shared Vitest assertions. The ready fixture must contain records in
 * stable order. The unavailable fixture must have no fallback and fail reads.
 */
export function runStoreConformance(
  name: string,
  makeStore: (mode: "ready" | "unavailable") => PromiseStore | Promise<PromiseStore>,
): void {
  describe(`${name} promise store conformance`, () => {
    it("lists validated, unique records in a stable order", async () => {
      const store = await makeStore("ready");
      const records = await store.list();
      expect(records.length).toBeGreaterThan(0);
      expect(new Set(records.map(({ id }) => id)).size).toBe(records.length);
      for (const record of records) expect(validatePromiseRecord(record)).toEqual(record);
      expect(await store.list()).toEqual(records);
    });

    it("gets the same records returned by list", async () => {
      const store = await makeStore("ready");
      for (const record of await store.list()) {
        expect(await store.get(record.id)).toEqual(record);
      }
    });

    it("returns undefined for an unknown id", async () => {
      const store = await makeStore("ready");
      const ids = new Set((await store.list()).map(({ id }) => id));
      let missingId = "divina-conformance-missing";
      while (ids.has(missingId)) missingId += "-missing";
      expect(await store.get(missingId)).toBeUndefined();
    });

    it("propagates errors from both operations", async () => {
      const store = await makeStore("unavailable");
      await expect(store.list()).rejects.toThrow();
      await expect(store.get("divina-conformance-missing")).rejects.toThrow();
    });
  });
}
