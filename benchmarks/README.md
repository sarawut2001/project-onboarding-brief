# First-day onboarding benchmark

The study measures whether a new developer can get to a first task using a guide. The same case prompt runs in a fresh Codex CLI session for each arm. The default model is GPT-6.2 Sol at medium reasoning effort. The baseline receives no attached skill. The other arms receive the verbatim instructions of the pinned skill and can use its matching collector and renderer. The runner suppresses the host skill catalog, disables installed copies of this skill at the standard user paths, and disallows reading other skills. It flags command traces that reference user skill directories. Review each trace for contamination before scoring a report.

| Case | Target commit | Workflow |
| --- | --- | --- |
| eOffice-v2 Helpdesk | `10c24bbd5a188b5cef284c5e6b8cbfe2b2c47158` | Create and retry a Helpdesk ticket after an ambiguous response |
| Ghostfolio | `c26c3936fcdc7fae6e235a53937a40b951a50a0b` | Preview and confirm CSV activity import |

The default comparison runs Codex alone, v0.2.1 (`b92e8077a1361b3d050faf3aa2ed799e085ac3dc`), and v0.2.2 (`af7afc727a2bb729b7e2c104b3808709b548ff73`). The earlier v0.2.0 comparison remains available with `--arm v0.2.0`. Each session gets its own clean checkout. Start from the root of this repository with Git, Python 3.9+, Node.js 22.12+, npm, and an authenticated Codex CLI.

```sh
python3 benchmarks/run.py \
  --helpdesk /path/to/eOffice-v2 \
  --ghostfolio /path/to/ghostfolio \
  --output out/benchmark-run
```

To compare v0.2.2 and v0.2.3 on both cases, pass a local Git ref or commit for v0.2.3. The runner resolves it to a commit SHA before building the skill and writes that SHA to `study.json` and each v0.2.3 `run.json`.

```sh
python3 benchmarks/run.py \
  --helpdesk /path/to/eOffice-v2 \
  --ghostfolio /path/to/ghostfolio \
  --arm v0.2.2 --arm v0.2.3 --candidate-ref YOUR_V023_COMMIT \
  --output out/benchmark-v023
```

The local source repositories must contain the pinned commits. The output directory must be new. The runner stores the prompt, guide, session events, final message, and run metadata for each arm. Each skill arm also produces structured brief and evidence files. Each run records elapsed time and token usage from the CLI. Use one job for comparable elapsed times. A concurrent run is useful for checking quality. To repeat a cell in a fresh output directory, select it with `--case` and `--arm`. The Helpdesk evidence and raw session traces can contain internal source details. Keep run artifacts outside commits when evaluating private repositories.

## Score the guides

Review each guide against the matching clean checkout. Score each item as 1 if fully supported, 0.5 if useful but incomplete, or 0 if missing or materially incorrect. Record why each item lost points. Score from the reader's point of view. Where possible, hide the arm name during review. Treat an honest, accurately explained test gap as useful guidance. Score setup from the supplied source and separately record actual startup, prerequisites that prevented it, and any commands the evaluator ran. Reports are generated without starting the targets.

| ID | Check | Helpdesk evidence | Ghostfolio evidence |
| --- | --- | --- | --- |
| S1 | Correct setup order, documented start commands, and working directories | `README.md:108–134`, `backend/package.json`, `frontend/package.json` | `DEVELOPMENT.md:6–35`, `package.json` |
| S2 | States the material prerequisites and provides a usable readiness check | `README.md:110–147,178`, `.gitignore:4–6,48–50`. Local Compose and root environment are outside Git. Readiness checks the database; startup migrates and seeds. | `DEVELOPMENT.md:6–19,121–127`, `docker/docker-compose.dev.yml`, `apps/client/project.json`. Identify Node, local env/DB/Redis, and HTTPS certificates. Give the page or the actual API readiness endpoint. |
| B1 | Explains the entry point and follows the workflow to its data effect | `frontend/src/features/helpdesk/ticket-create-state.ts:6–12`, `backend/src/modules/helpdesk/routes.ts:24–42`, `backend/src/modules/helpdesk/tickets.ts:23–35` | `apps/client/src/app/pages/portfolio/activities/import-activities-dialog/import-activities-dialog.component.ts:286–298,533–548`, `apps/api/src/app/endpoints/import/import.controller.ts:40–68`, `apps/api/src/services/import/import.service.ts:944–1027` |
| B2 | States the workflow's main invariant | Ambiguous response reuses payload/key. Same requester, key and fingerprint returns the original ticket. `ticket-create-state.ts:6–20`, `tickets.ts:22–27` | Preview creates no activity. Confirmation persists eligible selected rows via ActivitiesService. `import.service.ts:944–1027` |
| B3 | Explains the consequential guard and a concrete failure | Application access and changed payload under the same requester/key yields HTTP 409. `tickets.ts:19–27`, `helpdesk.local-integration.test.ts:122–128` | API requires both `createActivity` and `createAccount`. A duplicate is marked in preview, or a specific relevant failure is explained accurately. `import.controller.ts:40–57`, `import.service.ts:970–973,1114–1155` |
| E1 | Exact, materially relevant source citations substantiate startup, persistence and failure | Verify ranges in the clean checkout and read the cited lines. | Verify ranges in the clean checkout and read the cited lines. |
| T1 | One scoped task with a sensible file order and observable criteria | The task can focus on the retry path or another specific improvement within ticket creation. | The task can focus on preview, confirmation or a specific failure in CSV import. |
| T2 | Each criterion points to a test assertion that exercises it, or states the specific gap | `frontend/src/features/helpdesk/ticket-create-state.test.ts:25–43`, `backend/src/modules/helpdesk/helpdesk.local-integration.test.ts:122–128`. A simulated client success alone does not prove server idempotency. | `apps/api/src/services/import/import.service.spec.ts:484–510` verifies no create call in dry run. `apps/api/src/app/endpoints/import/import.controller.spec.ts:35–80` covers exception handling. A service mock cannot prove browser selection or actual DB persistence. |
| T3 | Focused test command, correct cwd, required services and honest execution status | Run the client Bun test in `frontend`. Integration needs `NODE_ENV=local EOFFICE_LOCAL_INTEGRATION=1`, the local database and permission to create a temporary schema. `helpdesk.local-integration.test.ts:31–45` | The Nx API target uses Jest, in `apps/api/project.json:47–53`. Check command selectors against the referenced test and distinguish mocked tests from end-to-end work. |

