"use client"

import { useActionState } from "react"

import { createToken, type CreateState } from "../../actions"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { KIND_CHOICES, SCOPE_CHOICES } from "@/lib/token-form"

const field = "h-8 w-full rounded-lg border border-input bg-background px-2 text-sm dark:bg-input/30"

export function CreateTokenForm({ csrf, idempotencyKey, projects }: { csrf: string; idempotencyKey: string; projects: string[] }) {
  const [state, action, pending] = useActionState<CreateState, FormData>(createToken, {})
  return (
    <Card>
      <CardHeader>
        <CardTitle>New token</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {state.secret && state.item && (
          <div role="status" className="space-y-2 rounded-md border border-primary p-3 text-sm">
            <p className="font-medium">Copy this token now. It is shown once and cannot be retrieved later.</p>
            <input readOnly aria-label="New token secret" value={state.secret} onFocus={(e) => e.currentTarget.select()}
              className={`${field} font-mono text-xs`} />
            <p className="text-muted-foreground">
              Use it as <code className="font-mono text-xs">DIVINA_TOKEN</code> in your agent or CI secrets:
            </p>
            <pre className="overflow-x-auto rounded bg-muted p-2 font-mono text-xs">export DIVINA_TOKEN={state.secret}</pre>
          </div>
        )}
        {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
        <form action={action} className="grid gap-4 sm:grid-cols-2">
          <input type="hidden" name="csrf" value={csrf} />
          <input type="hidden" name="key" value={idempotencyKey} />
          <div className="space-y-1">
            <label htmlFor="name" className="text-sm font-medium">Name</label>
            <Input id="name" name="name" required maxLength={80} placeholder="ci-web" />
          </div>
          <div className="space-y-1">
            <label htmlFor="kind" className="text-sm font-medium">Kind</label>
            <select id="kind" name="kind" className={field} defaultValue="agent">
              {KIND_CHOICES.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label htmlFor="project" className="text-sm font-medium">Project</label>
            <select id="project" name="project" className={field} defaultValue={projects[0]}>
              {projects.map((p) => <option key={p} value={p}>{p}</option>)}
              <option value="">All projects</option>
            </select>
          </div>
          <div className="space-y-1">
            <label htmlFor="days" className="text-sm font-medium">Expires after (days)</label>
            <Input id="days" name="days" type="number" min={1} max={365} defaultValue={30} required />
          </div>
          <fieldset className="space-y-1 sm:col-span-2">
            <legend className="text-sm font-medium">Scopes</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {SCOPE_CHOICES.map((s) => (
                <label key={s} className="flex items-center gap-1.5 font-mono text-xs">
                  <input type="checkbox" name="scopes" value={s} defaultChecked={s === "promises:read"} />
                  {s}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="sm:col-span-2">
            <Button type="submit" disabled={pending}>{pending ? "Creating…" : "Create token"}</Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}
