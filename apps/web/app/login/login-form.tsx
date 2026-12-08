"use client"

import { useActionState } from "react"

import { login, type LoginState } from "../actions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

export function LoginForm({ loginToken }: { loginToken: string }) {
  const [state, action, pending] = useActionState<LoginState, FormData>(login, {})
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="loginToken" value={loginToken} />
      <label htmlFor="token" className="block text-sm font-medium">API token</label>
      <Input id="token" name="token" type="password" autoComplete="off" spellCheck={false} required
        placeholder="dvn_…" aria-describedby={state.error ? "login-error" : undefined} className="font-mono" />
      {state.error && (
        <p id="login-error" role="alert" className="text-sm text-destructive">{state.error}</p>
      )}
      <Button type="submit" disabled={pending}>{pending ? "Checking…" : "Sign in"}</Button>
    </form>
  )
}
