import { check } from "k6";
import exec from "k6/execution";
import http from "k6/http";

const org = "http://server:8080/v1/orgs/load-test";
const project = `${org}/projects/demo`;
const promiseId = "synthetic-1";
const promiseCount = 12;
const rate = 4;
const seconds = 30;
const latencyBudgets = { sync: 500, promiseRead: 250, webhookEnqueue: 500, report: 500 };

export const options = {
  maxRedirects: 0,
  scenarios: {},
  thresholds: { dropped_iterations: ["count==0"] },
};

for (const [name, budget] of Object.entries(latencyBudgets)) {
  options.scenarios[name] = {
    executor: "constant-arrival-rate",
    exec: name,
    duration: `${seconds}s`,
    rate,
    timeUnit: "1s",
    preAllocatedVUs: 4,
    maxVUs: 8,
    gracefulStop: "5s",
  };
  const tag = `{scenario:${name}}`;
  options.thresholds[`http_req_duration${tag}`] = [`p(95)<${budget}`];
  options.thresholds[`http_req_failed${tag}`] = ["rate==0"];
  options.thresholds[`http_reqs${tag}`] = [`count>=${rate * seconds}`];
  options.thresholds[`checks${tag}`] = ["rate==1"];
}

function request(method, url, status, body, headers = {}, token = __ENV.LOAD_TOKEN) {
  return http.request(method, url, body, {
    headers: { Authorization: `Bearer ${token}`, ...headers },
    responseCallback: http.expectedStatuses(status),
    timeout: "5s",
  });
}

const json = { "Content-Type": "application/json" };

function expect(response, status, operation) {
  if (response.status !== status) {
    throw new Error(`${operation}: expected HTTP ${status}, got ${response.status || response.error_code}`);
  }
  return response;
}

export function setup() {
  for (let n = 1; n <= promiseCount; n++) {
    const record = {
      id: `synthetic-${n}`,
      promise: `Synthetic commitment ${n}`,
      source: "Synthetic terms",
      severity: "review",
      anchors: { files: [`src/synthetic-${n}.ts`] },
    };
    expect(request("POST", `${project}/promises`, 201, JSON.stringify(record), json), 201, "Publish promise");
  }
  const exported = expect(request("GET", `${project}/export`, 200, null,
    { Accept: "text/markdown" }), 200, "Export sync baseline");
  const baseHash = exported.headers["X-Divina-Base-Hash"];
  if (!baseHash) throw new Error("Export did not return a sync base hash");

  const routing = `${project}/approval-routing`;
  expect(request("PUT", `${routing}/webhook-secret`, 200,
    JSON.stringify({ secret: __ENV.LOAD_WEBHOOK_SECRET }), json, __ENV.LOAD_SESSION), 200, "Set webhook secret");
  expect(request("PUT", routing, 200,
    JSON.stringify({ owner: null, webhookUrl: "https://divina-load.invalid/webhook" }),
    json, __ENV.LOAD_SESSION), 200, "Configure webhook route");
  return { markdown: exported.body, baseHash };
}

function checkJson(response, status, predicate) {
  check(response, {
    "expected status and response": (res) => {
      if (res.status !== status) return false;
      try {
        return predicate(res.json());
      } catch {
        return false;
      }
    },
  });
}

export function sync({ markdown, baseHash }) {
  const res = request("POST", `${project}/sync/import`, 200, markdown, {
    "Content-Type": "text/markdown",
    "X-Divina-Base-Hash": baseHash,
  });
  checkJson(res, 200, (body) => body.baseHash === baseHash && body.status === "unchanged"
    && body.items.length === promiseCount && body.items.every((item) => item.status === "unchanged"));
}

export function promiseRead() {
  const res = request("GET", `${project}/promises`, 200, null);
  checkJson(res, 200, (body) => body.items.length === promiseCount
    && body.items.some((item) => item.id === promiseId));
}

export function webhookEnqueue() {
  const pull = exec.scenario.iterationInTest + 1;
  const body = {
    project: "demo",
    promiseId,
    summary: "Synthetic approval request",
    prUrl: `https://git.example.test/synthetic/demo/pull/${pull}`,
  };
  const res = request("POST", `${org}/approvals`, 202, JSON.stringify(body), json);
  checkJson(res, 202, (result) => Boolean(result.id) && result.state === "pending");
}

export function report() {
  const body = {
    repo: "synthetic/demo",
    prRef: `synthetic/demo#${exec.scenario.iterationInTest + 1}`,
    via: "action",
    severity: "review",
    matches: [{ promiseId, reasons: [] }],
  };
  const res = request("POST", `${project}/findings`, 201, JSON.stringify(body), json);
  checkJson(res, 201, (result) => Boolean(result.id) && result.prRef === body.prRef);
}
