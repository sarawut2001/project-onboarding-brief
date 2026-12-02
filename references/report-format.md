# Onboarding brief format

Lead with the information a developer can act on during their first day. Move the detailed architecture and workflow below the setup and first task.

| Part | Include |
| --- | --- |
| Project in a minute | User, goal, and scope |
| Run locally | Prerequisites, commands and working directories, how to check startup, and what to ask the team for |
| Your first task | A scoped goal, observable acceptance criteria, files in reading order, existing test commands, and tests to add |
| Technology and components | Roles, dependencies, and a component diagram |
| Follow one journey | Ordered interactions, data changes, and a meaningful failure path |
| Business rules | Checks and invariants, with the source that enforces or documents each one |
| Feature status | Optional code and rollout context when relevant to the request |
| Where to start | Optional extra reading |
| Questions for the team | Missing evidence and discrepancies worth resolving |

Each claim in the JSON has `text`, `status` (`observed` or `inferred`), and a nonempty `evidence` array. Each citation has `path` relative to the analyzed directory and inclusive one-based `startLine` and `endLine`. Reserve `observed` for facts directly supported by the cited material. An inference still needs a citation for the evidence that led to it.

Set `locale` to `th` for Thai headings or use `en` for English. Write claim text in the same language.

- `localSetup` contains shared `prerequisites`, `steps`, optional `verification`, and `blockers`. Use an empty `steps` array and explain what is missing when source does not support a startup command.
- Each startup step or readiness check can list `requirements` before its command. Each entry is a cited claim with a `kind` of `file`, `service`, or `configuration`. Add `askTeam` to say what the developer needs from the team. For `file`, supply the required `path` relative to the Git root, even if the report analyzes a subdirectory. The renderer checks for a file in the current checkout without reading its content and marks the command as blocked when the file is absent or cannot be verified. Cite the docs, ignore rules, or config code that establish why the file is needed.
- Use `service` for dependencies such as a running database or an existing external volume. Use `configuration` for setting names, supported local defaults, and inputs offered through a choice such as a root dotenv file or the process environment. Request credentials without including their values. The report asks the reader to confirm services and settings locally.
- `firstTask` contains `title`, `goal`, `criteria`, `files` in reading order, `tests`, and optional `blockers`. Each entry in `tests` runs cases that exist at the analyzed revision. Give it a unique lowercase `id` using letters, digits, or underscores, starting with a letter. Explain which dependencies or services a developer needs before running it.
- Each criterion is a claim about observable behavior. Set `verification` to `{"kind":"tests","ids":["test_id"]}` when the named tests verify the criterion. Cite the relevant assertions. Use `{"kind":"missing","reason":"…"}` for an uncovered criterion. Describe the new assertion and where to add it. The renderer lists these under **Tests to add**. Use an existing file or test case for the baseline command and leave future test names in the test plan.
- Each existing test needs a `resultCheck`. Use `{"kind":"jest-json","minimumPassed":1}` for a single Jest invocation, or a project script that passes appended `--json` and `--outputFile` arguments through to Jest. The generated shell block fails if Jest reports fewer passing tests, including when it skips every case. Set a higher threshold when the cited suite establishes the count. Use the runner's cache bypass when a cached task cannot produce a fresh JSON file. For other runners, use `{"kind":"summary","expected":"…"}` to tell the developer what to check in the test summary, such as the number of passed tests. The summary is a manual check.
- Each setup step, startup check, or test extends a claim with single-line `command` and `cwd` fields. Use `.` for the analyzed directory or an existing relative directory within the same Git working tree. Parent paths are allowed within that tree, including from a scoped folder to the Git root. Absolute paths and symlinks that point outside the tree fail validation. Commands are displayed for the reader.

Use `"formatVersion": 3` in new briefs. It requires `localSetup` and a `firstTask` with at least one criterion. If setup commands cannot be verified, leave `steps` empty and include a blocker. Older inputs, including version 2, still render with their original test sections.

The renderer uses component IDs for architecture connections and journey steps. It checks that citations point to file ranges in the inventory and that cited source bytes match the inventory. It marks inferences and produces links relative to the output file. On a dirty snapshot these links refer to the working copy. A matching digest and valid line range establish the location of the evidence. The author still needs to check whether the cited text supports the claim.

In this MVP the feature table describes the code and available test source. Deployment and user availability stay unknown. Keep facts from a successful test run or deployment record separate if supplementing the Markdown manually.

See [the demo brief](../examples/order-platform-brief.json) for a complete input.
