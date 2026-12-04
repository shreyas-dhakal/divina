import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { parsePromisesMarkdown } from "@getdivina/spec";

export const fixturePath = "/v1/orgs/acme/projects/web-app/promises";
export const fixtureToken = "dvn_fixture";

function problem(res: ServerResponse, status: number, code: string): void {
  res.writeHead(status, { "Content-Type": "application/problem+json" });
  res.end(JSON.stringify({ status, code }));
}

export async function startFixture(file: string) {
  const { promises, errors } = parsePromisesMarkdown(await readFile(file, "utf8"));
  if (errors.length) throw new Error(JSON.stringify(errors));
  const items = promises.map((promise) => ({
    ...promise,
    meta: { rev: 1, updatedAt: "2026-11-20T09:14:00Z", origin: "repo", sources: [] },
    futureField: true,
  }));
  const requests: { path: string; etag?: string; authorization?: string }[] = [];
  const state = { status: 200, format: 0, hang: false };
  const etag = (value: unknown) => '"' + createHash("sha256").update(JSON.stringify(value)).digest("hex") + '"';
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const incomingTag = req.headers["if-none-match"];
    requests.push({ path: url.pathname + url.search, etag: incomingTag, authorization: req.headers.authorization });
    if (state.hang) return;
    if (req.headers.authorization !== `Bearer ${fixtureToken}`) return problem(res, 401, "UNAUTHORIZED");
    if (state.status !== 200) return problem(res, state.status, `FIXTURE_${state.status}`);
    if (!url.pathname.startsWith(fixturePath + "/") && url.pathname !== fixturePath)
      return problem(res, 404, "PROJECT_NOT_FOUND");

    let body: unknown;
    let tag: string;
    if (url.pathname === fixturePath) {
      const cursor = url.searchParams.get("cursor");
      const after = cursor === null ? "" : Buffer.from(cursor, "base64url").toString("utf8");
      const ordered = [...items].sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
      const remaining = ordered.filter((item) => item.id > after);
      const page = remaining.slice(0, 2);
      body = {
        items: page,
        nextCursor: remaining.length > page.length
          ? Buffer.from(page[page.length - 1]!.id).toString("base64url") : null,
      };
      tag = etag(ordered);
    } else {
      const id = decodeURIComponent(url.pathname.slice(fixturePath.length + 1));
      body = items.find((item) => item.id === id);
      if (!body) return problem(res, 404, "PROMISE_NOT_FOUND");
      tag = etag(body);
    }
    res.writeHead(incomingTag === tag ? 304 : 200, {
      "Content-Type": "application/json",
      "ETag": tag,
      "Cache-Control": "private, max-age=0, must-revalidate",
      "X-Divina-Format": String(state.format),
    });
    res.end(incomingTag === tag ? undefined : JSON.stringify(body));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("Fixture server has no TCP address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    items,
    requests,
    state,
    close: () => new Promise<void>((resolve, reject) => {
      if (!server.listening) return resolve();
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
