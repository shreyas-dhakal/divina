/**
 * Promise types and the PROMISES.md format (see docs/promises-format.md).
 * The format is v0: expect additive changes until it is declared stable.
 */

export type Severity = "block" | "review" | "info";

/** Ties a promise to code. All fields optional; any match makes the promise "touched". */
export interface Anchors {
  /** File globs, e.g. "src/billing/**" */
  files?: string[];
  /** Function/class/variable names */
  symbols?: string[];
  /** Config or feature-flag keys */
  keys?: string[];
  /**
   * Literal values that appear in code. Grammar: `<text> [near a|b] [in <glob>]`,
   * e.g. "30 near refund|window in src/billing/**". See parseLiteralAnchor.
   */
  literals?: string[];
  /** File globs excluded from all matching for this promise (tests, fixtures, ...) */
  ignore?: string[];
  /**
   * `"include"` lets `symbols`, `keys` and `literals` match whole-line comments
   * too. By default the detector ignores changed lines that are only a comment.
   * Use it when the comment text itself is contractual. `files` is unaffected.
   */
  comments?: "include";
  /**
   * `"include"` lets `symbols` also match the heading git prints after a hunk's
   * `@@` (usually the nearest preceding function), so a change inside a long
   * anchored function is caught when its declaration is outside the hunk.
   * Opt-in because the heading is the nearest preceding definition, not
   * necessarily the enclosing one, and neighbouring code then false-alarms.
   */
  headings?: "include";
  /** True once a human confirmed agent-proposed anchors */
  confirmed?: boolean;
}

export interface PromiseRecord {
  id: string;
  /** Plain-language statement of the promise */
  promise: string;
  /** Structured values, e.g. { refund_window_days: 30 } */
  value?: Record<string, string | number | boolean>;
  /** e.g. { plan: "annual" } */
  scope?: Record<string, string>;
  /** Clause, contract, call or ticket the promise comes from */
  source: string;
  severity: Severity;
  owner?: string;
  anchors?: Anchors;
  /** Opt-in: fail CI until acknowledged (only meaningful with severity "block") */
  enforce?: boolean;
}

export { parseLiteralAnchor, type LiteralAnchor } from "./literal.js";
export { validatePromiseRecord } from "./validate.js";
export { parsePromisesMarkdown, splitList, type ParseResult, type PromiseParseError } from "./parse.js";
export {
  globProblem, pathMatchable, MAX_GLOB_LENGTH, MAX_STARS_PER_SEGMENT, MAX_GLOBSTARS, MAX_GLOB_GROUPS, MAX_PATH_SEGMENT, MAX_PATH_LENGTH,
} from "./glob.js";
