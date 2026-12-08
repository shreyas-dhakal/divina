import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import type { Problem } from "@/lib/catalogue"

/** A problem-details message from the server (or a local failure), announced to screen readers. */
export function ProblemCard({ problem, children }: { problem: Problem; children?: React.ReactNode }) {
  return (
    <Card role="alert" className="border-destructive/30 bg-destructive/5">
      <CardHeader>
        <CardTitle>{problem.title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p>{problem.detail}</p>
        {(problem.code || problem.status) && (
          <p className="font-mono text-xs text-muted-foreground">
            {problem.status ? `HTTP ${problem.status}` : ""}
            {problem.status && problem.code ? " · " : ""}
            {problem.code ?? ""}
          </p>
        )}
        {children}
      </CardContent>
    </Card>
  )
}
