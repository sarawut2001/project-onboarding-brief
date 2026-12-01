---
name: project-onboarding-brief
description: Create an evidence-backed onboarding brief for developers joining an unfamiliar codebase. Use when asked to explain project architecture, tech stack, data flow, business rules, feature status, or where a new contributor should start. The bundled collector supports local Git repositories with TypeScript source.
---

# Project onboarding brief

Give a new developer enough context to follow one business journey, find the code that implements it, and tell which feature states the available evidence supports.

The bundled collector and renderer use Git and Node.js 22.12 or newer.

1. Identify the target repository or subdirectory. Run the collector on that scope. From the skill folder, use `npm ci` for setup, `npm run build` to compile, and `npm run collect -- <target> <evidence.json>`. If the helpers are unavailable, use file reads and Git and apply the same reporting rules.
2. Use the inventory to find the manifest, entry points, storage, tests, and domain docs. Read the underlying files. Check relevant HTML templates for UI wiring, CSV fixtures for sample input, and shell scripts for startup behavior. Import relationships are leads, and the sequence diagram needs call sites or other evidence for each step.
3. Follow one business journey through its entry point, boundaries, data changes, and a material failure path. Record separate observations when source, tests, and docs disagree. Quote the team's recorded rationale when available and leave undocumented rationale as an open question.
4. Write the brief using [the report format](references/report-format.md). Cite the actual file and line range for each claim. Distinguish test source from a test run, and treat deployment and user availability as unknown unless current evidence for the relevant environment or rollout accompanies the brief.
5. When using the bundled format, validate citations and render with `npm run report -- <target> <evidence.json> <brief.json> <output.md>`. If a source changed, collect again and recheck the affected claims. Write the report in the user's language.

For a walkthrough of the format, see [the sample brief input](examples/order-platform-brief.json).
