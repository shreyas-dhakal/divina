import { parsePromisesMarkdown, validatePromiseRecord, type Anchors, type PromiseRecord } from "@getdivina/spec";
import { isObject, mediaType } from "./hosted-http.js";

type Decoder<T> = (value: unknown) => T;
type Fields = Record<string, Decoder<unknown>>;
type Shape<F extends Fields> = {
  [K in keyof F as undefined extends ReturnType<F[K]> ? never : K]: ReturnType<F[K]>;
} & {
  [K in keyof F as undefined extends ReturnType<F[K]> ? K : never]?: Exclude<ReturnType<F[K]>, undefined>;
};

function invalid(): never {
  throw new Error("Invalid response");
}

function checked<T>(test: (value: unknown) => value is T): Decoder<T> {
  return (value) => test(value) ? value : invalid();
}

const string = checked((value): value is string => typeof value === "string");
const boolean = checked((value): value is boolean => typeof value === "boolean");
const object = checked(isObject);
const count = checked((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
const positive = checked((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0);
const datetime = checked((value): value is string => typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3,6}Z$/.test(value) && Number.isFinite(Date.parse(value)));
const hash = checked((value): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value));
const uuid = checked((value): value is string => typeof value === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value));
const scalar = checked((value): value is string | number | boolean => typeof value === "string" ||
  typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)));
const choice = <const T extends string | number>(...values: T[]) =>
  checked((value): value is T => values.some((option) => value === option));
const nullable = <T>(decode: Decoder<T>): Decoder<T | null> => (value) => value === null ? null : decode(value);
const optional = <T>(decode: Decoder<T>): Decoder<T | undefined> => (value) => value === undefined ? undefined : decode(value);
const array = <T>(decode: Decoder<T>): Decoder<T[]> => (value) => Array.isArray(value) ? value.map(decode) : invalid();
const dictionary = <T>(decode: Decoder<T>): Decoder<Record<string, T>> =>
  (value) => Object.fromEntries(Object.entries(object(value)).map(([key, entry]) => [key, decode(entry)]));

// Each declared field is decoded before constructing the public shape. Extra
// properties stay at the wire boundary, including on nested count objects.
const shape = <F extends Fields>(fields: F): Decoder<Shape<F>> => (value) => {
  const source = object(value);
  const result = Object.fromEntries(Object.entries(fields).flatMap(([key, decode]) => {
    const field = decode(Object.hasOwn(source, key) ? source[key] : undefined);
    return field === undefined ? [] : [[key, field]];
  }));
  return result as Shape<F>;
};

export const page = <T>(item: Decoder<T>) => shape({ items: array(item), nextCursor: nullable(string) });
export interface HostedPage<T> {
  items: T[];
  nextCursor: string | null;
}

export const severity = choice("info", "review", "block");
const promiseFields = {
  promise: string, value: dictionary(scalar), scope: dictionary(string), source: string,
  severity, enforce: boolean, owner: string,
};
export const decodeProposedChange = shape({
  promise: optional(string), value: optional(nullable(promiseFields.value)), scope: optional(nullable(promiseFields.scope)),
  severity: optional(severity), enforce: optional(nullable(boolean)), owner: optional(nullable(string)),
});
export type ProposedChange = ReturnType<typeof decodeProposedChange>;

export const decodeAnchors: Decoder<Anchors> = shape({
  files: optional(array(string)), symbols: optional(array(string)), keys: optional(array(string)),
  literals: optional(array(string)), ignore: optional(array(string)), confirmed: optional(boolean),
});

export function decodeHostedPromise(value: unknown): HostedPromise {
  const fields = shape({
    id: string, promise: string, source: string, severity, anchors: optional(decodeAnchors),
    value: optional(promiseFields.value), scope: optional(promiseFields.scope),
    enforce: optional(boolean), owner: optional(string),
    meta: shape({ rev: positive, updatedAt: datetime, origin: choice("web", "repo", "import", "api"),
      sources: array(shape({ documentId: uuid, locator: string })) }),
  })(value);
  const { meta, ...record } = fields;
  return { ...validatePromiseRecord(record), meta };
}

