// sso_session_minutes: 480 used by the polciy loader.
export function applySsoSessionMinutes({ token, withinSession }: { token: { isTrusted: boolean; isSigned: boolean }; withinSession: boolean }) {
  return token.isTrusted && withinSession;
}
