import type { ConnectorKind } from "./api"

export const KIND_ORDER: ConnectorKind[] = ["documents", "accounts", "tickets"]
export const KIND_LABEL: Record<ConnectorKind, string> = {
  documents: "Documents",
  accounts: "Accounts",
  tickets: "Tickets",
}

export type StatusTone = "neutral" | "active" | "good" | "bad"
export interface StatusInfo {
  /** The word shown to people. Status is never conveyed by colour alone: the label and symbol always show. */
  label: string
  symbol: string
  tone: StatusTone
}

/** A connector's or run's status string (null = never synced). Unknown values are shown as they are. */
export function statusInfo(status: string | null | undefined): StatusInfo {
  switch (status) {
    case null:
    case undefined:
      return { label: "Never synced", symbol: "○", tone: "neutral" }
    case "running":
      return { label: "Running", symbol: "◔", tone: "active" }
    case "succeeded":
      return { label: "Succeeded", symbol: "✓", tone: "good" }
    case "failed":
      return { label: "Failed", symbol: "✕", tone: "bad" }
    default:
      return { label: status, symbol: "•", tone: "neutral" }
  }
}

const ERROR_TEXT: Record<string, string> = {
  auth_failed: "Credentials were rejected",
  rate_limited: "Source asked us to slow down",
  upstream_error: "The source had a problem or could not be reached",
  not_found: "The configured folder, space or database was not found, or is not shared with these credentials",
  invalid_response: "The source sent a reply we could not understand",
  aborted: "The request took too long and was stopped",
  invalid_config: "The saved configuration is not valid for this connector",
  unsupported_type: "This connector type is no longer available",
  connector_disabled: "The connector is disabled, so it cannot sync",
  connector_encryption_unavailable: "The server has no encryption key for credentials",
  credentials_unreadable: "Stored credentials cannot be opened. Replace them",
  connector_name_conflict: "Another connector in this project already has this name",
  connector_not_found: "This connector no longer exists",
}

/** Plain-words explanation of a connector error code. Unknown codes are shown as the code itself. */
export function explainErrorCode(code: string | null | undefined): string | null {
  if (!code) return null
  return ERROR_TEXT[code] ?? `Error code ${code}`
}

/** "2 min", "1 h 5 min", "45 s", or "running" with no end. */
export function formatDuration(startedAt: string, finishedAt: string | null): string {
  if (!finishedAt) return "still running"
  const ms = Date.parse(finishedAt) - Date.parse(startedAt)
  if (!Number.isFinite(ms) || ms < 0) return "unknown"
  const s = Math.round(ms / 1000)
  if (s < 1) return "<1 s"
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min${s % 60 ? ` ${s % 60} s` : ""}`
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`
}
