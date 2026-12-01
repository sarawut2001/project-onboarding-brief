# Onboarding brief format

The opening should tell a new developer what the project does, who uses it, and which Git scope the brief covers. Use the rest of the page to explain one journey and give a short reading order.

| Part | Include |
| --- | --- |
| Project in a minute | User, goal, and scope |
| Technology and components | Roles, dependencies, and a component diagram |
| Follow one journey | Ordered interactions, data changes, and a meaningful failure path |
| Business rules | Checks and invariants, with the source that enforces or documents each one |
| Feature status | Code, test source, deployment, and user availability in separate columns |
| Where to start | A short reading order with a reason for each file |
| Questions for the team | Missing evidence and discrepancies worth resolving |

Each claim in the JSON has `text`, `status` (`observed` or `inferred`), and a nonempty `evidence` array. Each citation has `path` relative to the analyzed directory and inclusive one-based `startLine` and `endLine`. Reserve `observed` for facts directly supported by the cited material. An inference still needs a citation for the evidence that led to it.

The renderer uses component IDs for architecture connections and journey steps. It checks that citations point to file ranges in the inventory and that cited source bytes match the inventory. It marks inferences and produces links relative to the output file. On a dirty snapshot these links refer to the working copy. A matching digest and valid line range establish the location of the evidence. The author still needs to check whether the cited text supports the claim.

In this MVP the feature table describes the code and available test source. Deployment and user availability stay unknown. Keep facts from a successful test run or deployment record separate if supplementing the Markdown manually.

See [the demo brief](../examples/order-platform-brief.json) for a complete input.
