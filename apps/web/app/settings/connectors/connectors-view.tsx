"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useCallback, useEffect, useRef, useState, useTransition } from "react"

import {
  checkConnectorAction,
  deleteConnectorAction,
  latestRunAction,
  setEnabledAction,
  syncConnectorAction,
  type ActionProblem,
} from "../../connector-actions"
import { AddConnectorForm, EditConnectorForm } from "./connector-form"
import { Modal } from "@/components/app/modal"
import { ProblemText } from "@/components/app/problem-text"
import { StatusBadge } from "@/components/app/status-badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import type { ConnectorItem, ConnectorRun, ConnectorType } from "@/lib/api"
import { explainErrorCode, KIND_LABEL, KIND_ORDER } from "@/lib/connector-status"
import { pollUntil, POLL_LIMIT_MS } from "@/lib/poll"
import { relativeTime } from "@/lib/token-form"

type Note =
  | { kind: "check-ok" }
  | { kind: "check-failed"; code: string }
  | { kind: "info"; text: string }
  | { kind: "problem"; problem: ActionProblem }

function Row({ c, csrf, onEdit, onDelete }: { c: ConnectorItem; csrf: string; onEdit: () => void; onDelete: () => void }) {
  const router = useRouter()
  const [note, setNote] = useState<Note | null>(null)
  const [live, setLive] = useState<ConnectorRun | null>(null)
  const [polling, setPolling] = useState(c.lastStatus === "running")
  const [busy, setBusy] = useState<"check" | "sync" | "toggle" | null>(null)
  const [, startTransition] = useTransition()
  const stop = useRef<(() => void) | null>(null)

  const begin = useCallback(() => {
    stop.current?.()
    stop.current = pollUntil<ConnectorRun | null>({
      fetch: async () => {
        const r = await latestRunAction(csrf, c.id)
        if (!r.ok) throw new Error(r.problem.message)
        return r.run
      },
      done: (run) => run !== null && run.status !== "running",
      onUpdate: setLive,
      onEnd: (reason) => {
        setPolling(false)
        stop.current = null
        if (reason === "timeout") {
          setNote({ kind: "info", text: `Still running after ${POLL_LIMIT_MS / 60000} minutes. We stopped checking; reload the page to see the result.` })
        }
        if (reason === "finished") {
          setLive(null)
          startTransition(() => router.refresh())
        }
      },
      onError: () => {},
    })
  }, [csrf, c.id, router])
  const startPolling = () => {
    setPolling(true)
    begin()
  }

  // A sync already running when the page loads is followed too. Stop on unmount.
  const wasRunning = c.lastStatus === "running"
  useEffect(() => {
    if (wasRunning) begin()
    return () => stop.current?.()
  }, [wasRunning, begin])

  const running = polling || c.lastStatus === "running"
  const shownStatus = live ? live.status : c.lastStatus
  const shownError = live ? live.errorCode : c.lastErrorCode

  async function check() {
    setBusy("check")
    setNote(null)
    const r = await checkConnectorAction(csrf, c.id)
    setBusy(null)
    if (!r.ok) setNote({ kind: "problem", problem: r.problem })
    else setNote(r.result.ok ? { kind: "check-ok" } : { kind: "check-failed", code: r.result.code })
  }
  async function sync() {
    setBusy("sync")
    setNote(null)
    const r = await syncConnectorAction(csrf, c.id)
    setBusy(null)
    if (!r.ok) return setNote({ kind: "problem", problem: r.problem })
    if (!r.sync.started) setNote({ kind: "info", text: "A sync is already running. Following it." })
    setLive(r.sync.started ? { id: r.sync.run.id, status: r.sync.run.status, startedAt: r.sync.run.startedAt, finishedAt: null, itemsSeen: 0, itemsNew: 0, errorCode: null } : null)
    startPolling()
  }
  async function toggle() {
    setBusy("toggle")
    setNote(null)
    const r = await setEnabledAction(csrf, c.id, !c.enabled)
    setBusy(null)
    if (!r.ok) setNote({ kind: "problem", problem: r.problem })
  }

  return (
    <>
      <TableRow>
        <TableCell className="whitespace-normal">
          <Link href={`/settings/connectors/${c.id}`} className="font-medium underline-offset-4 hover:underline">{c.name}</Link>
        </TableCell>
        <TableCell className="font-mono text-xs">{c.type}</TableCell>
        <TableCell>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              role="switch"
              checked={c.enabled}
              disabled={busy === "toggle"}
              onChange={toggle}
              aria-label={`Enabled: ${c.name}`}
            />
            {c.enabled ? "On" : "Off"}
          </label>
        </TableCell>
        <TableCell>
          {c.lastSyncAt ? <time dateTime={c.lastSyncAt} title={c.lastSyncAt}>{relativeTime(c.lastSyncAt)}</time> : "never"}
        </TableCell>
        <TableCell className="whitespace-normal">
          <StatusBadge status={shownStatus} errorCode={shownError} />
        </TableCell>
        <TableCell>
          <div className="flex flex-wrap gap-1">
            <Button type="button" size="sm" variant="outline" onClick={check} disabled={busy !== null} aria-label={`Check connection for ${c.name}`}>
              {busy === "check" ? "Checking…" : "Check connection"}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={sync} disabled={busy !== null || running || !c.enabled}
              aria-label={`Sync ${c.name} now`} title={c.enabled ? undefined : "Enable the connector to sync it"}>
              {busy === "sync" ? "Starting…" : running ? "Syncing…" : "Sync now"}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={onEdit} aria-label={`Edit ${c.name}`}>Edit</Button>
            <Button type="button" size="sm" variant="destructive" onClick={onDelete} aria-label={`Delete ${c.name}`}>Delete</Button>
          </div>
        </TableCell>
      </TableRow>
      {note && (
        <TableRow>
          <TableCell colSpan={6} className="whitespace-normal">
            {note.kind === "check-ok" && <p role="status" className="text-sm">✓ Connection to {c.name} works: the source accepted the credentials and config.</p>}
            {note.kind === "check-failed" && (
              <p role="status" className="text-sm">
                ✕ Check failed: {explainErrorCode(note.code)} <span className="font-mono text-xs">({note.code})</span>
              </p>
            )}
            {note.kind === "info" && <p role="status" className="text-sm">{note.text}</p>}
            {note.kind === "problem" && <ProblemText problem={note.problem} />}
          </TableCell>
        </TableRow>
      )}
    </>
  )
}

