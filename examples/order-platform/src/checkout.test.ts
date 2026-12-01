import { describe, expect, it } from "vitest";
import { checkout } from "./checkout.js";
import { fulfillNextOrder } from "./fulfillment.js";
import { ShippingQueue } from "./shipping-queue.js";
import { OrderStore } from "./store.js";

describe("checkout to fulfillment", () => {
  it("creates a shipping label for a paid order", () => {
    const store = new OrderStore();
    const queue = new ShippingQueue();
    expect(checkout({ id: "A1", payment: "paid", totalCents: 2990 }, store, queue))
      .toEqual({ outcome: "accepted", orderId: "A1" });
    expect(fulfillNextOrder(queue, store)).toEqual({ outcome: "label_ready", label: "ship-A1" });
  });

  it("does not save or enqueue an unpaid order", () => {
    const store = new OrderStore();
    const queue = new ShippingQueue();
    expect(checkout({ id: "B2", payment: "pending", totalCents: 1290 }, store, queue))
      .toEqual({ outcome: "payment_required" });
    expect(store.find("B2")).toBeUndefined();
    expect(fulfillNextOrder(queue, store)).toEqual({ outcome: "empty" });
  });
});
