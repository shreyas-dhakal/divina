# Pricing Tiers promises

## starter-seat-price
- promise: Starter seats cost 1200 cents per month
- value: starter_seat_price_cents = 1200
- scope: plan = starter
- source: Synthetic Pricing Schedule §1.1
- severity: review
- owner: pricing
- anchors:
  - symbols: applyStarterSeatPriceCents
  - keys: starter_seat_price_cents
  - literals: 1200 near starter|policy in src/pricing/**
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true

## starter-seat-cap
- promise: Starter workspaces support up to ten seats
- value: starter_max_seats = 10
- scope: plan = starter
- source: Synthetic Pricing Schedule §1.2
- severity: review
- owner: pricing
- anchors:
  - files: src/pricing/secondary-policy.yml
  - keys: starter_max_seats
  - ignore: **/*.test.ts, **/fixtures/**
  - confirmed: true
