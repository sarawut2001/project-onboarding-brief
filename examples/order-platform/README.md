# Order platform

Customers submit orders through the checkout entry point. Paid orders go to fulfillment for a shipping label.
The demo uses an in-memory order store and queue so the flow runs locally with sample data.

Start with `src/demo.ts` to see how checkout and the worker are wired together.
