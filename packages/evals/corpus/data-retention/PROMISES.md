# Data Retention promises

## event-retention-window
- promise: Expired customer events are purged after 90 days
- value: event_retention_days = 90
- scope: record = customer-event
- source: Synthetic Data Lifecycle Policy §3.1
- severity: review
- owner: retention
- anchors:
  - symbols: applyEventRetentionDays
  - keys: event_retention_days
  - literals: 90 near retention|policy in src/retention/**
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true

## backup-expiry
- promise: Backups expire after 30 days
- value: backup_expiry_days = 30
- scope: record = customer-event
- source: Synthetic Data Lifecycle Policy §3.2
- severity: review
- owner: retention
- anchors:
  - files: src/retention/secondary-policy.yml
  - keys: backup_expiry_days
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true
