import { openWithContext, parseEncryptionKey, sealWithContext } from "../webhook-secrets.js";
import type { ConnectorCredentials } from "./types.js";

const version = 1;
const context = (org: string, project: string, connector: string) =>
  Buffer.from(`divina-connector-v${version}:${org}:${project}:${connector}`);

export function connectorEncryptionKey(raw = process.env.DIVINA_CONNECTOR_ENCRYPTION_KEY): Buffer | undefined {
  return parseEncryptionKey("DIVINA_CONNECTOR_ENCRYPTION_KEY", raw);
}

/** Seal credentials bound to org, project and connector id. */
export function sealCredentials(
  key: Buffer, org: string, project: string, connector: string, credentials: ConnectorCredentials,
): Buffer {
  const plain = Buffer.from(JSON.stringify({ token: credentials.token, ...(credentials.extra && { extra: credentials.extra }) }));
  return sealWithContext(key, context(org, project, connector), plain);
}

export function openCredentials(
  key: Buffer, org: string, project: string, connector: string, stored: Buffer,
): ConnectorCredentials | undefined {
  const plain = openWithContext(key, context(org, project, connector), stored);
  if (!plain) return;
  try {
    const parsed = JSON.parse(plain.toString()) as ConnectorCredentials;
    return typeof parsed.token === "string" ? parsed : undefined;
  } catch {
    return;
  }
}