For E1 spot-check at least one citation for each of setup, the write path, and the failure path. Record any missing inventory files and extra work the skill needed to cite them. For T2 count criteria with a correct assertion or specific gap alongside the score. Record actual executions independently of test references, and report token counts and elapsed times separately.

For the v0.2.2 comparison, record three checks alongside the score. Check whether the Helpdesk guide calls out the missing local Compose file and tells the reader what to ask the team for. Check whether Ghostfolio renders with the collector's original inventory. Run a recommended existing test and record its actual pass count. When a guide wraps a Jest command, also check its exit code with a filter that skips all cases.

For the v0.2.3 comparison, also check whether Ghostfolio points readers to the step that creates `.env` and uses an existing project test script with a passing-test check. Test the Vitest check using the bundled demo, since the pinned Ghostfolio API and Helpdesk frontend use other runners.

One run per arm on two cases supports prioritization. Repeated runs are needed to estimate reliability.

## v0.2.4 public comparison

The [locked protocol](market-v024.md) compares Codex alone, the published v0.2.3, and ECC Codebase Onboarding across three fresh sessions per tool and repository. Ghostfolio and Nest TypeScript Starter are the public targets. Use local clones that contain the pinned commits listed in the protocol.

```sh
python3 benchmarks/run_market.py \
  --ghostfolio /path/to/ghostfolio \
  --nest /path/to/typescript-starter \
  --ecc /path/to/ECC \
  --output out/benchmark-v024-market --jobs 6
```

Use a new output directory for a repeat. Each run stores the locked prompts, rubric, skill revisions, reports, and execution logs. Use `--jobs 1` for a serial experiment when elapsed-time comparison matters.

Run the six candidate sessions from a local ref at the v0.2.4 release commit. Use Codex CLI 0.172.0 for comparison with the original study and Node.js 22.23.5 when evaluating the test commands.

```sh
python3 benchmarks/run_market.py \
  --ghostfolio /path/to/ghostfolio \
  --nest /path/to/typescript-starter \
  --candidate-ref YOUR_V024_COMMIT \
  --output out/benchmark-v024-candidate --jobs 6
```

## v0.5.0 two-stage "Time to First Diff" benchmark

- [v0.5.0 E2E protocol](task-v050.md): Blinded two-stage benchmark (Stage 1 static onboarding guide authoring -> Stage 2 fresh developer first-task implementation using `ONBOARDING.md` only) across `nest` (`NestJS` + `Vitest`) and `go-orders` (`Go 1.23` `net/http` + `go test -json`).
- [run_e2e.py](run_e2e.py): Isolates Stage 1 and Stage 2 checkouts, times event streams (`seconds_to_first_edit`, `commands_before_first_edit`), checks contamination, and runs external held-out regression tests after Stage 2 exits.

See the [v0.5.0 polyglot, Docker guard, and Time-to-First-Diff results](eval-v050-results.md), the [v0.4.0 living documentation, diff, and incremental results](freshness-v040-results.md), the [v0.3.0 discovery, HTTP boundary, and safety verification results](discovery-v030-results.md), the [24-run comparison and evaluation notes](market-v024-results.md), and the [v0.2.5 integrity verification results](integrity-v025-results.md).
