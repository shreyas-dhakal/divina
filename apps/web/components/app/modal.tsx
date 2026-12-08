"use client"

import { useEffect, useId, useRef } from "react"

import { Button } from "@/components/ui/button"

/**
 * A modal built on the native <dialog>: the browser traps focus inside it, closes it on Escape, makes the
 * rest of the page inert and returns focus to the control that opened it. We only open and close it,
 * focus the first field (or the heading), and label it.
 */
export function Modal({
  open,
  onClose,
  title,
  children,
  wide,
}: {
  open: boolean
  onClose: () => void
  title: string
  children: React.ReactNode
  wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      d.showModal()
      d.querySelector<HTMLElement>("[data-autofocus]")?.focus()
    }
    if (!open && d.open) d.close()
  }, [open])
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose()
      }}
      className={`m-auto max-h-[90svh] w-[calc(100%-2rem)] ${wide ? "max-w-2xl" : "max-w-md"} overflow-y-auto rounded-lg border bg-card p-0 text-foreground shadow-sm backdrop:bg-black/40 backdrop:backdrop-blur-[2px]`}
    >
      {open && (
        <div className="space-y-5 p-6">
          <div className="flex items-start justify-between gap-4">
            <h2 id={titleId} className="text-base font-semibold">{title}</h2>
            <Button type="button" variant="ghost" size="sm" onClick={onClose} aria-label="Close dialog">
              Close
            </Button>
          </div>
          {children}
        </div>
      )}
    </dialog>
  )
}
