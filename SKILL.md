---
name: project-onboarding-brief
description: Help developers get started in an unfamiliar repository with a short project overview, local setup steps, and a first task with exact files and tests. Use for developer onboarding, tracing a feature, or finding where to start on a task. The bundled collector supports local Git repositories with TypeScript source.
---

# Project onboarding brief

Start with three answers a new developer can use immediately. Explain the project in one short paragraph, show how to get it running locally, and offer a small first task with a reading order, acceptance criteria, and targeted tests. If the user gives a task, use it. Otherwise choose one representative workflow and label the task as a suggestion.

The bundled collector and renderer use Git and Node.js 22.12 or newer.

1. Identify the target repository or subdirectory. Run the collector on that scope. From the skill folder, use `npm ci` for setup, `npm run build` to compile, and `npm run collect -- <target> <evidence.json>`. If the helpers are unavailable, use file reads and Git and apply the same reporting rules.
2. Build local setup from the README, manifests, and entry points. Give each command its working directory and list the files, services, and settings it needs. Declare files that a documented setup step creates so later commands can link back to it. For external inputs, say what to request from the team. For settings, cite names and documented local defaults without reading private dotenv values. Note startup migrations or seeds and give a readiness check.
3. Trace one workflow. For an HTTP boundary, compare the client method and path with the proxy or rewrite and the server's prefix and route. Follow the handler into the service, point out one enforced rule and a meaningful failure path, and note where data changes. Use imports to find code and cite the real call sites and conditions for behavior.
4. Give the first task one goal, files in reading order, and observable acceptance criteria. Read the decisive assertion lines (`expect(...)`, mocks, status codes) before linking a criterion to a test ID. Cite the assertion's test file in the criterion and its linked test entry. Use `{"kind":"missing","reason":"…"}` for an uncovered criterion. Prefer a suitable script from the project manifest and use its documented arguments. Use the structured npm command when applicable. For Jest or Vitest, specify `resultCheck.expectedTests` with the cited files and exact runner `fullName` values, including parent suites. Describe service prerequisites and record actual runs separately. Execute target commands only when the user asks for execution.
5. Author new briefs with `formatVersion: 3` using [the report format](references/report-format.md). Reread the decisive lines for claims about startup, routes, rules, and test assertions. Flag conflicts and unresolved steps. Keep deployment detail for requests about delivery or when it affects the first task. Render with `npm run report -- <target> <evidence.json> <brief.json> <output.md> --strict` and use the user's language.
6. When polishing the Markdown, keep the full snapshot line, local setup heading, and setup commands. Keep preparation anchors and links with their respective steps. Preserve each generated test guard as the single shell block at its test anchor. Edit the brief and rerender when a test command or expected case needs to change. After the last edit, run the report command with `--check --strict` and correct any reported problems before sharing it.

For a walkthrough of the format, see [the sample brief input](examples/order-platform-brief.json).
