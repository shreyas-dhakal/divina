# Feature Flags promises

## preview-rollout-cap
- promise: The preview rollout is capped at 25 percent
- value: preview_rollout_percent = 25
- scope: channel = preview
- source: Synthetic Preview Agreement §2.1
- severity: review
- owner: flags
- anchors:
  - symbols: applyPreviewRolloutPercent
  - keys: preview_rollout_percent
  - literals: 25 near preview|policy in src/flags/**
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true

## preview-grace-period
- promise: Preview tenants have a seven-day grace period
- value: preview_grace_days = 7
- scope: channel = preview
- source: Synthetic Preview Agreement §2.2
- severity: review
- owner: flags
- anchors:
  - files: src/flags/secondary-policy.yml
  - keys: preview_grace_days
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true
