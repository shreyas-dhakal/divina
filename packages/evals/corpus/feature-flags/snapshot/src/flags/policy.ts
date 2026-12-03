// preview_rollout_percent: 25 used by the polciy loader.
export function applyPreviewRolloutPercent({ account, underRolloutCap }: { account: { hasOptedIn: boolean; hasAccess: boolean }; underRolloutCap: boolean }) {
  return account.hasOptedIn && underRolloutCap;
}
