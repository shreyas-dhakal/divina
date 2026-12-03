// starter_seat_price_cents: 1200 used by the polciy loader.
export function applyStarterSeatPriceCents({ customer, usesPublishedPrice }: { customer: { isActive: boolean; isNew: boolean }; usesPublishedPrice: boolean }) {
  return customer.isActive && usesPublishedPrice;
}
