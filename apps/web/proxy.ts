import { NextResponse, type NextRequest } from "next/server"

import { readConfig } from "@/lib/config"
import { cookieName, open } from "@/lib/session"

/**
 * Pages that need a sign-in redirect to /login before anything renders (so they answer with a
 * real 307, not a streamed redirect). Local preview mode has no sign-in. The pages still check
 * the session themselves; this is not the only gate.
 */
export function proxy(request: NextRequest) {
  const cfg = readConfig()
  if (!cfg.ok || cfg.config.mode !== "server") return NextResponse.next()
  const session = open(request.cookies.get(cookieName(cfg.config.cookieSecure))?.value, cfg.config.sessionSecret)
  if (session) return NextResponse.next()
  return NextResponse.redirect(new URL("/login", request.url))
}

export const config = { matcher: ["/promises/:path*", "/settings/:path*"] }
