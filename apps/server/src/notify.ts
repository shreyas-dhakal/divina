import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import type { Pool, PoolClient } from "pg";
import { exposeApprovalImpact, type ApprovalImpactCounts } from "./approval-impact.js";
import { setTenant, transaction } from "./db.js";
import { openWebhookSecret } from "./webhook-secrets.js";

export type WebhookMessage = { id: string; target: string; secret: Buffer; payload: object };
export type DeliveryResult =
  | { result: "sent" | "http_error"; httpStatus: number }
  | { result: "rejected_target" | "transport_error"; httpStatus?: undefined };

export interface Notifier {
  send(message: WebhookMessage): Promise<DeliveryResult>;
}

export class MemoryNotifier implements Notifier {
  readonly deliveries: { id: string; target: string; payload: object }[] = [];

  constructor(private readonly response: DeliveryResult = { result: "sent", httpStatus: 204 }) {}

  async send({ id, target, payload }: WebhookMessage): Promise<DeliveryResult> {
    this.deliveries.push({ id, target, payload });
    return this.response;
  }
}

const blocked = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3], ["168.63.129.16", 32],
] as const) blocked.addSubnet(address, bits);
for (const [address, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  blocked.addSubnet(address, bits, "ipv6");
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

function publicAddress(address: string): boolean {
  if (isIP(address) === 4) return !blocked.check(address);
  return isIP(address) === 6 && !address.includes("%")
    && globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

function hostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

export function webhookTarget(value: string): URL | undefined {
  if (!/^https:\/\//i.test(value) || value.includes("\\") || /[\x00-\x20\x7f]/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return;
    const host = hostname(url).replace(/\.$/, "");
    if (isIP(host) ? !publicAddress(host) : !host.includes(".") || /(?:^|\.)(localhost|local|internal|home\.arpa)$/i.test(host)) return;
    return url;
  } catch {
    return;
  }
}

type Resolver = (host: string) => Promise<string[]>;
type Transport = (target: URL, address: string, body: Buffer, headers: Record<string, string>, signal: AbortSignal) => Promise<number>;
const resolveAddresses: Resolver = async (host) => (await lookup(host, { all: true })).map(({ address }) => address);
const sendHttps: Transport = (target, address, body, headers, signal) => new Promise((resolve, reject) => {
  const name = hostname(target);
  const req = request({
    method: "POST", hostname: address, port: target.port || 443, path: target.pathname + target.search,
    servername: isIP(name) ? undefined : name, rejectUnauthorized: true, headers: { ...headers, host: target.host },
    agent: false, signal,
  }, (response) => {
    resolve(response.statusCode ?? 0);
    response.destroy();
  });
  req.once("error", reject);
  req.end(body);
});

async function resolveBeforeTimeout(resolve: Resolver, host: string, signal: AbortSignal): Promise<string[]> {
  let aborted: () => void = () => {};
  try {
    return await Promise.race([resolve(host), new Promise<never>((_resolve, reject) => {
      aborted = () => reject(signal.reason);
      signal.addEventListener("abort", aborted, { once: true });
    })]);
  } finally {
    signal.removeEventListener("abort", aborted);
  }
}

export class WebhookNotifier implements Notifier {
  constructor(private readonly resolve: Resolver = resolveAddresses, private readonly transport: Transport = sendHttps) {}

  async send({ id, target, secret, payload }: WebhookMessage): Promise<DeliveryResult> {
    const url = webhookTarget(target);
    if (!url) return { result: "rejected_target" };
    const signal = AbortSignal.timeout(4_000);
    try {
      const host = hostname(url);
      const addresses = isIP(host) ? [host] : await resolveBeforeTimeout(this.resolve, host, signal);
      const address = addresses[0];
      if (!address || addresses.some((candidate) => !publicAddress(candidate))) return { result: "rejected_target" };
      const body = Buffer.from(JSON.stringify(payload));
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = createHmac("sha256", secret).update(`${timestamp}.${id}.`).update(body).digest("hex");
      const httpStatus = await this.transport(url, address, body, {
        "content-type": "application/json", "content-length": String(body.length),
        "x-divina-signature": `t=${timestamp},v1=${signature}`, "x-divina-delivery": id,
      }, signal);
      return { result: httpStatus >= 200 && httpStatus < 300 ? "sent" : "http_error", httpStatus };
    } catch {
      return { result: "transport_error" };
    }
  }
}

export function webhookRetryDelay(delivery: DeliveryResult, attempt: number): number | null {
  const transient = delivery.result === "transport_error"
    || (delivery.result === "http_error" && (delivery.httpStatus === 429 || delivery.httpStatus >= 500));
  return transient && attempt < 3 ? 5 * (2 ** (attempt - 1)) : null;
}

type Job = {
  id: string; kind: "requested" | "reminder" | "escalated" | "decided"; approval_id: string;
  webhook_url: string | null; secret: Buffer | null; attempt: number; project_id: string;
  status: string; pending: boolean; summary: string; slug: string; promise_slug: string | null;
  pr_url: string | null; impact_counts: ApprovalImpactCounts | null; outcome: string | null;
  impact_exposure: string; impact_count_floor: number;
  source_visible: boolean;
};

async function claimWebhook(client: PoolClient, orgId: string) {
  const { rows: [job] } = await client.query<Job>(`
    select j.id, j.kind, j.approval_id, a.project_id, r.webhook_url, s.secret, a.status, a.summary, a.pr_url, a.impact_counts,
      a.outcome, a.status = 'pending' and a.expires_at > statement_timestamp() as pending, o.slug,
      p.slug as promise_slug, project.impact_exposure, project.impact_count_floor,
      (promise_is_visible(a.org_id, a.promise_id, null)
        and finding_is_visible(a.org_id, a.finding_id, null)) as source_visible,
      1 + (select count(*)::int from approval_webhook_attempts h
        where h.org_id = j.org_id and h.job_id = j.id) as attempt
    from approval_webhook_jobs j
    join approvals a on a.org_id = j.org_id and a.id = j.approval_id
    join orgs o on o.id = j.org_id
    join promises p on p.org_id = a.org_id and p.id = a.promise_id
    join projects project on project.org_id = a.org_id and project.id = a.project_id
    left join project_owner_routes r on r.org_id = j.org_id and r.project_id = a.project_id and r.owner = j.route_owner
      and (j.kind = 'escalated' or r.group_id is not distinct from a.routed_group_id)
    left join approval_webhook_secrets s on s.org_id = j.org_id and s.project_id = a.project_id
    where j.org_id = $1 and j.state = 'queued' and j.due_at <= statement_timestamp()
    order by j.due_at, j.id limit 1 for update of j skip locked`, [orgId]);
  if (!job) return undefined;
  if (!job.source_visible || !job.webhook_url || !job.secret
    || (!job.pending && (job.kind === "reminder" || job.kind === "escalated"))) {
    await client.query("update approval_webhook_jobs set state = 'cancelled' where org_id = $1 and id = $2", [orgId, job.id]);
    return null;
  }
  // Use due_at as a recoverable lease. The exact database value fences stale workers.
  const { rows: [claim] } = await client.query<{ lease: string }>(`
    update approval_webhook_jobs set due_at = clock_timestamp() + interval '30 seconds'
    where org_id = $1 and id = $2 returning due_at::text as lease`, [orgId, job.id]);
  return { job, target: job.webhook_url, encrypted: job.secret, lease: claim!.lease };
}

export async function deliverNextWebhook(pool: Pool, orgId: string, notifier: Notifier, key: Buffer): Promise<boolean> {
  const claim = await transaction(pool, async (client) => {
    await setTenant(client, orgId);
    return claimWebhook(client, orgId);
  });
  if (claim === undefined) return false;
  if (claim === null) return true;
  const { job, target, encrypted, lease } = claim;
  const payload = {
    event: job.kind,
    approvalId: job.approval_id,
    promiseId: job.promise_slug,
    summary: job.summary.replace(/\s+/g, " ").trim(),
    prUrl: job.pr_url,
    impactCounts: exposeApprovalImpact(job.impact_counts, job.impact_exposure, job.impact_count_floor),
    decisionPath: `/v1/orgs/${job.slug}/approvals/${job.approval_id}`,
    ...(job.kind === "decided" ? { state: job.status, outcome: job.outcome } : {}),
  };
  const secret = openWebhookSecret(key, orgId, job.project_id, encrypted);
  const delivery: DeliveryResult = secret
    ? await notifier.send({ id: job.id, target, secret, payload })
    : { result: "transport_error" };
  const delay = webhookRetryDelay(delivery, job.attempt);
  const state = delay !== null ? "queued" : delivery.result === "sent" ? "sent" : "failed";
  await transaction(pool, async (client) => {
    await setTenant(client, orgId);
    const recorded = await client.query(`update approval_webhook_jobs set state = $3,
      due_at = case when $4::int is not null then clock_timestamp() + make_interval(secs => $4) else due_at end
      where org_id = $1 and id = $2 and state = 'queued' and due_at = $5::timestamptz`,
    [orgId, job.id, state, delay, lease]);
    if (recorded.rowCount) {
      await client.query(`insert into approval_webhook_attempts (org_id, job_id, attempt, result, http_status)
        values ($1, $2, $3, $4, $5)`, [orgId, job.id, job.attempt, delivery.result, delivery.httpStatus ?? null]);
    }
  });
  return true;
}
