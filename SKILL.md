---
name: project-onboarding-brief
description: Help developers get started in an unfamiliar repository with a short project overview, local setup steps, and a first task with exact files and tests. Use for developer onboarding, tracing a feature, or finding where to start on a task. The bundled collector supports local Git repositories with TypeScript source.
---

# Project onboarding brief

Start with three answers a new developer can use immediately. Explain the project in one short paragraph, show how to get it running locally, and offer a small first task with a reading order, acceptance criteria, and targeted tests. If the user gives a task, use it. Otherwise choose one representative workflow and label the task as a suggestion.

The bundled collector and renderer use Git and Node.js 22.12 or newer.

1. Identify the target repository or subdirectory. Run the collector on that scope. From the skill folder, use `npm ci` for setup, `npm run build` to compile, and `npm run collect -- <target> <evidence.json>`. If the helpers are unavailable, use file reads and Git and apply the same reporting rules.
2. Build local setup from the README, manifests, and entry points. Give each command an existing working directory relative to the analyzed folder and within the same Git working tree. Include prerequisites the developer may need to get from the team and a check that shows startup worked. Note when startup applies migrations or seeds. List commands supported by source and keep missing inputs under things to confirm.
3. Trace one workflow. For an HTTP boundary, compare the client method and path with the proxy or rewrite and the server's prefix and route. Follow the handler into the service, point out one enforced rule and a meaningful failure path, and note where data changes. Use imports to find code and cite the real call sites and conditions for behavior.
4. Give the first task one goal, files in reading order, and observable acceptance criteria. Link each criterion to a focused test whose assertions cover that behavior, or explain the gap. Distinguish tests that require a database or another service. Describe test coverage from source and record actual runs separately. Execute target commands only when the user asks for execution.
5. Author new briefs with `formatVersion: 2` using [the report format](references/report-format.md). Reread the decisive lines for claims about startup, routes, rules, and test assertions. Flag conflicts and unresolved steps. Keep deployment detail for requests about delivery or when it affects the first task. Render with `npm run report -- <target> <evidence.json> <brief.json> <output.md>` and use the user's language.

For a walkthrough of the format, see [the sample brief input](examples/order-platform-brief.json).
