import type { ActionProblem } from "@/app/connector-actions"

/** The server's message verbatim (credentials already scrubbed), its code, and what to do about a missing key. */
export function ProblemText({ problem }: { problem: ActionProblem }) {
  return (
    <div role="alert" className="space-y-1 rounded-md border border-destructive/30 bg-destructive/5 px-3.5 py-3 text-sm">
      <p>{problem.message}</p>
      {(problem.code || problem.status) && (
        <p className="font-mono text-xs text-muted-foreground">
          {problem.status ? `HTTP ${problem.status}` : ""}
          {problem.status && problem.code ? " · " : ""}
          {problem.code ?? ""}
        </p>
      )}
      {problem.code === "connector_encryption_unavailable" && <EncryptionKeyHelp />}
      {problem.status === 403 && <p>This needs an admin token. Sign out and sign in with one.</p>}
    </div>
  )
}

export function EncryptionKeyHelp() {
  return (
    <p>
      The server has no key to encrypt connector credentials. Set <code className="font-mono text-xs">DIVINA_CONNECTOR_ENCRYPTION_KEY</code>{" "}
      on the Divina server to a stable 32-byte base64url key, restart it, then try again. Without it you can still list, rename,
      enable, disable and delete connectors, but not add one, replace credentials, or check a connection.
    </p>
  )
}
