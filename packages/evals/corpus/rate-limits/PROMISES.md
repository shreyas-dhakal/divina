# Rate Limits promises

## workspace-rate-limit
- promise: An active workspace can make 600 requests per minute
- value: workspace_requests_per_minute = 600
- scope: plan = standard
- source: Synthetic API Limits §1.1
- severity: review
- owner: gateway
- anchors:
  - symbols: applyWorkspaceRequestsPerMinute
  - keys: workspace_requests_per_minute
  - literals: 600 near workspace|policy in src/gateway/**
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true

## burst-allowance
- promise: A workspace can burst up to 120 requests
- value: workspace_burst_requests = 120
- scope: plan = standard
- source: Synthetic API Limits §1.2
- severity: review
- owner: gateway
- anchors:
  - files: src/gateway/secondary-policy.yml
  - keys: workspace_burst_requests
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true
