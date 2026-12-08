"use client"

import { useActionState, useEffect, useState, startTransition } from "react"

import { createConnectorAction, updateConnectorAction, type FormState } from "../../connector-actions"
import { ProblemText } from "@/components/app/problem-text"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { ConnectorItem, ConnectorType } from "@/lib/api"
import { helpFor } from "@/lib/connector-help"
import { parseConfigJson } from "@/lib/connector-form"
import { KIND_LABEL } from "@/lib/connector-status"

const field = "h-8 w-full rounded-lg border border-input bg-background px-2 text-sm dark:bg-input/30"
const area = "w-full rounded-lg border border-input bg-background p-2 font-mono text-xs dark:bg-input/30"

/**
 * Submit through the action without `<form action>`: React would reset the form afterwards, which puts
 * controlled selects and checkboxes back to their first state while our state keeps the person's choice.
 * Uncontrolled credential inputs are still cleared by us, by unmounting on success or by the next render.
 */
function submit(e: React.FormEvent<HTMLFormElement>, action: (f: FormData) => void) {
  e.preventDefault()
  const form = e.currentTarget
  const data = new FormData(form)
  // Credentials never stay in the DOM after they are submitted.
  form.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach((i) => { i.value = "" })
  startTransition(() => action(data))
}

const pretty = (v: unknown) => JSON.stringify(v ?? {}, null, 2)

function Guidance({ type, kind }: { type: string; kind: ConnectorType["kind"] | null }) {
  const h = helpFor(type, kind)
  return (
    <div className="space-y-2 rounded-md bg-muted p-3 text-xs">
      <p className="font-medium">{h.summary}</p>
      <p>
        <span className="font-medium">Credential:</span> {h.token.hint}
        {h.extra.map((x) => (
          <span key={x.key}>
            {" "}
            <span className="font-medium">{x.label}:</span> {x.hint}
          </span>
        ))}
      </p>
      {h.permissions.length > 0 && (
        <div>
          <p className="font-medium">Permissions needed</p>
          <ul className="list-disc pl-4">{h.permissions.map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      )}
      <div>
        <p className="font-medium">Config</p>
        <ul className="list-disc pl-4">{h.configNotes.map((p) => <li key={p}>{p}</li>)}</ul>
      </div>
    </div>
  )
}

/** Credential inputs are uncontrolled password fields: never in React state, never prefilled. */
function CredentialFields({ type, kind }: { type: string; kind: ConnectorType["kind"] | null }) {
  const h = helpFor(type, kind)
  return (
    <>
      <div className="space-y-1">
        <label htmlFor="cred-token" className="text-sm font-medium">{h.token.label}</label>
        <Input id="cred-token" name="token" type="password" autoComplete="off" required spellCheck={false} />
      </div>
      {h.extra.map((x) => (
        <div key={x.key} className="space-y-1">
          <label htmlFor={`cred-${x.key}`} className="text-sm font-medium">
            {x.label}
            {!x.required && <span className="font-normal text-muted-foreground"> (optional)</span>}
          </label>
          <Input
            id={`cred-${x.key}`}
            name={`extra.${x.key}`}
            type="password"
            autoComplete="off"
            required={x.required}
            spellCheck={false}
          />
        </div>
      ))}
      <p className="text-xs text-muted-foreground">
        Credentials are write-only: they are encrypted on the server and cannot be shown again.
      </p>
    </>
  )
}

function ConfigField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const parsed = parseConfigJson(value)
  return (
    <div className="space-y-1">
      <label htmlFor="cfg" className="text-sm font-medium">Config (JSON)</label>
      <textarea
        id="cfg"
        name="config"
        rows={9}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        spellCheck={false}
        aria-invalid={!parsed.ok}
        aria-describedby="cfg-status"
        className={area}
      />
      <p id="cfg-status" role={parsed.ok ? undefined : "alert"} className={`text-xs ${parsed.ok ? "text-muted-foreground" : "text-destructive"}`}>
        {parsed.ok ? "Valid JSON. The server checks the keys." : parsed.error}
      </p>
    </div>
  )
}

