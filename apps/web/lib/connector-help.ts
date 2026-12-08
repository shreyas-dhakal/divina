import type { ConnectorKind } from "./api"

/**
 * Per-connector guidance shown in the add and edit forms. One typed entry per connector id, taken
 * from apps/server/src/connectors/<id>/README.md. To add a connector, add its entry here: a test
 * fails when a connector exists on the server without one. Types the server knows but this map
 * does not still work through `FALLBACK_HELP`.
 */
export interface ExtraField {
  /** The key under `credentials.extra`. */
  key: string
  label: string
  hint: string
  /** Input type. Defaults to a plain text input; these values are still never prefilled. */
  type?: "text" | "email"
  required: boolean
}

export interface ConnectorHelp {
  kind: ConnectorKind
  /** One line: what it pulls. */
  summary: string
  /** What the main credential (`credentials.token`) is, and where to get it. */
  token: { label: string; hint: string }
  /** Additional secrets, sent as `credentials.extra`. */
  extra: ExtraField[]
  /** Permissions or scopes the credential needs. */
  permissions: string[]
  /** What each config key means. */
  configNotes: string[]
  /** Prefilled into the config textarea. */
  configExample: Record<string, unknown>
}

const email = (what: string): ExtraField => ({
  key: "email",
  label: "Account email",
  hint: `The email of the ${what} that owns the token. It is combined with the token for Basic authentication and is stored encrypted like the token.`,
  type: "email",
  required: true,
})

