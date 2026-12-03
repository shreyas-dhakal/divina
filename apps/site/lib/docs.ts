import { readFile } from "node:fs/promises"
import path from "node:path"

export type DocId = "quickstart" | "format"

export const DOCS: { id: DocId; file: string; title: string }[] = [
  { id: "quickstart", file: "quickstart.md", title: "Quick start" },
  { id: "format", file: "promises-format.md", title: "PROMISES.md format" },
]

const REPO_BLOB = "https://github.com/shreyas-dhakal/divina/blob/main"

/** docs/ at the repo root. Relative to apps/site, where next build/start run. */
export function docsDir(): string {
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), process.env.DIVINA_DOCS_DIR ?? "../../docs")
}

export async function loadDoc(file: string): Promise<string> {
  return readFile(path.join(/*turbopackIgnore: true*/ docsDir(), file), "utf8")
}

/** GitHub-style slug: lowercase, drop punctuation, spaces to hyphens. */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-")
}

export function headingId(doc: DocId, text: string): string {
  return `${doc}-${slugify(text)}`
}

/**
 * Rewrite a link from a markdown file in docs/ so it works on /docs:
 * links between the two rendered docs become in-page anchors, other repo
 * files link to GitHub, and anything unsafe is dropped.
 */
export function rewriteHref(href: string | undefined, current: DocId): string | undefined {
  if (!href) return undefined
  if (href.startsWith("#")) return `#${current}-${href.slice(1)}`
  if (/^https?:\/\//i.test(href)) return href
  if (/^mailto:/i.test(href)) return href
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//")) return undefined // javascript:, data:, ...

  const [rawPath, hash = ""] = href.split("#")
  const resolved = path.posix.normalize(path.posix.join("docs", rawPath))
  for (const d of DOCS) {
    if (resolved === `docs/${d.file}`) return hash ? `#${d.id}-${hash}` : `#${d.id}`
  }
  if (resolved.startsWith("..")) return undefined
  return `${REPO_BLOB}/${resolved}${hash ? `#${hash}` : ""}`
}
