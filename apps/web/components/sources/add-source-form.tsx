"use client"

import { useActionState } from "react"

import { addSource, type AddSourceState } from "@/app/sources/actions"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { SENSITIVITIES, SOURCE_KINDS } from "@/lib/sources"

const field = "h-8 w-full rounded-lg border border-input bg-background px-2 text-sm dark:bg-input/30"

export function AddSourceForm({ csrf, idempotencyKey }: { csrf: string; idempotencyKey: string }) {
  const [state, action, pending] = useActionState<AddSourceState, FormData>(addSource, {})
  return (
    <Card>
      <CardHeader>
        <CardTitle>Connect a source</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {state.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
        <form action={action} className="grid gap-4 sm:grid-cols-2">
          <input type="hidden" name="csrf" value={csrf} />
          <input type="hidden" name="key" value={idempotencyKey} />
          <div className="space-y-1">
            <label htmlFor="title" className="text-sm font-medium">Title</label>
            <Input id="title" name="title" required maxLength={200} placeholder="Terms of service 2026" />
          </div>
          <div className="space-y-1">
            <label htmlFor="kind" className="text-sm font-medium">Kind</label>
            <select id="kind" name="kind" className={field} defaultValue="terms">
              {SOURCE_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label htmlFor="sensitivity" className="text-sm font-medium">Sensitivity</label>
            <select id="sensitivity" name="sensitivity" className={field} defaultValue="internal">
              {SENSITIVITIES.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label htmlFor="url" className="text-sm font-medium">Public URL (public sources only)</label>
            <Input id="url" name="url" type="url" placeholder="https://example.com/terms" />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <label htmlFor="text" className="text-sm font-medium">Or paste the document text</label>
            <textarea id="text" name="text" rows={6} className="w-full rounded-lg border border-input bg-background p-2 text-sm dark:bg-input/30" />
            <p className="text-xs text-muted-foreground">Provide the text or the URL, not both. Re-adding a source with the same title and new text creates a new version.</p>
          </div>
          <div className="sm:col-span-2">
            <Button type="submit" disabled={pending}>{pending ? "Saving…" : "Save source"}</Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}
