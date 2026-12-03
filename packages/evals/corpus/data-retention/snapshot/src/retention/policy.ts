// event_retention_days: 90 used by the polciy loader.
export function applyEventRetentionDays({ event, eligibleForPurge }: { event: { isExpired: boolean; hasExports: boolean }; eligibleForPurge: boolean }) {
  return event.isExpired && eligibleForPurge;
}
