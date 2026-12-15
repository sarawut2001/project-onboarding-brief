# v0.2.5 integrity verification results

The v0.2.5 hardening release closes three integrity gaps present in v0.2.4:

1. `--strict` requires `expectedTests` on every `jest-json` and `vitest-json` check, and requires the test entry's `evidence` to cite every file listed in `expectedTests`.
2. `--strict` requires every test-linked acceptance criterion to cite a test file verified by its linked test entry.
3. `--check` verifies that each generated shell test guard remains intact as the single shell block under its `<a id="first-task-test-<id>"></a>` anchor (ignoring HTML comments).

All four adversarial mutations (`missing_expected_tests`, `wrong_citation`, `guard_removed`, and `guard_changed`) are also covered deterministically in CI by [check-demo-report-integrity.mjs](../tests/check-demo-report-integrity.mjs) and [evidence-report.test.ts](../tests/evidence-report.test.ts).

## Codex CLI study (Nest TypeScript Starter & Baseline, `gpt-6.2-sol`)

Using the [v0.2.4 public benchmark protocol](market-v024.md) and locked manifest SHA-256 `ae692c8c024a5a68c85564895cd49b42ba545cbd79cd73128b2c31c9c5597757` (`codex-cli 0.172.0`, GPT-6.2 Sol at medium effort, Node.js `v22.23.5` for command execution), **8 of 18** planned sessions completed before Codex workspace credit exhaustion (`Your workspace is out of credits`) blocked Ghostfolio v0.2.4/v0.2.5 and round-3 retries:

| Arm | Completed sessions | Wrong-case false passes | Missing `expectedTests` rejected (`--strict`) | Wrong test citation rejected (`--strict`) | Guard removed rejected (`--check`) | Guard changed rejected (`--check`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Codex alone | 4/6 (Ghostfolio R1–R2, Nest R1–R2) | 4/4 | — | — | — | — |
| POB v0.2.4 | 2/6 (Nest R1–R2) | 0/2 | 0/2 (`accepted`) | 0/2 (`accepted`) | 0/2 (`accepted`) | 0/2 (`accepted`) |
| POB v0.2.5 | 2/6 (Nest R1–R2) | 0/2 | **2/2** | **2/2** | **2/2** | **2/2** |

Both v0.2.5 Nest sessions rendered on the first `--strict` attempt against untouched collector output, passed `--check --strict` on the delivered `ONBOARDING.md`, passed `AppController (e2e) / (GET)` when executed as written, and exited `1` when redirected to `src/app.controller.spec.ts`.

## Separate Gemini verification on Ghostfolio (`c26c3936`)

To verify the same integrity rules and Jest command execution on Ghostfolio while Codex workspace credits remained exhausted, one fresh isolated pair of runs (`v0.2.4` vs pinned `v0.2.5`) was executed with **Gemini 4 Hydrogen** against `ghostfolio/ghostfolio` at `c26c3936fcdc7fae6e235a53937a40b951a50a0b` and evaluated on Node.js `v22.23.5`. These single-run Gemini results are kept separate from the Codex counts above:

| Check | POB v0.2.4 | POB v0.2.5 |
| --- | --- | --- |
| Links / out-of-bounds links | 210 links, 0 bad | 238 links, 0 bad |
| Pristine inventory + `--strict` replay + `--check --strict` | Pass | Pass |
| `ImportService` guard as-written (`Verified 13 passing tests.`) | Exit 0 | Exit 0 |
| Wrong-suite execution (`activities.service.spec.ts`, 39 passing >= 13) | Exit 1 (`Expected test did not pass`) | Exit 1 (`Expected test did not pass`) |
| Missing `expectedTests` mutation (`--strict`) | Accepted (exit 0) | Rejected (exit 1) |
| Wrong criterion test file (`app.module.spec.ts`, `--strict`) | Accepted (exit 0) | Rejected (exit 1) |
| Guard replaced with `npm test` (`--check`) | Accepted (exit 0) | Rejected (exit 1) |
| Guard `process.exit(1)` -> `process.exit(0)` (`--check`) | Accepted (exit 0) | Rejected (exit 1) |
