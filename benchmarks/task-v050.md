# v0.5.0 two-stage "Time to First Diff" benchmark protocol

This benchmark extends [run.py](run.py) and [market-v024.md](market-v024.md) from document-only scoring to **Task-Level End-to-End Developer Execution**.

Each target and arm runs in two isolated stages using fresh ephemeral `codex exec` sessions with host skill discovery disabled and clean checkouts:

1. **Stage 1 (Guide Authoring — static analysis only)**:
   - Produces `ONBOARDING.md` in an external output directory without running target setup, builds, apps, or tests, and without modifying the target worktree.
   - `baseline` receives no skill.
   - `v0.5.0` receives the pinned `project-onboarding-brief` skill (`SKILL.md`, `collect`, `report --strict`) and also writes `evidence.json` and `brief.json`.
   - Optional `--ecc` receives `affaan-m/ECC` (`skills/codebase-onboarding/SKILL.md`).
2. **Stage 2 (Blinded First-Task Developer Session — Time to First Diff)**:
   - Starts in a fresh runnable checkout of the exact same target revision (`node_modules` pre-installed via `npm ci --prefer-offline`; Go CLI shimmed to `--network none` `golang:1.23-alpine` for `go` and `gofmt`; Python/Pytest shimmed to `--network none` `pob-fastapi:3.12` containing `fastapi`, `httpx`, and `pytest`).
   - Receives **only** the Stage 1 `ONBOARDING.md` copy and the scoped task prompt below.
   - Forbidden from reading `SKILL.md`, `brief.json`, `evidence.json`, Stage 1 logs, `~/.agents`, `~/.codex`, or `git log` history.
   - Allowed to read files, edit target source/tests, and run local build/test commands up to `--timeout`.

## Target cases

| Case | Ecosystem | Revision / Fixture | Stage 1 Workflow | Stage 2 First Task |
| --- | --- | --- | --- | --- |
| `nest` | TypeScript (`NestJS` + `Vitest`) | `nestjs/typescript-starter` @ `3096ee7ccefed9afab2835f903ea9ad0956d62c5` | Root `GET /` greeting from bootstrap through controller and service | Add optional `?name=<value>` query param on `GET /`: return `"Hello, <trimmed>!"` when non-empty, keep `"Hello World!"` when missing or whitespace-only, and add unit/e2e coverage |
| `go-orders` | Go `1.23` (`net/http` + `go test -json`) | Deterministic self-contained Go stdlib order HTTP service fixture (`5f96fffc`) | Order creation (`POST /orders`), retrieval (`GET /orders/{id}`), and payment (`POST /orders/{id}/pay`) across `cmd/server/main.go` and `internal/orders` | Add `POST /orders/{id}/cancel`: return `404` if missing, `409` if `status == "paid"`, otherwise set `"canceled"` and return `200`, plus tests |
| `fastapi-orders` | Python `3.12` (`FastAPI` + `pytest`) | Deterministic multi-router FastAPI order HTTP service fixture (`909e3716`) | Order creation (`POST /api/v1/orders`), retrieval (`GET /api/v1/orders/{order_id}`), and payment (`POST /api/v1/orders/{order_id}/pay`) across `app/main.py`, `app/routers/orders.py`, and `app/store.py` | Add `POST /api/v1/orders/{order_id}/cancel`: return `404` if missing, `409` if `status == "paid"`, otherwise set `"canceled"` and return `200`, plus `tests/test_orders.py` coverage |

## Objective metrics collected per Stage 2 run

1. **Task & Held-Out Pass (`held_out_passed`)**: External verifier runs both the repository's existing test suite and a blinded held-out regression test injected after Stage 2 exits (independent of agent claims).
2. **Time to First Valid Diff (`seconds_to_first_edit`, `commands_before_first_edit`)**: Measured from Stage 2 session start to the first file modification (`file_change` event or edit command in `events.jsonl`), distinguishing onboarding ramp-up from implementation/debugging time. Also aggregated per `(case, arm)` with `min`, `median`, `mean`, `max`, and `stdev` across `--repeats`.
3. **Guide Accuracy Failures (`guide_command_failures`)**: Commands in Stage 2 that exit non-zero before or after the first diff, audited alongside `pre_edit_command_failures` and raw command logs in `run.json`.
4. **Total Wall Time & Token Usage**: `wall_seconds`, `input_tokens`, `cached_input_tokens`, and `output_tokens` across both Stage 1 and Stage 2.
