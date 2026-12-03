import type { Metadata } from "next"

import { Markdown } from "@/components/site/markdown"
import { DOCS, loadDoc } from "@/lib/docs"

export const metadata: Metadata = {
  title: "Docs",
  description: "Divina quick start and the PROMISES.md format, rendered from the repository docs.",
  alternates: { canonical: "/docs" },
}

export default async function DocsPage() {
  const docs = await Promise.all(DOCS.map(async (d) => ({ ...d, source: await loadDoc(d.file) })))
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-10 md:px-6 md:py-14">
      <nav aria-label="On this page" className="mb-8 flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {docs.map((d) => (
          <a key={d.id} href={`#${d.id}`} className="underline underline-offset-4 rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
            {d.title}
          </a>
        ))}
      </nav>
      {docs.map((d) => (
        <article key={d.id} id={d.id} aria-label={d.title} className="scroll-mt-20 border-b pb-10 last:border-b-0">
          <Markdown doc={d.id} source={d.source} />
        </article>
      ))}
      <p className="mt-8 text-sm text-muted-foreground">
        Rendered at build time from <code className="font-mono">docs/quickstart.md</code> and{" "}
        <code className="font-mono">docs/promises-format.md</code> in the repository.
      </p>
    </div>
  )
}
