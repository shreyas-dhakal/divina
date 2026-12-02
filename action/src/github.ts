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
