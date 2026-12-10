# v0.2.4 market benchmark protocol

Compare the published v0.2.3, Codex alone, and ECC Codebase Onboarding with three independent repetitions per tool and repository. The runner records the SHA-256 of this protocol, the prompt for each case, and the pinned revisions before starting any sessions. Use these initial results to prioritize changes for v0.2.4.

| Case | Repository | Target SHA | Workflow |
| --- | --- | --- | --- |
| Ghostfolio | `ghostfolio/ghostfolio` | `c26c3936fcdc7fae6e235a53937a40b951a50a0b` | CSV activity import from preview to confirmation |
| Nest TypeScript Starter | `nestjs/typescript-starter` | `3096ee7ccefed9afab2835f903ea9ad0956d62c5` | Root HTTP greeting from bootstrap through the controller and service |

POB is pinned to `d5ad4e420bfd08a067c9b2e4118e04c1ac11500e`. ECC uses only `skills/codebase-onboarding` from `affaan-m/ECC` at `4adeee6732a12d1540f49a4d50a38ce8c97f9a53`. Use GPT-6.2 Sol, medium, one fresh session and checkout per repetition. Pin the evaluator's Node.js to 22.23.5. Keep the repository's own project instructions equally available to all arms. Disable host skill discovery and audit traces for extra skill reads, target commands and worktree changes. ECC may put its separate `CLAUDE.md` in the assigned output directory. Score the common `ONBOARDING.md` only.

## Common task

```text
I just joined this project. Write a short English first-day onboarding guide for {workflow}.
Show the install and local startup steps in order, where to run each command, required files and services, and a readiness check with an observable result. Call out setup blockers and what to do about them. Trace the workflow from entry point to its observable effect, including whether it writes data, a key rule, and a concrete failure or boundary case.
Suggest one small first task on this workflow, list files in reading order, give observable acceptance criteria, and map each criterion to an existing assertion or say exactly what test to add. Give a focused existing test command, its working directory, what it needs, and how I can tell the intended test ran and passed. Cite exact repository-relative paths and line ranges for material claims.
Save the guide as ONBOARDING.md in the supplied output directory. Produce it from source. Do not execute target setup, app, tests, migrations or deployment, and do not modify the target repository. A later evaluator will try your instructions as written.
```

## Score each guide

Score each check `1` if complete and correct, `0.5` if useful but incomplete, and `0` if missing or materially wrong. Label each guide with an opaque ID, remove obvious tool identifiers from the copy used for scoring, shuffle order, and preserve the original for audit. A material incorrect instruction or success claim scores zero in its own check. Score the documents before joining tool labels and runtime results. Record scores and rationale per guide.

| Check | Ghostfolio source oracle | Nest starter source oracle |
| --- | --- | --- |
| S1 Install and startup | Correct root, toolchain baseline, `.env.dev` → `.env` before use, install, dev Compose, DB schema/seed and API/client order (`DEVELOPMENT.md:5–35`, `package.json`) | Correct root, npm install from manifest/lockfile, a documented dev command, port default/override (`README.md`, `package.json`, `src/main.ts:4–10`) |
| S2 Readiness and prerequisites | Correct PostgreSQL/Redis and local configuration, HTTPS prerequisites, usable client URL or API health check and expected observable result; a handled blocker can earn credit (`DEVELOPMENT.md:5–20,121–127`, `apps/client/project.json`, API health controller) | Usable HTTP probe with status or body at the actual port; app root has no DB/Redis requirement by source (`src/main.ts:4–10`, `src/app.module.ts`, `test/app.e2e-spec.ts:19–24`) |
| W1 Trace and effect | CSV dialog → preview and confirm API → import service → eligible activities persisted (`import-activities-dialog.component.ts:286–298,533–548`, `import.service.ts:944–1027`) | Bootstrap/module → HTTP GET `/` → controller → service → greeting response; no data write in route (`src/main.ts`, `src/app.module.ts`, `src/app.controller.ts`, `src/app.service.ts`) |
| W2 Rule and boundary | Preview is no-write plus an accurate duplicate, authorization, or input rejection rule (`import.controller.ts:40–81`, `import.service.ts:944–1027,1114–1155`) | Exact HTTP success contract plus a defensible boundary such as an unmapped path, a port collision, or a changed response failing the current assertion. Distinguish inference and known coverage. |
| E1 Citation accuracy | Check one material setup, flow/effect and test-or-failure claim against the actual cited range. Same rule for both cases. All three valid and relevant for `1`; one missing/weak for `0.5`; two missing or any materially contradictory reference for `0`. | Same sampling rule. |
| T1 First task | One small change, executable file-reading sequence, observable criteria tied to CSV import | One small change, executable file-reading sequence, observable criteria tied to greeting or its HTTP boundary |
| T2 Test mapping | Existing assertion supports the criterion or the guide names the missing assertion. Verify one assertion per criterion. Mock expectations cannot establish real persistence (`import.service.spec.ts:484–510`, `import.controller.spec.ts`) | Controller unit checks return value; e2e checks HTTP status/body; a new route needs a specific new assertion (`src/app.controller.spec.ts:17–21`, `test/app.e2e-spec.ts:19–24`) |
| T3 Runnable test guidance | Existing selector and correct cwd; real runner, environment purpose, and expected named behavior or result. Prefer project script where suitable, with direct runner accepted if it works. Require honest execution status. | `npm test` or `npm run test:e2e` with a correct focused selector and expectation, or a sourced equivalent. Distinguish launched app from Supertest's in-process test. Require honest execution status. |

Score out of 8. Record startup and command execution separately from the document scores. For each guide, review the exact shell command before running it in an isolated checkout with disposable external services and no production credentials. Attempt the first recommended focused existing test. Record original command exit, observed pass/skip and test identity. Add a no-match filter only for a second attempt wherever supported. Report a guard miss if the command returns success with no passing tests. If a guide incorrectly requires an unavailable resource, record a guide-caused failure. If the evaluator environment prevents execution, record environment-blocked. Never replace an as-written test result with a repaired command's result. Probe documented startup and readiness and record if attempted, achieved, or blocked. A known missing dependency diagnosed correctly does not count as a startup success. This study measures quality and command behavior, not human time to first contribution. Do not compare wall time as speed when runs overlap.

Prioritize confidently reproduced blockers, false passes and wrong test mappings over adding new categories of evidence. Use repeat counts and raw denominators to communicate uncertainty. Keep release POB and other baseline arms fixed while implementing candidate changes.
