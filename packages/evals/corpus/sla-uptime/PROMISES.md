# Sla Uptime promises

## monthly-uptime-target
- promise: The public API has a 99.9 percent monthly uptime target
- value: uptime_target_percent = 99.9
- scope: service = public-api
- source: Synthetic Service Level Schedule §2.1
- severity: review
- owner: availability
- anchors:
  - symbols: applyUptimeTargetPercent
  - keys: uptime_target_percent
  - literals: 99.9 near uptime|policy in src/availability/**
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true

## status-update-interval
- promise: The status page receives an update at least every 15 minutes during incidents
- value: status_update_minutes = 15
- scope: service = public-api
- source: Synthetic Service Level Schedule §2.2
- severity: review
- owner: availability
- anchors:
  - files: src/availability/secondary-policy.yml
  - keys: status_update_minutes
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true