export type HostedPromise = PromiseRecord & {
  meta: { rev: number; updatedAt: string; origin: "web" | "repo" | "import" | "api";
    sources: { documentId: string; locator: string }[] };
};
export type HostedPromiseDetail = HostedPromise & { anchorRevision: number };

const publicCount: Decoder<number | `<${number}`> = (value) =>
  typeof value === "string" && /^<[1-9][0-9]{0,9}$/.test(value) ? value as `<${number}` : count(value);

const counts = shape({
  mode: choice("counts"),
  promises: array(shape({
    id: string, accounts: shape({ inScope: publicCount }), conflicting: shape({ count: publicCount }), warnings: array(string),
  })),
});
const link = shape({ mode: choice("link-only"),
  url: checked((value): value is string => typeof value === "string" && /^\/v1\/orgs\/[a-z0-9-]+\/impact\?promises=[a-z0-9.,_%-]+$/.test(value)),
});
export const decodeCounts = counts;
export type ImpactCounts = ReturnType<typeof counts>;
export type Impact = ImpactCounts | ReturnType<typeof link>;
export const decodeImpact: Decoder<Impact> = (value) => object(value).mode === "counts" ? counts(value) : link(value);

const findingSeverity = choice("ok", "info", "review", "block");
const findingVia = choice("action", "agent", "cli");
const reasonFields = { kind: choice("file", "symbol", "key", "literal"), path: string, anchor: string };
const decodeReason = shape({ ...reasonFields, excerpt: optional(string) });
export type FindingReason = Omit<ReturnType<typeof decodeReason>, "excerpt">;
export type FindingSeverity = ReturnType<typeof findingSeverity>;
export type FindingVia = ReturnType<typeof findingVia>;
const approvalState = choice("pending", "approved", "rejected", "withdrawn", "expired");
export const decodeFinding = shape({
  id: uuid, repo: nullable(string), prRef: nullable(string), headSha: nullable(string), ref: nullable(string),
  via: findingVia, severity: findingSeverity, verdict: nullable(string), reportedBy: string, createdAt: datetime,
  matches: array(shape({ promiseId: string, promiseRev: positive, reasons: array(decodeReason) })),
  approvalState: array(shape({ id: uuid, status: approvalState })), impact: optional(nullable(decodeImpact)),
});
export type Finding = ReturnType<typeof decodeFinding>;

const importStatus = choice("unknown", "updated", "unchanged", "conflict");
const changes = <T>(decode: Decoder<T>) =>
  optional(shape({ server: nullable(decode), repo: nullable(decode) }));
const unknownItem = shape({ id: string, status: choice("unknown") });
const revisionItem = shape({ id: string, status: choice("unchanged", "updated"), anchorRevision: positive });
const conflictItem = shape({
  id: string, status: choice("conflict"), anchorRevision: positive, anchorsUpdated: boolean, approvalId: uuid,
  fields: shape({
    promise: changes(string), source: changes(string), value: changes(promiseFields.value),
    scope: changes(promiseFields.scope), severity: changes(severity), enforce: changes(boolean), owner: changes(string),
  }),
});
export type SyncImportItem = ReturnType<typeof unknownItem | typeof revisionItem | typeof conflictItem>;
const decodeImportItem: Decoder<SyncImportItem> = (value) => {
  switch (object(value).status) {
    case "unknown": return unknownItem(value);
    case "conflict": return conflictItem(value);
    default: return revisionItem(value);
  }
};
export const decodeSyncImport = shape({
  status: importStatus, baseHash: hash, stale: boolean, changedOnServer: array(string), items: array(decodeImportItem),
});
export type SyncImportResult = ReturnType<typeof decodeSyncImport>;

export const decodeAnchorUpdate = shape({ id: string, anchors: nullable(decodeAnchors), revision: positive });
export type AnchorUpdate = ReturnType<typeof decodeAnchorUpdate>;
export const decodeAccountImport = shape({ imported: count });
export type AccountImport = ReturnType<typeof decodeAccountImport>;

