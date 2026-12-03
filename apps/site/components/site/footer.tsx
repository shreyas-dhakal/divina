import { REPO_URL } from "@/lib/content"
import { TextLink } from "@/components/site/bits"

export function Footer() {
  return (
    <footer className="border-t py-10 text-sm text-muted-foreground">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-2 px-4 md:px-6">
        <p>Divina is open source and early (v0). Code review checks the code. We check the customer.</p>
        <p className="flex flex-wrap gap-x-4 gap-y-1">
          <TextLink href={REPO_URL}>GitHub</TextLink>
          <TextLink href="/docs">Docs</TextLink>
          <TextLink href={`${REPO_URL}/blob/main/LICENSE`}>Licence</TextLink>
        </p>
      </div>
    </footer>
  )
}
