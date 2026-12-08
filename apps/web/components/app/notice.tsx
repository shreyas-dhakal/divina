/** A one-line result banner for a form (success is a status, failure an alert). */
export function Notice({ kind, children }: { kind: "ok" | "error"; children: React.ReactNode }) {
  return (
    <p
      role={kind === "error" ? "alert" : "status"}
      className={`mb-4 rounded-md border px-3 py-2 text-sm ${kind === "error" ? "border-destructive text-destructive" : "bg-muted"}`}
    >
      {children}
    </p>
  )
}
