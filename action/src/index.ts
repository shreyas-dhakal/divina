import { readFile } from "node:fs/promises";
import { getBooleanInput, getIDToken, getInput, info, setFailed, setOutput, setSecret, warning } from "@actions/core";
import { detect, parseUnifiedDiff } from "@getdivina/core";
import { HostedClient } from "@getdivina/remote-store";
import { exportPullRequest } from "./export-run.js";
import { unwaivedCount } from "./report.js";
import { createHostedContext, requiredReportFailure } from "./hosted.js";
import { createGitHubRepo, createGitHubReview } from "./github.js";
import { withGitHubOidc } from "./oidc.js";
import { reviewPullRequest } from "./review.js";
import { openStore, resolveRemoteConnection, type StoreInputs } from "./store.js";

interface PullRequestEvent {
  number: number;
  pull_request?: { head?: { repo?: { full_name?: string }; sha?: string }; user?: { login?: string } };
  sender?: { login?: string };
  repository?: { private?: boolean };
}

async function storeInputs(audience: string, forceRemote = false): Promise<StoreInputs> {
  const token = getInput("token");
  if (token) setSecret(token);
  return withGitHubOidc({
    store: forceRemote ? "remote" : getInput("store"),
    serverUrl: getInput("server-url"),
    org: getInput("org"),
    project: getInput("project"),
    token,
    promisesPath: getInput("promises-path"),
  }, audience, { getIDToken, setSecret, warning, fetcher: fetch });
}

async function exportMain(): Promise<void> {
  const event = process.env.GITHUB_EVENT_NAME;
  if (event !== "schedule" && event !== "workflow_dispatch") {
    info('mode "export-pr" runs on schedule or workflow_dispatch events. Skipping.');
    return;
  }
  const repository = process.env.GITHUB_REPOSITORY;
  const apiUrl = process.env.GITHUB_API_URL;
  if (!repository || !apiUrl) throw new Error("GitHub did not provide the repository environment.");
  const inputs = await storeInputs(getInput("oidc-audience"), true);
  const client = new HostedClient(resolveRemoteConnection(inputs, process.env, process.cwd()));
  const result = await exportPullRequest(getInput("promises-path") || "PROMISES.md", {
    exportPromises: () => client.exportPromises(),
    github: createGitHubRepo({ apiUrl, repository, token: getInput("github-token", { required: true }) }),
  });
  setOutput("export-status", result.status);
  if (result.status === "unchanged") info("PROMISES.md already matches the Divina server. No pull request needed.");
  else info(`Divina sync pull request ${result.status}: ${result.pullUrl}`);
}

async function main(): Promise<void> {
  const mode = getInput("mode") || "review";
  if (mode === "export-pr") return exportMain();
  if (mode !== "review") throw new Error('Input "mode" must be "review" or "export-pr".');
  const eventName = process.env.GITHUB_EVENT_NAME;
  const audience = getInput("oidc-audience");
  if (eventName !== "pull_request" && !(audience && eventName === "pull_request_target")) {
    info("Divina review runs on pull_request or OIDC-enabled pull_request_target events. Skipping.");
    return;
  }

  const eventPath = process.env.GITHUB_EVENT_PATH;
  const repository = process.env.GITHUB_REPOSITORY;
  const apiUrl = process.env.GITHUB_API_URL;
  if (!eventPath || !repository || !apiUrl) {
    throw new Error("GitHub did not provide the pull request environment.");
  }
  const event = JSON.parse(await readFile(eventPath, "utf8")) as PullRequestEvent;
  if (!event.pull_request || !Number.isSafeInteger(event.number) || event.number <= 0) {
    throw new Error("GitHub did not provide a pull request number.");
  }
  const headRepo = event.pull_request.head?.repo?.full_name;
  const isFork = headRepo !== undefined && headRepo.toLowerCase() !== repository.toLowerCase();
  const isDependabot = event.sender?.login === "dependabot[bot]" ||
    event.pull_request.user?.login === "dependabot[bot]";

  const github = createGitHubReview({
    apiUrl,
    repository,
    pullNumber: event.number,
    token: getInput("github-token", { required: true }),
    allowReadOnlyComments: eventName === "pull_request" && (isFork || isDependabot),
  });
  const inputs = await storeInputs(audience);
  const report = await reviewPullRequest({
    failOnEnforced: getBooleanInput("fail-on-enforced"),
    commentWhenClean: getBooleanInput("comment-when-clean"),
    hosted: {
      reportFindings: getBooleanInput("report-findings"),
      impact: getBooleanInput("impact"),
    },
  }, {
    openStore: () => openStore(inputs, process.env, process.cwd()),
    detect,
    parseUnifiedDiff,
    getDiff: github.getDiff,
    warn: warning,
    hostedContext: (connection) => {
      // The token may come from divina.json's tokenEnv rather than the input, so mask it here too.
      if (connection.token) setSecret(connection.token);
      return createHostedContext(connection, {
      repo: repository,
      pullNumber: event.number,
      headSha: event.pull_request?.head?.sha,
      // Unknown visibility counts as public: the safe side for account numbers.
      isPublicRepo: event.repository?.private !== true,
      publicImpactCounts: getBooleanInput("public-impact-counts"),
      });
    },
    async upsertComment(body) {
      if (!await github.upsertComment(body)) {
        warning("GitHub's read-only token could not publish the Divina comment.");
      }
    },
  });

  if (report.source?.offlineSnapshot) {
    warning(`The Divina server (project ${report.source.project}) was unreachable; this review used an offline snapshot of the promises and may be out of date.`);
  }
  setOutput("touched-count", report.touchedCount);
  setOutput("blocking-count", report.blockingCount);
  info(`Divina found ${report.touchedCount} touched promise(s), including ${report.blockingCount} enforced blocking promise(s).`);
  const reportFailure = requiredReportFailure(report, getBooleanInput("report-required"));
  if (reportFailure) setFailed(reportFailure);
  if (report.exceptions.size > 0) {
    info(`${report.exceptions.size} enforced promise(s) are waived by an approved exception for this pull request.`);
  }
  if (report.shouldFail) {
    setFailed(report.exceptions.size === 0
      ? `This pull request touches ${report.blockingCount} enforced blocking promise(s).`
      : `This pull request touches ${unwaivedCount(report)} enforced blocking promise(s) without an approved exception.`);
  }
}

main().catch((error: unknown) => {
  setFailed(error instanceof Error ? error.message : String(error));
});
