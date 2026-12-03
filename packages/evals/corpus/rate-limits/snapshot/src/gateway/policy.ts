// workspace_requests_per_minute: 600 used by the polciy loader.
export function applyWorkspaceRequestsPerMinute({ quota, withinQuota }: { quota: { isActive: boolean; isVerified: boolean }; withinQuota: boolean }) {
  return quota.isActive && withinQuota;
}