// A kind this client does not know yet (a future server) must not crash decoding: keep it as "unknown".
const decisionKind: Decoder<"promise_change" | "exception" | "repo_edit" | "unknown"> = (value) =>
  value === "promise_change" || value === "exception" || value === "repo_edit" ? value : (string(value), "unknown");
const outcome = choice("approve", "reject", "exception");
const role = choice("admin", "approver");
const statusFields = {
  id: uuid, state: approvalState, routedRole: role, decision: nullable(outcome),
  deciderRole: nullable(role), decidedAt: nullable(datetime), exceptionExpiresAt: nullable(datetime),
  exceptionActive: boolean,
};
export const decodeDecisionStatus = shape(statusFields);
export type DecisionStatus = ReturnType<typeof decodeDecisionStatus>;
export type ApprovalState = ReturnType<typeof approvalState>;

const votes = choice(1, 2);
const detailFields = {
  ...statusFields, project: string, promiseId: string, promiseRevision: positive, prUrl: nullable(string), kind: decisionKind,
  summary: string, sourceCitation: nullable(string), groupId: nullable(uuid), requiredDecisions: votes,
  expiresAt: datetime, requestedAt: datetime, proposedChange: nullable(decodeProposedChange),
  impactCounts: nullable(shape({ inScope: publicCount, withContractTerms: publicCount, withCommitments: publicCount })),
};
export const decodeApproval = shape(detailFields);
export const decodeDecisionDetail = shape({
  ...detailFields, decisions: array(shape({
    decision: outcome, note: string, source: nullable(string), deciderRole: role,
    decidedAt: datetime, exceptionExpiresAt: nullable(datetime),
  })),
});
export type Approval = ReturnType<typeof decodeApproval>;
export type DecisionDetail = ReturnType<typeof decodeDecisionDetail>;

export const decodeExceptions = shape({
  items: array((value) => {
    const entry = object(value);
    if (entry.active === true) {
      return shape({ promiseId: string, active: checked((v): v is true => v === true), approvalId: uuid, expiresAt: datetime, deciderRole: role })(value);
    }
    return shape({ promiseId: string, active: checked((v): v is false => v === false) })(value);
  }),
});
export type ActiveException = { promiseId: string; active: true; approvalId: string; expiresAt: string; deciderRole: "admin" | "approver" };
export type InactiveException = { promiseId: string; active: false };
export type ExceptionLookup = { items: (ActiveException | InactiveException)[] };

const owner = nullable(string);
const decodeRouting = shape({ owner, groupId: nullable(uuid), requiredDecisions: votes, webhookUrl: nullable(string) });
export const decodeRoutingList = shape({ items: array(decodeRouting) });
export { decodeRouting };
export type ApprovalRouting = ReturnType<typeof decodeRouting>;
export const decodeRemovedRoute = shape({ owner });
export type RemovedApprovalRoute = ReturnType<typeof decodeRemovedRoute>;
export const decodeConfigured = shape({ configured: checked((value): value is true => value === true) });
export type WebhookConfigured = ReturnType<typeof decodeConfigured>;
export const decodeAuditVerification = shape({ valid: boolean });
export type AuditVerification = ReturnType<typeof decodeAuditVerification>;
const auditEvent = shape({
  seq: checked((value): value is string => typeof value === "string" && /^[1-9]\d*$/.test(value)),
  orgId: uuid, at: datetime, actorKind: choice("user", "token", "system"), actorId: string,
  action: string, subjectKind: string, subjectId: string, data: object, prevHash: nullable(hash), hash, canonical: string,
});
export type AuditEvent = ReturnType<typeof auditEvent>;

export function decodeAudit(text: string, headers: Headers): AuditEvent[] {
  if (mediaType(headers) !== "application/x-ndjson") invalid();
  return text === "" ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/).map((line) => auditEvent(JSON.parse(line)));
}

export function decodeMarkdown(text: string, headers: Headers): string {
  if (mediaType(headers) !== "text/markdown" || !text.startsWith("# Promises") || parsePromisesMarkdown(text).errors.length) invalid();
  return text;
}
