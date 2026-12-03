import Link from "next/link"

export default function NotFound() {
  return (
    <div role="alert" className="rounded-md border p-4 text-sm">
      <p className="font-medium">Promise not found</p>
      <p className="text-muted-foreground">
        No active promise has this id in this project. <Link href="/promises" className="underline underline-offset-4">Back to all promises</Link>
      </p>
    </div>
  )
}
