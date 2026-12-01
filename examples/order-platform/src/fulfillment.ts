import type { ShippingQueue } from "./shipping-queue.js";
import type { OrderStore } from "./store.js";

export function fulfillNextOrder(queue: ShippingQueue, store: OrderStore) {
  const job = queue.next();
  if (!job) return { outcome: "empty" } as const;

  const order = store.find(job.orderId);
  if (order?.payment !== "paid") return { outcome: "not_shippable" } as const;

  return { outcome: "label_ready", label: `ship-${order.id}` } as const;
}
