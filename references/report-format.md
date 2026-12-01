# Onboarding brief format

Lead with the information a developer can act on during their first day. Move the detailed architecture and workflow below the setup and first task.

| Part | Include |
| --- | --- |
| Project in a minute | User, goal, and scope |
| Run locally | Prerequisites, commands and working directories, how to check startup, and what to ask the team for |
| Your first task | A scoped goal, observable acceptance criteria, files in reading order, and targeted tests with their prerequisites |
| Technology and components | Roles, dependencies, and a component diagram |
| Follow one journey | Ordered interactions, data changes, and a meaningful failure path |
| Business rules | Checks and invariants, with the source that enforces or documents each one |
| Feature status | Optional code and rollout context when relevant to the request |
| Where to start | Optional extra reading |
| Questions for the team | Missing evidence and discrepancies worth resolving |

Each claim in the JSON has `text`, `status` (`observed` or `inferred`), and a nonempty `evidence` array. Each citation has `path` relative to the analyzed directory and inclusive one-based `startLine` and `endLine`. Reserve `observed` for facts directly supported by the cited material. An inference still needs a citation for the evidence that led to it.

Set `locale` to `th` for Thai headings or use `en` for English. Write claim text in the same language.

- `localSetup` contains `prerequisites`, `steps`, optional `verification`, and `blockers`. Use an empty `steps` array and explain what is missing when source does not support a startup command.
- `firstTask` contains `title`, `goal`, `criteria`, `files` in reading order, `tests`, and optional `blockers`. Give each test a unique lowercase `id` using letters, digits, or underscores, starting with a letter. Explain what must be prepared before running tests that require external services.
- Each criterion is a claim about observable behavior. Set `verification` to `{"kind":"tests","ids":["test_id"]}` to cite test commands listed in the brief. Cite the relevant assertions in the criterion's evidence. When there is no supporting test, use `{"kind":"missing","reason":"…"}` to explain the gap. The report links criteria to their test commands.
- Each setup step, startup check, or test extends a claim with single-line `command` and `cwd` fields. Use `.` for the analyzed directory or an existing relative directory within the same Git working tree. Parent paths are allowed within that tree, including from a scoped folder to the Git root. Absolute paths and symlinks that point outside the tree fail validation. Commands are displayed for the reader.

Use `"formatVersion": 2` in new briefs. It requires `localSetup` and a `firstTask` with at least one criterion. If setup commands cannot be verified, leave `steps` empty and include a blocker. Older inputs without a format version still render with their existing sections.

The renderer uses component IDs for architecture connections and journey steps. It checks that citations point to file ranges in the inventory and that cited source bytes match the inventory. It marks inferences and produces links relative to the output file. On a dirty snapshot these links refer to the working copy. A matching digest and valid line range establish the location of the evidence. The author still needs to check whether the cited text supports the claim.

In this MVP the feature table describes the code and available test source. Deployment and user availability stay unknown. Keep facts from a successful test run or deployment record separate if supplementing the Markdown manually.

See [the demo brief](../examples/order-platform-brief.json) for a complete input.
