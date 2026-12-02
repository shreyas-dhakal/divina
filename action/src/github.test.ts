import { describe, expect, it, vi } from "vitest";
import { createGitHubReview } from "./github.js";
import { COMMENT_MARKER } from "./report.js";

const body = `${COMMENT_MARKER}\n## Divina promise review`;
const config = {
  apiUrl: "https://github.example/api/v3",
  repository: "acme/billing",
  pullNumber: 42,
  token: "test-token",
  allowReadOnlyComments: false,
};

describe("createGitHubReview", () => {
  it("requests the unified diff with the supplied token and API URL", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("diff --git a/a b/a"));
    expect(await createGitHubReview(config, fetcher).getDiff()).toBe("diff --git a/a b/a");
    expect(fetcher).toHaveBeenCalledWith(
      "https://github.example/api/v3/repos/acme/billing/pulls/42",
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: "application/vnd.github.diff",
          Authorization: "Bearer test-token",
        }),
      }),
    );
  });

  it("scans paginated comments and updates the marker instead of creating a duplicate", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([{ id: 1, body: `Example: ${body}` }], {
        headers: { link: '<https://github.example/page2>; rel="next"' },
      }))
      .mockResolvedValueOnce(Response.json([{ id: 7, body }]))
      .mockResolvedValueOnce(Response.json({}));

    await createGitHubReview(config, fetcher).upsertComment(body);

    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher).toHaveBeenNthCalledWith(2,
      "https://github.example/api/v3/repos/acme/billing/issues/42/comments?per_page=100&page=2",
      expect.objectContaining({ method: "GET" }),
    );
    expect(fetcher).toHaveBeenNthCalledWith(3,
      "https://github.example/api/v3/repos/acme/billing/issues/comments/7",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ body }) }),
    );
  });

  it("creates the comment when there is no marker", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([{ id: 1, body: "Unrelated comment" }]))
      .mockResolvedValueOnce(Response.json({}, { status: 201 }));

    await createGitHubReview(config, fetcher).upsertComment(body);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenLastCalledWith(
      "https://github.example/api/v3/repos/acme/billing/issues/42/comments",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ body }) }),
    );
  });

  it("leaves the review result usable when GitHub denies comment writes for a fork", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json({ message: "Resource not accessible by integration" }, { status: 403 }));

    await expect(createGitHubReview({ ...config, allowReadOnlyComments: true }, fetcher).upsertComment(body))
      .resolves.toBe(false);
  });

  it("surfaces unexpected GitHub errors", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 500 }));
    await expect(createGitHubReview(config, fetcher).getDiff()).rejects.toThrow("HTTP 500");
  });
});
