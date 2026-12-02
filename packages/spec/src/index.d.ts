/**
 * PROVISIONAL types. The real PROMISES.md format (field names, anchor syntax)
 * is deliberately deferred. Code outside this package should depend only on
 * these exported names so the format can change underneath them.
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
    /** Literal values or patterns that appear in code, e.g. "30" near "refund" */
    literals?: string[];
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
