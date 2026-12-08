import confluence from "./confluence/index.js";
import freshdesk from "./freshdesk/index.js";
import googleDrive from "./google-drive/index.js";
import hubspot from "./hubspot/index.js";
import intercom from "./intercom/index.js";
import notion from "./notion/index.js";
import salesforce from "./salesforce/index.js";
import sharepoint from "./sharepoint/index.js";
import stripe from "./stripe/index.js";
import zendesk from "./zendesk/index.js";
import type { AnyConnector, ConnectorKind } from "./types.js";

const connectors: readonly AnyConnector[] = [
  confluence, freshdesk, googleDrive, hubspot, intercom, notion, salesforce, sharepoint, stripe, zendesk,
];
const byId: ReadonlyMap<string, AnyConnector> = new Map(connectors.map((connector) => [connector.id, connector]));

export function getConnector(id: string): AnyConnector | undefined {
  return byId.get(id);
}

export function listConnectorTypes(): Array<{ id: string; kind: ConnectorKind; displayName: string }> {
  return connectors.map(({ id, kind, displayName }) => ({ id, kind, displayName }))
    .sort((a, b) => a.id.localeCompare(b.id));
}
