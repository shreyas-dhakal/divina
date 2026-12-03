import { createHmac } from "node:crypto";
import { createServer, request } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { WebhookNotifier, webhookRetryDelay } from "../src/notify.js";

const message = { id: "delivery-id", target: "https://hooks.example.test/approval", secret: Buffer.alloc(32, 7),
  payload: { event: "requested", approvalId: "approval-id" } };

describe("approval webhooks", () => {
  it("signs the exact request body and uses the validated address", async () => {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      const header = req.headers["x-divina-signature"];
      const match = typeof header === "string" && /^t=(\d+),v1=([a-f0-9]{64})$/.exec(header);
      const timestamp = match ? match[1] : undefined;
      const signature = createHmac("sha256", message.secret).update(`${timestamp}.${message.id}.`).update(body).digest("hex");
      res.statusCode = timestamp !== undefined && Math.abs(Number(timestamp) - Date.now() / 1000) <= 300
        && header === `t=${timestamp},v1=${signature}`
        && req.headers["x-divina-delivery"] === message.id
        && body.toString() === JSON.stringify(message.payload) ? 204 : 400;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const notifier = new WebhookNotifier(async () => ["93.184.216.34"], (target, address, body, headers) => {
        expect(target.hostname).toBe("hooks.example.test");
        expect(address).toBe("93.184.216.34");
        return new Promise((resolve, reject) => {
          const req = request({ host: "127.0.0.1", port, path: target.pathname, headers, method: "POST" }, (res) => {
            res.resume();
            resolve(res.statusCode!);
          });
          req.on("error", reject).end(body);
        });
      });
      await expect(notifier.send(message)).resolves.toEqual({ result: "sent", httpStatus: 204 });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("blocks non-HTTPS, literal and resolved private targets, including mixed DNS answers", async () => {
    const transport = vi.fn();
    const notifier = new WebhookNotifier(async () => ["93.184.216.34", "::1"], transport);
    for (const target of ["http://hooks.example.test", "https://localhost", "https://127.1", "https://[::ffff:127.0.0.1]",
      "https://169.254.169.254", "https://100.100.100.200", "https://[fe80::1]", "https://[fd00:ec2::254]",
      "https://168.63.129.16", "https://hooks.example.test", "https://user:password@hooks.example.test"]) {
      await expect(notifier.send({ ...message, target })).resolves.toEqual({ result: "rejected_target" });
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it("schedules exponential retries for transient failures and rejects redirects", async () => {
    const notifier = new WebhookNotifier(async () => ["93.184.216.34"], async () => 302);
    const redirect = await notifier.send(message);
    expect(redirect).toEqual({ result: "http_error", httpStatus: 302 });
    expect(webhookRetryDelay(redirect, 1)).toBeNull();
    const unavailable = { result: "http_error", httpStatus: 503 } as const;
    expect(webhookRetryDelay(unavailable, 1)).toBe(5);
    expect(webhookRetryDelay(unavailable, 2)).toBe(10);
    expect(webhookRetryDelay(unavailable, 3)).toBeNull();
  });
});
