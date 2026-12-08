import { NextResponse, type NextRequest } from "next/server"

import { readConfig } from "@/lib/config"
import { loginNonceCookie, loginNonceOptions, newLoginNonce } from "@/lib/login-csrf"
import { cookieName, open } from "@/lib/session"

/**
 * Pages that need a sign-in redirect to /login before anything renders (so they answer with a
 * real 307, not a streamed redirect). Local preview mode has no sign-in. The pages still check
 * the session themselves; this is not the only gate.
 *
 * /login also gets its CSRF nonce here: a page cannot set cookies, the proxy can. The nonce is
 * added to the request as well, so the page being rendered sees it on the very first visit.
 */
export function proxy(request: NextRequest) {
  const cfg = readConfig()
  if (!cfg.ok || cfg.config.mode !== "server") return NextResponse.next()
  if (request.nextUrl.pathname === "/login") {
    const name = loginNonceCookie(cfg.config.cookieSecure)
    if (request.cookies.get(name)?.value) return NextResponse.next()
    const nonce = newLoginNonce()
    request.cookies.set(name, nonce)
    const response = NextResponse.next({ request: { headers: request.headers } })
    response.cookies.set(name, nonce, loginNonceOptions(cfg.config.cookieSecure))
    return response
  }
  const session = open(request.cookies.get(cookieName(cfg.config.cookieSecure))?.value, cfg.config.sessionSecret)
  if (session) return NextResponse.next()
  return NextResponse.redirect(new URL("/login", request.url))
}

export const config = { matcher: ["/login", "/promises/:path*", "/settings/:path*", "/sources/:path*", "/reports/:path*"] }
