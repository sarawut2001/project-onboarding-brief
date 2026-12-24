# Order platform onboarding

Scope **examples/order-platform** · Branch **main** · HEAD `3048b5fee811b1e3f051af4d00dfd7a39bce3ec5`

The scoped working tree was clean when evidence was collected.

## Project in a minute

Customers submit orders through checkout. Paid orders go to fulfillment for a shipping label. ([README.md:3](../../examples/order-platform/README.md#L3), [src/checkout.ts:4](../../examples/order-platform/src/checkout.ts#L4-L10), [src/fulfillment.ts:4](../../examples/order-platform/src/fulfillment.ts#L4-L11))

## Run locally

### Before you start

- Use Git and Node.js 22.12 or newer. This example uses an in-memory store and queue. ([README.md:3](../../examples/order-platform/README.md#L3-L8))

Install dependencies and compile TypeScript from the skill repository root. ([README.md:8](../../examples/order-platform/README.md#L8-L12))

**Run from** ../..

~~~sh
npm ci && npm run build
~~~

### Check that it is running

Run the sample and look for a shipping label on the paid order and payment\_required on the pending order. ([README.md:13](../../examples/order-platform/README.md#L13-L16), [src/demo.ts:6](../../examples/order-platform/src/demo.ts#L6-L14))

**Run from** ../..

~~~sh
node dist/examples/order-platform/src/demo.js
~~~

## Your first task

**Suggested task: review the unpaid checkout case**

Check where an unpaid order is rejected and which assertions protect the order store and shipping queue.

### How to know the first task is done

- A pending payment returns payment\_required and leaves both the order store and shipping queue empty. ([src/checkout.ts:4](../../examples/order-platform/src/checkout.ts#L4-L10), [src/checkout.test.ts:16](../../examples/order-platform/src/checkout.test.ts#L16-L23)) · [Test 1](#first-task-test-checkout)

### Files to open

1. Start with the payment check before the store write and queue call. ([src/checkout.ts:4](../../examples/order-platform/src/checkout.ts#L4-L10))
2. Compare the expected result with the unpaid order test. ([src/checkout.test.ts:16](../../examples/order-platform/src/checkout.test.ts#L16-L23))

### Existing tests you can run now

These commands come from source. This brief records no test run.

<a id="first-task-test-checkout"></a>

#### Test 1

Run just the checkout and fulfillment suite. It covers shipping a paid order and keeping an unpaid order out of the store and queue. ([README.md:18](../../examples/order-platform/README.md#L18), [src/checkout.test.ts:7](../../examples/order-platform/src/checkout.test.ts#L7-L23))

**Run from** ../..

~~~sh
(
  test_report=$(mktemp) || exit 1
  trap 'rm -f "$test_report"' 0
  npm test -- examples/order-platform/src/checkout.test.ts --reporter=json --outputFile="$test_report" &&
  node --input-type=commonjs - "$test_report" 2 Vitest '[{"path":"examples/order-platform/src/checkout.test.ts","fullName":"checkout to fulfillment creates a shipping label for a paid order"},{"path":"examples/order-platform/src/checkout.test.ts","fullName":"checkout to fulfillment does not save or enqueue an unpaid order"}]' <<'CHECK_TEST_RESULTS'
const [file, minimum, runner, expectedTestsJson] = process.argv.slice(2);
let result;
try {
  result = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
} catch {
  console.error(`Could not read ${runner} JSON results.`);
  process.exit(1);
}
const passed = result?.numPassedTests;
if (result?.success !== true || !Number.isSafeInteger(passed) || passed < Number(minimum)) {
  console.error(`${runner} reported ${passed ?? "unknown"} passing tests. Expected at least ${minimum} and a successful run.`);
  process.exit(1);
}
const { resolve } = require("node:path");
const suites = Array.isArray(result.testResults) ? result.testResults : [];
const missing = JSON.parse(expectedTestsJson).filter(({ path, fullName }) =>
  !suites.some((suite) => typeof suite?.name === "string" && resolve(suite.name) === resolve(path) &&
    Array.isArray(suite.assertionResults) && suite.assertionResults.some((test) =>
      test?.status === "passed" && test.fullName === fullName
    )
  )
);
if (missing.length) {
  for (const { path, fullName } of missing) {
    console.error(`Expected test did not pass in ${path}: ${fullName}`);
  }
  process.exit(1);
}
console.log(`Verified ${passed} passing tests.`);
CHECK_TEST_RESULTS
)
~~~

## Technology and components

- TypeScript modules run in Node.js for the local demo. ([package.json:1](../../examples/order-platform/package.json#L1-L5), [src/demo.ts:1](../../examples/order-platform/src/demo.ts#L1-L10))
- Orders and shipping jobs are held in memory. ([src/store.ts:7](../../examples/order-platform/src/store.ts#L7-L16), [src/shipping-queue.ts:5](../../examples/order-platform/src/shipping-queue.ts#L5-L15))

```mermaid
flowchart LR
    n_demo["Demo entry"]
    n_checkout["Checkout"]
    n_store["Order store"]
    n_queue["Shipping queue"]
    n_worker["Fulfillment worker"]
    n_demo --> n_checkout
    n_demo --> n_worker
    n_checkout --> n_store
    n_checkout --> n_queue
    n_worker --> n_queue
    n_worker --> n_store
```

- **Demo entry** · Wires checkout and fulfillment to the same store and queue. ([src/demo.ts:1](../../examples/order-platform/src/demo.ts#L1-L10))
- **Checkout** · Accepts paid orders and submits shipping jobs. ([src/checkout.ts:4](../../examples/order-platform/src/checkout.ts#L4-L11))
- **Order store** · Stores and looks up orders by ID. ([src/store.ts:7](../../examples/order-platform/src/store.ts#L7-L16))
- **Shipping queue** · Holds jobs and returns them in insertion order. ([src/shipping-queue.ts:5](../../examples/order-platform/src/shipping-queue.ts#L5-L15))
- **Fulfillment worker** · Reads the next job and prepares a label for a paid order. ([src/fulfillment.ts:4](../../examples/order-platform/src/fulfillment.ts#L4-L11))
- Demo entry → Checkout · Calls checkout with the sample order. ([src/demo.ts:6](../../examples/order-platform/src/demo.ts#L6-L9))
- Demo entry → Fulfillment worker · Runs fulfillment after checkout returns. ([src/demo.ts:8](../../examples/order-platform/src/demo.ts#L8-L10))
- Checkout → Order store · Saves the accepted order. ([src/checkout.ts:8](../../examples/order-platform/src/checkout.ts#L8))
- Checkout → Shipping queue · Enqueues a job with the order ID. ([src/checkout.ts:9](../../examples/order-platform/src/checkout.ts#L9))
- Fulfillment worker → Shipping queue · Pulls the next shipping job. ([src/fulfillment.ts:5](../../examples/order-platform/src/fulfillment.ts#L5-L6))
- Fulfillment worker → Order store · Looks up the order before making a label. ([src/fulfillment.ts:8](../../examples/order-platform/src/fulfillment.ts#L8-L11))

## Follow a paid order to fulfillment

The diagram describes the path found in source.

```mermaid
sequenceDiagram
    participant n_demo as Demo entry
    participant n_checkout as Checkout
    participant n_store as Order store
    participant n_queue as Shipping queue
    participant n_worker as Fulfillment worker
    n_demo->>n_checkout: Submit a paid order
    n_checkout->>n_store: Save the order by ID
    n_checkout->>n_queue: Enqueue a shipping job with the order ID
    n_checkout->>n_demo: Return accepted to the caller
    n_demo->>n_worker: Run the worker after checkout returns
    n_worker->>n_queue: Read the next shipping job
    n_worker->>n_store: Look up the order and check payment
    n_worker->>n_demo: Return the shipping label
```

1. Submit a paid order ([src/demo.ts:8](../../examples/order-platform/src/demo.ts#L8))
2. Save the order by ID ([src/checkout.ts:8](../../examples/order-platform/src/checkout.ts#L8), [src/store.ts:10](../../examples/order-platform/src/store.ts#L10-L12))
3. Enqueue a shipping job with the order ID ([src/checkout.ts:9](../../examples/order-platform/src/checkout.ts#L9))
4. Return accepted to the caller ([src/checkout.ts:10](../../examples/order-platform/src/checkout.ts#L10))
5. Run the worker after checkout returns ([src/demo.ts:8](../../examples/order-platform/src/demo.ts#L8-L10))
6. Read the next shipping job ([src/fulfillment.ts:5](../../examples/order-platform/src/fulfillment.ts#L5-L6))
7. Look up the order and check payment ([src/fulfillment.ts:8](../../examples/order-platform/src/fulfillment.ts#L8-L9))
8. Return the shipping label ([src/fulfillment.ts:11](../../examples/order-platform/src/fulfillment.ts#L11), [src/demo.ts:10](../../examples/order-platform/src/demo.ts#L10))

**Failure path.** Pending payment returns payment\_required before the order is saved or queued. ([src/checkout.ts:4](../../examples/order-platform/src/checkout.ts#L4-L10), [src/checkout.test.ts:16](../../examples/order-platform/src/checkout.test.ts#L16-L23))

## Business rules

- Only paid orders can enter fulfillment. The checkout guard runs before the write and enqueue, and the worker checks payment again before returning a label. ([docs/fulfillment.md:3](../../examples/order-platform/docs/fulfillment.md#L3), [src/checkout.ts:4](../../examples/order-platform/src/checkout.ts#L4-L10), [src/fulfillment.ts:8](../../examples/order-platform/src/fulfillment.ts#L8-L11))

## Feature status

Test evidence describes test source. This report has no recorded test runs, deployment records, or rollout records.

| Feature | Code in scope | Test source | Deployment | User availability |
| --- | --- | --- | --- | --- |
| Checkout to fulfillment | Implemented in the sample. ([src/checkout.ts:4](../../examples/order-platform/src/checkout.ts#L4-L11), [src/fulfillment.ts:4](../../examples/order-platform/src/fulfillment.ts#L4-L11)) | Tests cover paid and pending orders. ([src/checkout.test.ts:7](../../examples/order-platform/src/checkout.test.ts#L7-L23)) | Unknown | Unknown |
| Refund quote preview | Implemented behind a flag parameter. The demo has no rollout evidence. ([src/refunds.ts:3](../../examples/order-platform/src/refunds.ts#L3-L6), [docs/fulfillment.md:4](../../examples/order-platform/docs/fulfillment.md#L4)) | Unknown | Unknown | Unknown |

## Questions for the team

- Where does the deployed application get its refund preview flag?
- Which environment or customer group, if any, has the refund preview enabled?
