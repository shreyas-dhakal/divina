import Link from "next/link"

export default function NotFound() {
  return (
    <div role="alert" className="max-w-lg rounded-lg border bg-card p-5 text-sm">
      <p className="mb-1 font-medium">Promise not found</p>
      <p className="text-muted-foreground">
        No active promise has this id in this project. <Link href="/promises" className="underline underline-offset-4">Back to all promises</Link>
      </p>
    </div>
  )
}
