import { COMMENT_MARKER } from "./report.js";

interface GitHubReviewConfig {
  apiUrl: string;
  repository: string;
  pullNumber: number;
  token: string;
  allowReadOnlyComments: boolean;
}

interface IssueComment {
  id: number;
  body?: string | null;
}

const JSON_MEDIA_TYPE = "application/vnd.github+json";

export function createGitHubReview(config: GitHubReviewConfig, fetcher = fetch) {
  const repoUrl = `${config.apiUrl.replace(/\/$/, "")}/repos/${config.repository}`;
  const commentsPath = `/issues/${config.pullNumber}/comments`;

  async function request(path: string, method = "GET", accept = JSON_MEDIA_TYPE, body?: string) {
    return fetcher(repoUrl + path, {
      method,
      headers: {
        Accept: accept,
        Authorization: `Bearer ${config.token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body,
      signal: AbortSignal.timeout(60_000),
    });
  }

  function checkResponse(response: Response, operation: string): void {
    if (!response.ok) {
      throw new Error(`GitHub could not ${operation} (HTTP ${response.status}).`);
    }
  }

  return {
    async getDiff(): Promise<string> {
      const response = await request(`/pulls/${config.pullNumber}`, "GET", "application/vnd.github.diff");
      checkResponse(response, "read the pull request diff");
      return response.text();
    },

    async upsertComment(body: string): Promise<boolean> {
      let existing: IssueComment | undefined;
      for (let page = 1; ; page++) {
        const response = await request(`${commentsPath}?per_page=100&page=${page}`);
        checkResponse(response, "list pull request comments");
        const comments = await response.json() as IssueComment[];
        existing = comments.find((comment) => comment.body?.startsWith(`${COMMENT_MARKER}\n`));
        if (existing || !response.headers.get("link")?.includes('rel="next"')) {
          break;
        }
      }

      const path = existing ? `/issues/comments/${existing.id}` : commentsPath;
      const response = await request(path, existing ? "PATCH" : "POST", JSON_MEDIA_TYPE, JSON.stringify({ body }));
      if (response.status === 403 && config.allowReadOnlyComments) {
        const error = await response.text();
        if (error.includes("Resource not accessible by integration")) {
          return false;
        }
      }
      checkResponse(response, existing ? "update the Divina comment" : "create the Divina comment");
      return true;
    },
  };
}

export const SYNC_BRANCH = "divina/promises-sync";

interface Pull { number: number; html_url: string }

/**
 * Repository calls for `mode: export-pr`. Only the workflow's token and the GitHub API. It never writes to the
 * default branch: commits go to the sync branch, and the pull request is how the change lands.
 */
export function createGitHubRepo(config: { apiUrl: string; repository: string; token: string }, fetcher = fetch) {
  const repoUrl = `${config.apiUrl.replace(/\/$/, "")}/repos/${config.repository}`;
  const owner = config.repository.split("/")[0]!;

  async function call(path: string, method = "GET", body?: unknown): Promise<Response> {
    return fetcher(repoUrl + path, {
      method,
      headers: {
        Accept: JSON_MEDIA_TYPE,
        Authorization: `Bearer ${config.token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  }
  function ok(response: Response, operation: string): void {
    if (!response.ok) throw new Error(`GitHub could not ${operation} (HTTP ${response.status}).`);
  }
  const ref = (name: string) => name.split("/").map(encodeURIComponent).join("/");

  return {
    async defaultBranch(): Promise<{ name: string; sha: string }> {
      const repo = await call("");
      ok(repo, "read the repository");
      const name = ((await repo.json()) as { default_branch?: unknown }).default_branch;
      if (typeof name !== "string" || name === "") throw new Error("GitHub did not name the default branch.");
      const head = await call(`/git/ref/heads/${ref(name)}`);
      ok(head, "read the default branch");
      const sha = ((await head.json()) as { object?: { sha?: unknown } }).object?.sha;
      if (typeof sha !== "string") throw new Error("GitHub did not return the default branch commit.");
      return { name, sha };
    },

    /** File text and blob sha on a branch, or undefined if absent. */
    async readFile(path: string, branch: string): Promise<{ text: string; sha: string } | undefined> {
      const response = await call(`/contents/${ref(path)}?ref=${encodeURIComponent(branch)}`);
      if (response.status === 404) return undefined;
      ok(response, "read the promises file");
      const body = await response.json() as { content?: unknown; encoding?: unknown; sha?: unknown };
      if (typeof body.content !== "string" || body.encoding !== "base64" || typeof body.sha !== "string") {
        throw new Error("GitHub returned an unexpected promises file.");
      }
      return { text: Buffer.from(body.content, "base64").toString("utf8"), sha: body.sha };
    },

    /** Point the sync branch at `sha`, creating it if needed. Refuses to touch the default branch. */
    async resetBranch(branch: string, sha: string, defaultBranch: string): Promise<void> {
      if (branch === defaultBranch) throw new Error("Refusing to write to the default branch.");
      const existing = await call(`/git/ref/heads/${ref(branch)}`);
      if (existing.status === 404) {
        ok(await call("/git/refs", "POST", { ref: `refs/heads/${branch}`, sha }), "create the sync branch");
        return;
      }
      ok(existing, "read the sync branch");
      ok(await call(`/git/refs/heads/${ref(branch)}`, "PATCH", { sha, force: true }), "update the sync branch");
    },

    async commitFile(path: string, branch: string, text: string, message: string, sha?: string): Promise<void> {
      ok(await call(`/contents/${ref(path)}`, "PUT", {
        message, content: Buffer.from(text, "utf8").toString("base64"), branch, ...(sha ? { sha } : {}),
      }), "commit the promises file");
    },

    async findOpenPull(branch: string): Promise<Pull | undefined> {
      const response = await call(`/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=2`);
      ok(response, "list pull requests");
      const pulls = await response.json() as Pull[];
      return pulls[0];
    },

    async createPull(branch: string, base: string, title: string, body: string): Promise<Pull> {
      const response = await call("/pulls", "POST", { title, body, head: branch, base });
      ok(response, "open the sync pull request");
      return await response.json() as Pull;
    },

    async updatePull(number: number, title: string, body: string): Promise<void> {
      ok(await call(`/pulls/${number}`, "PATCH", { title, body }), "update the sync pull request");
    },
  };
}
