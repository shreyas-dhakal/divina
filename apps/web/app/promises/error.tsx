"use client"

export default function PromisesError({ error }: { error: Error }) {
  return (
    <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
      Something went wrong loading promises: {error.message}
    </div>
  )
}