export function AddConnectorForm({ types, csrf, onDone }: { types: ConnectorType[]; csrf: string; onDone: () => void }) {
  const [state, action, pending] = useActionState<FormState, FormData>(createConnectorAction, {})
  const [type, setType] = useState(types[0]?.id ?? "")
  const [name, setName] = useState("")
  const [cfg, setCfg] = useState(() => pretty(helpFor(types[0]?.id ?? "", null).configExample))
  const [key] = useState(() => crypto.randomUUID())
  const kind = types.find((t) => t.id === type)?.kind ?? null
  useEffect(() => {
    if (state.done) onDone()
  }, [state.done, onDone])
  const valid = parseConfigJson(cfg).ok
  return (
    <form onSubmit={(e) => submit(e, action)} className="space-y-4">
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="key" value={key} />
      <input type="hidden" name="type" value={type} />
      {state.problem && <ProblemText problem={state.problem} />}
      <div className="space-y-1">
        <label htmlFor="ctype" className="text-sm font-medium">Type</label>
        <select
          id="ctype"
          data-autofocus
          className={field}
          value={type}
          onChange={(e) => {
            setType(e.target.value)
            setCfg(pretty(helpFor(e.target.value, null).configExample))
          }}
        >
          {(["documents", "accounts", "tickets"] as const).map((k) => (
            <optgroup key={k} label={KIND_LABEL[k]}>
              {types.filter((t) => t.kind === k).map((t) => <option key={t.id} value={t.id}>{t.displayName}</option>)}
            </optgroup>
          ))}
        </select>
      </div>
      <Guidance type={type} kind={kind} />
      <div className="space-y-1">
        <label htmlFor="cname" className="text-sm font-medium">Name</label>
        <Input id="cname" name="name" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Policies wiki" />
      </div>
      <CredentialFields key={type} type={type} kind={kind} />
      <ConfigField value={cfg} onChange={setCfg} />
      <div className="flex gap-2">
        <Button type="submit" disabled={pending || !valid}>{pending ? "Adding…" : "Add connector"}</Button>
        <Button type="button" variant="outline" onClick={onDone}>Cancel</Button>
      </div>
    </form>
  )
}

export function EditConnectorForm({ connector, csrf, onDone }: { connector: ConnectorItem; csrf: string; onDone: () => void }) {
  const [state, action, pending] = useActionState<FormState, FormData>(updateConnectorAction, {})
  const [name, setName] = useState(connector.name)
  const [cfg, setCfg] = useState(() => pretty(connector.config))
  const [replace, setReplace] = useState(false)
  useEffect(() => {
    if (state.done) onDone()
  }, [state.done, onDone])
  const valid = parseConfigJson(cfg).ok
  return (
    <form onSubmit={(e) => submit(e, action)} className="space-y-4">
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="id" value={connector.id} />
      <input type="hidden" name="type" value={connector.type} />
      {replace && <input type="hidden" name="replaceCredentials" value="on" />}
      {state.problem && <ProblemText problem={state.problem} />}
      <p className="text-sm text-muted-foreground">Type: <span className="font-mono text-xs">{connector.type}</span> (cannot be changed)</p>
      <Guidance type={connector.type} kind={connector.kind} />
      <div className="space-y-1">
        <label htmlFor="ename" className="text-sm font-medium">Name</label>
        <Input id="ename" data-autofocus name="name" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <ConfigField value={cfg} onChange={setCfg} />
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
        Replace credentials
      </label>
      {!replace && <p className="text-xs text-muted-foreground">The stored credentials stay as they are. They are never shown.</p>}
      {replace && <CredentialFields type={connector.type} kind={connector.kind} />}
      <div className="flex gap-2">
        <Button type="submit" disabled={pending || !valid}>{pending ? "Saving…" : "Save changes"}</Button>
        <Button type="button" variant="outline" onClick={onDone}>Cancel</Button>
      </div>
    </form>
  )
}
