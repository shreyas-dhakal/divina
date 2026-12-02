"use client"

export default function PromisesError({ error }: { error: Error }) {
  return (
    <div role="alert" className="rounded-md border border-destructive p-4 text-sm">
      Something went wrong loading promises: {error.message}
    </div>
  )
}
