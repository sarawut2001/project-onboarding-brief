import type { Order } from "./store.js";

export function previewRefund(order: Order, refundPreviewEnabled: boolean) {
  if (!refundPreviewEnabled || order.payment !== "paid") return undefined;
  return { orderId: order.id, amountCents: order.totalCents };
}
