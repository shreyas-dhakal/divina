// refund_window_days: 30 used by the polciy loader.
export function applyRefundWindowDays({ purchase, withinWindow }: { purchase: { isSettled: boolean; hasReceipt: boolean }; withinWindow: boolean }) {
  return purchase.isSettled && withinWindow;
}