export function ConnectorsView({ connectors, types, csrf }: { connectors: ConnectorItem[]; types: ConnectorType[]; csrf: string }) {
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<ConnectorItem | null>(null)
  const [deleting, setDeleting] = useState<ConnectorItem | null>(null)
  const [delProblem, setDelProblem] = useState<ActionProblem | null>(null)
  const [delBusy, setDelBusy] = useState(false)
  const closeAdd = useCallback(() => setAdding(false), [])
  const closeEdit = useCallback(() => setEditing(null), [])

  async function confirmDelete() {
    if (!deleting) return
    setDelBusy(true)
    const r = await deleteConnectorAction(csrf, deleting.id)
    setDelBusy(false)
    if (r.ok) setDeleting(null)
    else setDelProblem(r.problem)
  }

  const groups = KIND_ORDER.map((k) => ({ kind: k, items: connectors.filter((c) => (c.kind ?? "documents") === k) })).filter((g) => g.items.length)
  return (
    <>
      <div className="mb-4 flex items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">Read-only links to the systems Divina pulls documents, accounts and tickets from.</p>
        <Button type="button" onClick={() => setAdding(true)}>Add connector</Button>
      </div>
      {connectors.length === 0 ? (
        <Card>
          <CardContent className="space-y-3 py-8 text-center text-sm">
            <p className="font-medium">No connectors yet</p>
            <p className="text-muted-foreground">Add one to pull documents, accounts or tickets into this project.</p>
            <Button type="button" onClick={() => setAdding(true)}>Add connector</Button>
          </CardContent>
        </Card>
      ) : (
        groups.map((g) => (
          <section key={g.kind} aria-labelledby={`g-${g.kind}`} className="mb-6">
            <h2 id={`g-${g.kind}`} className="mb-2 text-base font-semibold">{KIND_LABEL[g.kind]}</h2>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Enabled</TableHead>
                  <TableHead>Last sync</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead><span className="sr-only">Actions</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {g.items.map((c) => (
                  <Row key={c.id} c={c} csrf={csrf} onEdit={() => setEditing(c)} onDelete={() => { setDelProblem(null); setDeleting(c) }} />
                ))}
              </TableBody>
            </Table>
          </section>
        ))
      )}

      <Modal open={adding} onClose={closeAdd} title="Add connector" wide>
        <AddConnectorForm types={types} csrf={csrf} onDone={closeAdd} />
      </Modal>
      <Modal open={editing !== null} onClose={closeEdit} title={editing ? `Edit ${editing.name}` : "Edit connector"} wide>
        {editing && <EditConnectorForm connector={editing} csrf={csrf} onDone={closeEdit} />}
      </Modal>
      <Modal open={deleting !== null} onClose={() => setDeleting(null)} title="Delete connector?">
        {deleting && (
          <div className="space-y-4">
            {delProblem && <ProblemText problem={delProblem} />}
            <p className="text-sm">
              This deletes <strong>{deleting.name}</strong>, its stored credentials and its run history. This cannot be undone.
            </p>
            <div className="flex gap-2">
              <Button type="button" variant="destructive" onClick={confirmDelete} disabled={delBusy}>{delBusy ? "Deleting…" : "Delete"}</Button>
              <Button type="button" variant="outline" data-autofocus onClick={() => setDeleting(null)}>Cancel</Button>
            </div>
          </div>
        )}
      </Modal>
    </>
  )
}