export const CONNECTOR_HELP: Record<string, ConnectorHelp> = {
  confluence: {
    kind: "documents",
    summary: "Pulls Confluence Cloud pages as documents.",
    token: { label: "Atlassian API token", hint: "Create it at id.atlassian.com under Security > API tokens." },
    extra: [email("Atlassian account")],
    permissions: [
      "The account needs View permission on the spaces to read.",
      "Scoped tokens need read:page:confluence, read:space:confluence and read:label:confluence.",
    ],
    configNotes: [
      "site (required): the subdomain, for example acme for acme.atlassian.net.",
      "spaceKey or spaceId: at most one. Leave both out to read every space the account can see.",
      "labels: keep only pages with at least one of these labels (up to 25).",
    ],
    configExample: { site: "acme", spaceKey: "LEGAL", labels: ["policy"] },
  },
  freshdesk: {
    kind: "tickets",
    summary: "Pulls Freshdesk tickets as advisory evidence.",
    token: { label: "Freshdesk API key", hint: "An agent's API key, from Profile settings. It sees the tickets that agent can see." },
    extra: [],
    permissions: ["Use an agent with read access to the tickets Divina should ingest."],
    configNotes: [
      "subdomain (required): the tenant name in https://<subdomain>.freshdesk.com.",
      "tags: exact, case-sensitive tag names. A ticket qualifies if any match. Leave out to include all. An empty list matches nothing.",
    ],
    configExample: { subdomain: "acme", tags: ["billing"] },
  },
  "google-drive": {
    kind: "documents",
    summary: "Pulls Google Docs, plain text and Markdown files from one Drive folder.",
    token: { label: "OAuth access token", hint: "A Google OAuth 2.0 access token. Access tokens expire, so use one your own tooling refreshes." },
    extra: [],
    permissions: ["Scope https://www.googleapis.com/auth/drive.readonly. The narrower drive.file scope cannot see files the app did not create."],
    configNotes: [
      "folderId (required): the Drive folder id from its URL.",
      "includeSubfolders: also read child folders. Default false.",
      "mimeTypes: any of application/vnd.google-apps.document, text/plain, text/markdown. Default all three. PDFs are not supported.",
    ],
    configExample: {
      folderId: "1AbCdEfGhIjKlMnOpQrSt",
      includeSubfolders: false,
      mimeTypes: ["application/vnd.google-apps.document", "text/markdown"],
    },
  },
  hubspot: {
    kind: "accounts",
    summary: "Pulls HubSpot companies into the account directory.",
    token: { label: "Private app access token", hint: "From a HubSpot private app (Settings > Integrations > Private apps)." },
    extra: [],
    permissions: ["Scope crm.objects.companies.read. Nothing else is needed."],
    configNotes: [
      "attributeMap: HubSpot company property name to a Divina attribute (plan, segment or region). Up to 20 entries, each attribute once.",
      "opaque: true (default) leaves out company names. Set false to keep the name as the display name.",
    ],
    configExample: { attributeMap: { industry: "segment", hs_country_region_code: "region" }, opaque: true },
  },
  intercom: {
    kind: "tickets",
    summary: "Pulls Intercom conversations as advisory tickets.",
    token: { label: "Intercom access token", hint: "An Intercom app access token. It sees the conversations of the teammate who installed it." },
    extra: [],
    permissions: ["Read conversations (read_conversations)."],
    configNotes: [
      "region (required): us, eu or au, matching where your Intercom workspace is hosted.",
      "tags: case-sensitive tag names. Leave out to include all conversations. An empty list includes none.",
    ],
    configExample: { region: "us", tags: ["billing"] },
  },
  notion: {
    kind: "documents",
    summary: "Pulls pages from a Notion database, or a root page and its child pages.",
    token: { label: "Integration token", hint: "From a Notion internal integration (notion.so/my-integrations)." },
    extra: [],
    permissions: [
      "The Read content capability, nothing else.",
      "Share the database or root page with the integration (Connections menu), or it will not be found.",
    ],
    configNotes: [
      "databaseId or rootPageId: exactly one, a Notion id (dashes optional).",
      "maxDepth: how many levels of nested blocks to read per page, 1 to 10. Default 3.",
    ],
    configExample: { databaseId: "00000000-0000-0000-0000-000000000000", maxDepth: 3 },
  },
  salesforce: {
    kind: "accounts",
    summary: "Pulls Salesforce records into the account directory.",
    token: { label: "OAuth access token", hint: "A Salesforce OAuth access token. Access tokens expire, so use one your own tooling refreshes." },
    extra: [],
    permissions: [
      "The api scope (Manage user data via APIs).",
      "The user needs API Enabled, and Read on the configured object, its fields and records.",
    ],
    configNotes: [
      "instanceHost (required): your My Domain host, for example example-team.my.salesforce.com.",
      "object: the object API name. Default Account.",
      "attributeMap: Salesforce field API name to a Divina attribute key. Map only fields needed for scope matching.",
      "opaque: true (default) leaves out names. Set false to keep Name as the display name.",
    ],
    configExample: {
      instanceHost: "example-team.my.salesforce.com",
      object: "Account",
      attributeMap: { Industry: "segment" },
      opaque: true,
    },
  },
  sharepoint: {
    kind: "documents",
    summary: "Pulls .txt, .md and .docx files from one SharePoint document library folder.",
    token: { label: "Microsoft Graph access token", hint: "A Microsoft Graph access token. Access tokens expire, so use one your own tooling refreshes." },
    extra: [],
    permissions: [
      "Delegated work or school account: Files.Read, and access to the library.",
      "Application token: Files.Read.All with administrator consent.",
    ],
    configNotes: [
      "siteId or driveId: exactly one. siteId looks like contoso.sharepoint.com,<site-collection-guid>,<site-guid> and selects the default library.",
      "folderPath: path inside the library, for example Legal/Policies. Leave out for the library root.",
      "extensions: any of .txt, .md, .docx. Default all three.",
    ],
    configExample: {
      siteId: "contoso.sharepoint.com,00000000-0000-0000-0000-000000000000,00000000-0000-0000-0000-000000000000",
      folderPath: "Legal/Policies",
      extensions: [".docx", ".md"],
    },
  },
  stripe: {
    kind: "accounts",
    summary: "Pulls Stripe customers into the account directory.",
    token: { label: "Restricted API key", hint: "Create a restricted key in the Stripe dashboard (Developers > API keys)." },
    extra: [],
    permissions: ["Read access to Customers and Subscriptions."],
    configNotes: [
      "opaque: true (default) leaves out customer names. Set false to keep the name as the display name.",
      "attributeMap: customer metadata keys, plan or price nicknames and price ids, mapped to Divina attribute keys.",
      "Map only business classification metadata and plan labels, not personal data.",
    ],
    configExample: { opaque: true, attributeMap: { market_segment: "segment", "Enterprise Annual": "plan" } },
  },
  zendesk: {
    kind: "tickets",
    summary: "Pulls Zendesk tickets as advisory evidence.",
    token: { label: "Zendesk API token", hint: "Admin Center > Apps and integrations > APIs > Zendesk API. Token access must be enabled." },
    extra: [email("agent or admin")],
    permissions: ["An agent or admin user. Incremental exports need an agent role."],
    configNotes: [
      "subdomain (required): just the subdomain, for example acme. Not a URL.",
      "tags: only tickets with at least one of these tags are kept.",
    ],
    configExample: { subdomain: "acme", tags: ["billing"] },
  },
}

/** Used for a connector type the server has but this map does not yet. */
export const FALLBACK_HELP: Omit<ConnectorHelp, "kind"> = {
  summary: "No guidance has been written for this connector yet.",
  token: { label: "Access token", hint: "The credential this connector uses. See its README on the server." },
  extra: [],
  permissions: [],
  configNotes: ["See the connector's README in apps/server/src/connectors for the config keys."],
  configExample: {},
}

export function helpFor(type: string, kind: ConnectorKind | null): ConnectorHelp {
  return CONNECTOR_HELP[type] ?? { ...FALLBACK_HELP, kind: kind ?? "documents" }
}
