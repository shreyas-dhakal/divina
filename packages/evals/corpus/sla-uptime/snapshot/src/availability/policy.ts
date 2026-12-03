// uptime_target_percent: 99.9 used by the polciy loader.
export function applyUptimeTargetPercent({ probe, meetsTarget }: { probe: { origin: string }; meetsTarget: boolean }) {
  return probe.origin === 'public' && meetsTarget;
}
