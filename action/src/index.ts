import { readFile } from "node:fs/promises";
import { getBooleanInput, getInput, info, setFailed, setOutput, setSecret, warning } from "@actions/core";
import { detect, parseUnifiedDiff } from "@divina/core";
import { createGitHubReview } from "./github.js";
import { reviewPullRequest } from "./review.js";
import { openStore } from "./store.js";

interface PullRequestEvent {
  number: number;
  pull_request?: { head?: { repo?: { full_name?: string } }; user?: { login?: string } };
  sender?: { login?: string };
}

async function main(): Promise<void> {
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") {
    info("Divina runs on pull_request events. Skipping.");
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
    allowReadOnlyComments: isFork || isDependabot,
  });
  const token = getInput("token");
  if (token) setSecret(token);
  const report = await reviewPullRequest({
    failOnEnforced: getBooleanInput("fail-on-enforced"),
    commentWhenClean: getBooleanInput("comment-when-clean"),
  }, {
    openStore: () => openStore({
      store: getInput("store"),
      serverUrl: getInput("server-url"),
      org: getInput("org"),
      project: getInput("project"),
      token,
      promisesPath: getInput("promises-path"),
    }, process.env, process.cwd()),
    detect,
    parseUnifiedDiff,
    getDiff: github.getDiff,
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
  if (report.shouldFail) {
    setFailed(`This pull request touches ${report.blockingCount} enforced blocking promise(s).`);
  }
}

main().catch((error: unknown) => {
  setFailed(error instanceof Error ? error.message : String(error));
});
