import type { Order, OrderStore } from "./store.js";
import type { ShippingQueue } from "./shipping-queue.js";

export function checkout(order: Order, store: OrderStore, queue: ShippingQueue) {
  if (order.payment !== "paid") {
    return { outcome: "payment_required" } as const;
  }

  store.save(order);
  queue.enqueue({ orderId: order.id });
  return { outcome: "accepted", orderId: order.id } as const;
}
