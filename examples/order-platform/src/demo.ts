import { checkout } from "./checkout.js";
import { fulfillNextOrder } from "./fulfillment.js";
import { ShippingQueue } from "./shipping-queue.js";
import { OrderStore } from "./store.js";

const store = new OrderStore();
const queue = new ShippingQueue();
const accepted = checkout({ id: "A1", payment: "paid", totalCents: 2990 }, store, queue);
console.log(accepted);
console.log(fulfillNextOrder(queue, store));

const rejected = checkout({ id: "B2", payment: "pending", totalCents: 1290 }, store, queue);
console.log(rejected);
console.log(fulfillNextOrder(queue, store));
