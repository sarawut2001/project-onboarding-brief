# Onboarding brief format

Lead with the information a developer can act on during their first day. Move the detailed architecture and workflow below the setup and first task.

| Part | Include |
| --- | --- |
| Project in a minute | User, goal, and scope |
| Run locally | Prerequisites, commands and working directories, how to check startup, and what to ask the team for |
| Your first task | A scoped goal, a short list of files in reading order, and targeted tests with their prerequisites |
| Technology and components | Roles, dependencies, and a component diagram |
| Follow one journey | Ordered interactions, data changes, and a meaningful failure path |
| Business rules | Checks and invariants, with the source that enforces or documents each one |
| Feature status | Optional code and rollout context when relevant to the request |
| Where to start | Optional extra reading |
| Questions for the team | Missing evidence and discrepancies worth resolving |

Each claim in the JSON has `text`, `status` (`observed` or `inferred`), and a nonempty `evidence` array. Each citation has `path` relative to the analyzed directory and inclusive one-based `startLine` and `endLine`. Reserve `observed` for facts directly supported by the cited material. An inference still needs a citation for the evidence that led to it.

Set `locale` to `th` for Thai headings or use `en` for English. Write claim text in the same language.

- `localSetup` contains `prerequisites`, `steps`, optional `verification`, and `blockers`. Use an empty `steps` array and explain what is missing when source does not support a startup command.
- `firstTask` contains `title`, `goal`, `files` in reading order, `tests`, and optional `blockers`. Use an empty `tests` array when no relevant test was found. Explain what must be prepared before running tests that require external services.
- Each step, verification, or test extends a claim with single-line `command` and `cwd` fields. Use `.` for the analyzed root and a directory relative to it otherwise. These commands are shown for the reader. Include evidence for both the command or test and the behavior it covers.

The setup and first-task fields are optional for older brief inputs. Use both in new onboarding guides.

The renderer uses component IDs for architecture connections and journey steps. It checks that citations point to file ranges in the inventory and that cited source bytes match the inventory. It marks inferences and produces links relative to the output file. On a dirty snapshot these links refer to the working copy. A matching digest and valid line range establish the location of the evidence. The author still needs to check whether the cited text supports the claim.

In this MVP the feature table describes the code and available test source. Deployment and user availability stay unknown. Keep facts from a successful test run or deployment record separate if supplementing the Markdown manually.

See [the demo brief](../examples/order-platform-brief.json) for a complete input.
