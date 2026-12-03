import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const version = 1;
const context = (org: string, project: string) => Buffer.from(`divina-webhook-v${version}:${org}:${project}`);

export function webhookEncryptionKey(raw = process.env.DIVINA_WEBHOOK_ENCRYPTION_KEY): Buffer | undefined {
  if (raw === undefined) return;
  const key = Buffer.from(raw, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== raw) {
    throw new Error("DIVINA_WEBHOOK_ENCRYPTION_KEY must be a 32-byte base64url key");
  }
  return key;
}

export function sealWebhookSecret(key: Buffer, org: string, project: string, secret: Buffer): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(context(org, project));
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([Buffer.from([version]), nonce, cipher.getAuthTag(), ciphertext]);
}

export function openWebhookSecret(key: Buffer, org: string, project: string, stored: Buffer): Buffer | undefined {
  if (stored.length !== 61 || stored[0] !== version) return;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, stored.subarray(1, 13));
    decipher.setAAD(context(org, project));
    decipher.setAuthTag(stored.subarray(13, 29));
    return Buffer.concat([decipher.update(stored.subarray(29)), decipher.final()]);
  } catch {
    return;
  }
}
