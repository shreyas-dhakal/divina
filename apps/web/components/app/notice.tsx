/** A one-line result banner for a form (success is a status, failure an alert). */
export function Notice({ kind, children }: { kind: "ok" | "error"; children: React.ReactNode }) {
  return (
    <p
      role={kind === "error" ? "alert" : "status"}
      className={`mb-4 rounded-md border px-3.5 py-2.5 text-sm ${kind === "error" ? "border-destructive/30 bg-destructive/5 text-destructive" : "bg-muted text-foreground"}`}
    >
      {children}
    </p>
  )
}
