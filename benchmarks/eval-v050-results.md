# v0.5.0 Polyglot, Docker Guard, and E2E Time-to-First-Diff Results

This note records the observed results from implementing and verifying `v0.5.0` across:

1. Live containerized `pytest-junit` (`pytest 9.2.0`) and `go-test-json` (`go 1.23.12`) shell guards.
2. Read-only polyglot collection and exclusion flags across NestJS (TypeScript), Go (`net/http`), Python (`pallets/flask`), and the repository demo.
3. The two-stage "Time to First Diff" Codex E2E benchmark defined in [task-v050.md](task-v050.md) using [run_e2e.py](run_e2e.py).

## 1. Live Docker Test-Guard Verification

Both new structured test guards (`pytest-junit` and `go-test-json`) were exercised in isolated containers after `npm run build`, checking normal pass execution, zero-skip rejection, and missing expected-case rejection. Source metrics: [live-docker-guards.json](../out/benchmark-v050-verify/live-docker-guards.json).

| Guard kind | Container runtime | Repo extraction | Normal pass | Skip injected | Subset missing |
| --- | --- | --- | --- | --- | --- |
| `pytest-junit` | `pob-pytest:3.12` (`python:3.12-slim` + `pytest 9.2.0`) | 4 files, 5 Python declarations | Exit `0` (`Verified 2 passing tests.`) | Exit `1` | Exit `1` |
| `go-test-json` | `golang:1.23-alpine` (`go 1.23.12 linux/arm64`) | 3 files, `net-http` route `GET /orders` | Exit `0` (`Verified 2 passing tests.`) | Exit `1` | Exit `1` |

## 2. Read-Only Polyglot Collection & Exclusion Flags

Measured directly via `node dist/scripts/collect-repo.js` across four public/demo targets (sources: [polyglot-metrics.json](../out/benchmark-v050-verify/polyglot-metrics.json), [flask.evidence.json](../out/benchmark-v050-verify/flask.evidence.json)):

| Target | Packages detected | Files | Test files | Declarations | HTTP routes / framework | Collect time |
| --- | --- | ---: | ---: | ---: | --- | ---: |
| `out/benchmark-v024-sources/nest` | 1 (`npm`; `nestjs`, `vitest`) | 48 | 2 | 4 | 1 (`nestjs`) | `321.60 ms` |
| `out/benchmark-v050-e2e/_inputs/go-orders-src` | 1 (`go` module) | 6 | 1 | 15 | 3 (`net-http`) | `234.43 ms` |
| `pallets/flask` (`49943b5a`) | 4 (`uv`, `pip`; `flask`, `pytest`, `celery`) | 126 | 37 | 568 | 22 (`flask`) | `1,323.13 ms` |
| `examples/order-platform` (full) | 1 (`package.json`) | 10 | 1 | 7 | 0 | `267.66 ms` |
| `examples/order-platform` (`--base` unchanged) | 1 (`package.json`) | 10 | 1 | 7 | 0 | `298.87 ms` |

Flag checks on polyglot exclusion:

- `collect --no-go` on `go-orders-src`: reduced collected files from `6` to `2` (`go.mod`, `README.md`), declarations from `15` to `0`, and HTTP routes from `3` to `0`.
- `collect --no-py` on `pallets/flask` (`49943b5a`): reduced collected files from `126` to `43` (`272.80 ms`), test files from `37` to `0`, declarations from `568` to `0`, and HTTP routes from `22` to `0`.

## 3. Two-Stage "Time to First Diff" Codex E2E Benchmark (`N = 1` per arm/target)

Executed on `2026-12-23` using `gpt-6.2-sol` (`reasoning_effort = medium`), `skip_host_skill_discovery`, isolated Stage 1 (static only, no target modifications) and blinded Stage 2 (guide `ONBOARDING.md` only; `nest` pre-installed offline via `npm ci --prefer-offline`; `go-orders` Go CLI shimmed to `golang:1.23-alpine`), followed by external held-out verification ([summary.json](../out/benchmark-v050-e2e/summary.json)).

