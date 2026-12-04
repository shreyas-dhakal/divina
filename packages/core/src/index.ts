import type { PromiseRecord } from "@getdivina/spec";

export type { PromiseRecord } from "@getdivina/spec";

/**
 * FROZEN CONTRACT. mcp, cli and action code against these names.
 * Implementations live in core; do not change signatures without coordinating.
 */

/** Source of promises. Local: PROMISES.md. Later: hosted server. */
export interface PromiseStore {
  list(): Promise<PromiseRecord[]>;
  get(id: string): Promise<PromiseRecord | undefined>;
}

export interface DiffFile {
  path: string;
  /** Lines added by the change (no leading "+") */
  added: string[];
  /** Lines removed by the change (no leading "-") */
  removed: string[];
  /**
   * ADDITIVE (optional): the same lines grouped by hunk and by contiguous
   * change block, as `parseUnifiedDiff` saw them. Absent on hand-built diffs,
   * in which case `detect` cannot pair lines and treats every line as changed.
   */
  hunks?: DiffHunk[];
  /**
   * ADDITIVE (optional): the text after the closing `@@` of each hunk header
   * (git's guess at the enclosing function or section), in order, for hunks
   * that have one. Absent when no hunk had a heading.
   */
  hunkHeadings?: string[];
}

/** A run of removed/added lines not interrupted by unchanged context. */
export interface DiffChangeBlock {
  removed: string[];
  added: string[];
}

export interface DiffHunk {
  /** Text after the closing `@@` of the hunk header, if any. */
  heading?: string;
  blocks: DiffChangeBlock[];
}

export interface Diff {
  files: DiffFile[];
}

export type MatchReasonKind = "file" | "symbol" | "key" | "literal";

export interface MatchReason {
  kind: MatchReasonKind;
  /** The anchor that matched */
  anchor: string;
  path: string;
  /** The changed line that matched, if applicable. For `via: "hunk-heading"` it is the hunk heading. */
  line?: string;
  /**
   * ADDITIVE (optional): set to "hunk-heading" when a symbol anchor matched the
   * heading of a hunk that contains changes, not a changed line itself.
   */
  via?: "hunk-heading";
}

export interface Match {
  promiseId: string;
  reasons: MatchReason[];
}

/** Deterministic, no LLM: which promises does this diff touch, and why. */
export type Detect = (promises: PromiseRecord[], diff: Diff) => Match[];

/** Promises relevant to files about to be edited (before the change exists). */
export type PromisesForFiles = (promises: PromiseRecord[], paths: string[]) => Match[];

/** Parse a unified diff (git diff output) into a Diff. */
export type ParseUnifiedDiff = (patch: string) => Diff;

export { detect, promisesForFiles } from "./detect.js";
export { parseUnifiedDiff } from "./diff.js";
export {
  suggestAnchors,
  type AnchorEvidence,
  type AnchorSuggestion,
  type RepoReader,
  type SuggestAnchorsOptions,
} from "./suggest.js";
export { createFsRepoReader, type FsRepoReaderOptions } from "./suggest-fs.js";
export {
  LocalStore,
  createLocalStore,
  readPromisesFile,
  validatePromiseRecord,
  DEFAULT_PROMISES_PATH,
  type PromisesFile,
} from "./local-store.js";
