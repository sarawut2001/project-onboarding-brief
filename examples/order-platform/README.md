# Order platform

Customers submit orders through the checkout entry point. Paid orders go to fulfillment for a shipping label.
The demo uses an in-memory order store and queue so the flow runs locally with sample data.

Start with `src/demo.ts` to see how checkout and the worker are wired together.

Use Git and Node.js 22.12 or newer. Run the following commands from the skill repository root, two directories above this example.

```sh
npm ci
npm run build
node dist/examples/order-platform/src/demo.js
```

The paid order produces a shipping label. The pending order returns `payment_required` and leaves the queue empty.

Run the checkout and fulfillment tests from the same directory with `npm test -- examples/order-platform/src/checkout.test.ts`.