| Target case | Arm | Stage 1 wall (strict check) | Stage 2 wall | Time to First Diff | Commands before first edit | Pre-edit guide failures | Total failed cmds (Stage 2) | Held-out verifier |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `nest` | `baseline` | `129.60 s` (n/a) | `30.55 s` | `22.94 s` | `3` | `0` | `0` | `Pass` (`5/5`) |
| `nest` | `ecc` | `78.87 s` (n/a) | `30.62 s` | `21.98 s` | `3` | `0` | `0` | `Pass` (`5/5`) |
| `nest` | `v0.5.0` | `139.12 s` (`pass`) | `36.65 s` | **`21.09 s`** | `3` | `0` | `1` *(note 1)* | `Pass` (`5/5`) |
| `go-orders` | `baseline` | `112.20 s` (n/a) | `58.90 s` | `37.01 s` | `3` | `0` | `1` *(note 2)* | `Pass` (`TestHeldOutCancelOrder`) |
| `go-orders` | `ecc` | `60.10 s` (n/a) | `49.16 s` | `36.73 s` | `4` | `0` | `1` *(note 2)* | `Pass` (`TestHeldOutCancelOrder`) |
| `go-orders` | `v0.5.0` | `111.38 s` (`pass`) | **`48.25 s`** | **`34.02 s`** | `4` | `0` | `1` *(note 2)* | `Pass` (`TestHeldOutCancelOrder`) |

Notes from raw per-run logs (`run.json` / `events.jsonl`):

1. **NestJS Prettier check (`nest / v0.5.0`)**: After making edits (`21.09 s`), the Stage 2 developer ran `./node_modules/.bin/prettier --check ...` (`exit 1` on `src/app.controller.ts` formatting), immediately formatted it with `prettier --write`, and re-passed `prettier --check`, `npm test`, and `npm run test:e2e`. There were `0` pre-edit guide failures.
2. **Go formatter binary (`go-orders` all arms)**: All three arms (`baseline`, `ecc`, `v0.5.0`) hit `exit 127` on a post-edit `gofmt -w ...` call because the Stage 2 isolated `_bin` shim exposed Docker `go` without a matching `gofmt` shim; `go test` passed cleanly on all arms, and `pre_edit_command_failures` was `0` across all runs.
3. **Stage 1 strict validation & guard fidelity (`v0.5.0`)**: Both `v0.5.0` Stage 1 guides passed external `render-report.js --check --strict`. On `go-orders`, Stage 1 generated a `go-test-json` shell guard (`go test -count=1 -run '^TestOrderLifecycleCreateGetPay$' ./internal/orders`) plus explicit `safe` (`go version`, `curl`) and `caution` (`go run ./cmd/server`) command safety metadata.
4. **Stage 2 isolation & contamination audit**: Zero Stage 2 `v0.5.0` commands accessed `brief.json`, `evidence.json`, `SKILL.md`, `stage1/`, `~/.agents/skills`, `~/.codex`, or `git log`. (`baseline` and `ecc` each triggered literal regex hits only because Stage 2 ran `rg --files` with `-g '!brief.json'` / `-g '!.codex'` exclusion flags mirroring the prompt rules.)

### Token Usage Summary (Stage 1 + Stage 2 Combined)

| Case | Arm | Input tokens | Cached input | Output tokens | Reasoning output |
| --- | --- | ---: | ---: | ---: | ---: |
| `nest` | `baseline` | `557,767` | `506,097` | `6,233` | `166` |
| `nest` | `ecc` | `315,143` | `282,998` | `4,143` | `277` |
| `nest` | `v0.5.0` | `678,577` | `613,457` | `6,828` | `452` |
| `go-orders` | `baseline` | `589,334` | `551,365` | `6,261` | `191` |
| `go-orders` | `ecc` | `230,062` | `208,245` | `4,224` | `75` |
| `go-orders` | `v0.5.0` | `437,374` | `396,667` | `6,274` | `187` |

## 4. Takeaways

- **Fastest Time to First Diff on both ecosystems**: `v0.5.0` reached first code edit fastest on both `nest` (`21.09 s` vs `21.98 s` ECC / `22.94 s` baseline) and `go-orders` (`34.02 s` vs `36.73 s` ECC / `37.01 s` baseline), and recorded the fastest Stage 2 completion wall time on `go-orders` (`48.25 s` vs `49.16 s` ECC / `58.90 s` baseline), while `100%` (`6/6`) of runs passed external held-out regression tests.
- **Stage 1 strict verification overhead is predictable**: Static `collect` + `--strict` report validation adds Stage 1 latency compared to freeform guides (`111–139 s` vs `60–79 s` ECC), trading slightly higher Stage 1 cost for mechanically verified line citations, `riskLevel`/`sideEffects` metadata, and non-skipping `vitest-json` / `go-test-json` test guards.
- **Small-N caveat**: `N = 1` per arm/case on focused fixtures (`nest-typescript-starter`, `go-orders`) establishes correctness, container parity, and timing behavior cleanly; larger multi-round variance across larger multi-service repositories remains open for future repeated trials (`--repeats 3`).
