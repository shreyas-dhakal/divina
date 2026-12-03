import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"

import { type DocId, headingId, rewriteHref } from "@/lib/docs"

function text(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(text).join("")
  if (node && typeof node === "object" && "props" in node) {
    return text((node as { props: { children?: React.ReactNode } }).props.children)
  }
  return ""
}

/**
 * Renders trusted-repo markdown to React elements. react-markdown builds
 * elements (no innerHTML) and ignores raw HTML in the source; links are
 * rewritten by rewriteHref, which drops non-http(s)/mailto schemes.
 */
export function Markdown({ doc, source }: { doc: DocId; source: string }) {
  const components: Components = {
    h1: ({ children }) => (
      <h2 id={headingId(doc, text(children))} className="mt-2 mb-4 text-3xl font-semibold tracking-tight">{children}</h2>
    ),
    h2: ({ children }) => (
      <h3 id={headingId(doc, text(children))} className="mt-10 mb-3 scroll-mt-20 text-xl font-semibold tracking-tight">{children}</h3>
    ),
    h3: ({ children }) => (
      <h4 id={headingId(doc, text(children))} className="mt-6 mb-2 scroll-mt-20 text-base font-semibold">{children}</h4>
    ),
    p: ({ children }) => <p className="my-3 leading-relaxed break-words">{children}</p>,
    ul: ({ children }) => <ul className="my-3 list-disc space-y-1 pl-6">{children}</ul>,
    ol: ({ children }) => <ol className="my-3 list-decimal space-y-1 pl-6">{children}</ol>,
    a: ({ href, children }) => {
      const to = rewriteHref(href, doc)
      if (!to) return <>{children}</>
      const external = to.startsWith("http")
      return (
        <a
          href={to}
          className="underline underline-offset-4 rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          {...(external ? { rel: "noopener noreferrer" } : {})}
        >
          {children}
        </a>
      )
    },
    pre: ({ children }) => (
      <pre tabIndex={0} className="my-4 overflow-x-auto rounded-lg border bg-muted p-4 font-mono text-[13px] leading-relaxed focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
        {children}
      </pre>
    ),
    code: ({ className, children }) =>
      className ? (
        <code className={className}>{children}</code>
      ) : (
        <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em] break-words">{children}</code>
      ),
    table: ({ children }) => (
      <div className="my-4 overflow-x-auto rounded-lg border" tabIndex={0} role="region" aria-label="Table">
        <table className="w-full min-w-[32rem] text-left text-sm">{children}</table>
      </div>
    ),
    thead: ({ children }) => <thead className="bg-muted">{children}</thead>,
    th: ({ children }) => <th scope="col" className="p-2.5 font-medium">{children}</th>,
    td: ({ children }) => <td className="border-t p-2.5 align-top">{children}</td>,
    blockquote: ({ children }) => <blockquote className="my-4 border-l-2 pl-4 text-muted-foreground">{children}</blockquote>,
  }
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
      {source}
    </ReactMarkdown>
  )
}
