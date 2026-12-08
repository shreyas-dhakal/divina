import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const version = 1;
const context = (org: string, project: string) => Buffer.from(`divina-webhook-v${version}:${org}:${project}`);

/** Parse a 32-byte base64url key. Returns undefined when the variable is unset. */
export function parseEncryptionKey(name: string, raw: string | undefined): Buffer | undefined {
  if (raw === undefined) return;
  const key = Buffer.from(raw, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== raw) {
    throw new Error(`${name} must be a 32-byte base64url key`);
  }
  return key;
}

/** AES-256-GCM with a caller-supplied AAD. Layout: version | nonce(12) | tag(16) | ciphertext. */
export function sealWithContext(key: Buffer, aad: Buffer, plaintext: Buffer): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.from([version]), nonce, cipher.getAuthTag(), ciphertext]);
}

export function openWithContext(key: Buffer, aad: Buffer, stored: Buffer): Buffer | undefined {
  if (stored.length < 29 || stored[0] !== version) return;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, stored.subarray(1, 13));
    decipher.setAAD(aad);
    decipher.setAuthTag(stored.subarray(13, 29));
    return Buffer.concat([decipher.update(stored.subarray(29)), decipher.final()]);
  } catch {
    return;
  }
}

export function webhookEncryptionKey(raw = process.env.DIVINA_WEBHOOK_ENCRYPTION_KEY): Buffer | undefined {
  return parseEncryptionKey("DIVINA_WEBHOOK_ENCRYPTION_KEY", raw);
}

export function sealWebhookSecret(key: Buffer, org: string, project: string, secret: Buffer): Buffer {
  return sealWithContext(key, context(org, project), secret);
}

export function openWebhookSecret(key: Buffer, org: string, project: string, stored: Buffer): Buffer | undefined {
  if (stored.length !== 61) return;
  return openWithContext(key, context(org, project), stored);
}
