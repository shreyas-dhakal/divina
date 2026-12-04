import { HostedClient, type FindingReason, type FindingRequest, type HostedClientOptions } from "@getdivina/remote-store";
import type { Finding, IO } from "./commands.js";

const repository = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const severityOrder = ["ok", "info", "review", "block"] as const;

function gitValue(io: IO, args: string[]): string | undefined {
  try {
    return io.git(args).trim() || undefined;
  } catch {
    // A detached or unborn HEAD and an unset origin are valid Git states.
  }
}

function repositoryName(io: IO): string {
  const env = io.env ?? process.env;
  if (env.GITHUB_REPOSITORY && repository.test(env.GITHUB_REPOSITORY)) return env.GITHUB_REPOSITORY;
  const origin = gitValue(io, ["remote", "get-url", "origin"]);
  if (origin) {
    const url = /^(?:https?|ssh|git):\/\//i.test(origin) && URL.canParse(origin) ? new URL(origin) : undefined;
    const path = url?.pathname ?? /^[^/:]+:(?!\/)(.+)$/.exec(origin)?.[1];
    const name = path?.replace(/\/+$/, "").replace(/\.git$/, "").split("/").slice(-2).join("/");
    if (name && repository.test(name)) return name;
  }
  throw new Error("Finding reports require an owner/name Git origin or GITHUB_REPOSITORY.");
}

function boundedText(text: string, maxBytes: number): string {
  let result = "";
  let remaining = maxBytes;
  for (const char of text.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029\uD800-\uDFFF]/gu, " ").trim()) {
    remaining -= Buffer.byteLength(char);
    if (remaining < 0) break;
    result += char;
  }
  return result;
}

export async function reportCheck(findings: Finding[], remote: HostedClientOptions, io: IO): Promise<void> {
  const repo = repositoryName(io);
  const ref = gitValue(io, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const headSha = gitValue(io, ["rev-parse", "--verify", "HEAD"]);
  const severity = findings.reduce<FindingRequest["severity"]>((highest, { promise }) =>
    severityOrder.indexOf(promise.severity) > severityOrder.indexOf(highest) ? promise.severity : highest, "ok");
  const matches = findings.map(({ match }) => ({ promiseId: match.promiseId, reasons: [] as FindingReason[] }));
  const request: FindingRequest = { repo, ref: ref && boundedText(ref, 256), headSha, severity, via: "cli", matches };
  // Reserve space for every promise ID. Add only metadata that fits in the finding body.
  let remaining = 65_536 - Buffer.byteLength(JSON.stringify(request));
  for (const [index, { match }] of findings.entries()) {
    const reasons = matches[index]!.reasons;
    const seen = new Set<string>();
    for (const { kind, path, anchor } of match.reasons) {
      if (reasons.length === 20) break;
      const reason = { kind, path: boundedText(path, 512), anchor: boundedText(anchor, 256) };
      if (!reason.path || !reason.anchor) continue;
      const encoded = JSON.stringify(reason);
      if (seen.has(encoded)) continue;
      seen.add(encoded);
      const size = Buffer.byteLength(encoded) + (reasons.length ? 1 : 0);
      if (size > remaining) continue;
      remaining -= size;
      reasons.push(reason);
    }
  }
  const result = await new HostedClient(remote).reportFinding(request);
  io.err(`divina: reported finding ${result.id}\n`);
}
