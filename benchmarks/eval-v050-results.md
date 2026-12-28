# v0.5.0 Polyglot, Docker Guard, and E2E Time-to-First-Diff Results

This note records the observed results from implementing and verifying `v0.5.0` across:

1. Live containerized `pytest-junit` (`pytest 9.2.0`) and `go-test-json` (`go 1.23.12`) shell guards.
2. Read-only polyglot collection and exclusion flags across NestJS (TypeScript), Go (`net/http`), Python (`pallets/flask`), and the repository demo.
3. The two-stage "Time to First Diff" Codex E2E benchmark defined in [task-v050.md](task-v050.md) using [run_e2e.py](run_e2e.py).

## 1. Live Docker Test-Guard Verification

Both new structured test guards (`pytest-junit` and `go-test-json`) were exercised in isolated containers after `npm run build`, checking normal pass execution, zero-skip rejection, and missing expected-case rejection. Local gitignored metrics artifact: `out/benchmark-v050-verify/live-docker-guards.json`.

| Guard kind | Container runtime | Repo extraction | Normal pass | Skip injected | Subset missing |
| --- | --- | --- | --- | --- | --- |
| `pytest-junit` | `pob-pytest:3.12` (`python:3.12-slim` + `pytest 9.2.0`) | 4 files, 5 Python declarations | Exit `0` (`Verified 2 passing tests.`) | Exit `1` | Exit `1` |
| `go-test-json` | `golang:1.23-alpine` (`go 1.23.12 linux/arm64`) | 3 files, `net-http` route `GET /orders` | Exit `0` (`Verified 2 passing tests.`) | Exit `1` | Exit `1` |

## 2. Read-Only Polyglot Collection & Exclusion Flags

Measured directly via `node dist/scripts/collect-repo.js` across four public/demo targets (local gitignored artifacts: `out/benchmark-v050-verify/polyglot-metrics.json`, `out/benchmark-v050-verify/flask.evidence.json`):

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

Executed on `2026-12-23` using `gpt-6.2-sol` (`reasoning_effort = medium`), `skip_host_skill_discovery`, isolated Stage 1 (static only, no target modifications) and blinded Stage 2 (guide `ONBOARDING.md` only; `nest` pre-installed offline via `npm ci --prefer-offline`; `go-orders` Go CLI shimmed to `golang:1.23-alpine`), followed by external held-out verification (local gitignored artifact: `out/benchmark-v050-e2e/summary.json`).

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

## 4. Three-Repeat Hardening & FastAPI E2E Benchmark (`N = 3`, `27` runs)

Executed on `2026-12-28` (`v0.5.1` tree with `vitest 5.1.2` + `run_e2e.py` Phase C3) across **3 cases × 3 arms × 3 rounds (`27` isolated two-stage pairs = `54` Codex CLI turns)** using `gpt-6.2-sol` (`reasoning_effort = medium`), `--jobs 3`, offline Docker shims (`golang:1.23-alpine` exposing both `go` and `gofmt`; `pob-fastapi:3.12` exposing `pytest`, `python`, and `python3` with `--network none`), and updated shell-quote contamination filtering (`summary.json` under local gitignored `out/benchmark-v050-c3-e2e/summary.json`).

| Case | Arm | Stage 1 strict (`n/N`) | Stage 1 mean (`sd`) | Stage 2 mean (`sd`) | Time to First Diff mean / med (`sd`) | Avg cmds pre-edit | Non-zero cmds pre / total | Held-out (`n/N`) | Contam hits |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- | ---: |
| `nest` | `baseline` | n/a (`3/3` clean) | `129.98 s` (`25.81`) | `39.35 s` (`3.29`) | `23.51 s` / `23.02 s` (`1.83`) | `3.0` | `0 / 3` | `3/3` | `0` |
| `nest` | `ecc` | n/a (`3/3` clean) | `71.15 s` (`2.46`) | `41.64 s` (`5.22`) | `23.05 s` / `23.59 s` (`0.95`) | `3.0` | `1 / 4` | `3/3` | `0` |
| `nest` | `v0.5.1` | **`3/3` (`pass`)** | `114.56 s` (`9.69`) | **`37.13 s`** (`5.48`) | `24.17 s` / `24.13 s` (`1.60`) | `3.67` | `1 / 3` | `3/3` | `0` |
| `go-orders` | `baseline` | n/a (`3/3` clean) | `116.17 s` (`2.79`) | `41.10 s` (`2.45`) | `31.66 s` / `31.55 s` (`0.24`) | `3.33` | **`0 / 0`** | `3/3` | `0` |
| `go-orders` | `ecc` | n/a (`3/3` clean) | `57.97 s` (`2.59`) | `40.35 s` (`2.18`) | `31.02 s` / `30.93 s` (`0.94`) | `3.0` | `1 / 1` | `3/3` | `0` |
| `go-orders` | `v0.5.1` | **`3/3` (`pass`)** | `102.55 s` (`1.85`) | `41.97 s` (`4.19`) | `32.94 s` / `31.54 s` (`3.33`) | `3.0` | **`0 / 0`** | `3/3` | `0` |
| `fastapi-orders` | `baseline` | n/a (`3/3` clean) | `110.01 s` (`8.04`) | `33.90 s` (`1.35`) | `26.67 s` / `26.76 s` (`1.16`) | `3.0` | `2 / 2` | `3/3` | `0` |
| `fastapi-orders` | `ecc` | n/a (`3/3` clean) | `58.87 s` (`6.57`) | `34.64 s` (`1.72`) | `27.36 s` / `28.24 s` (`1.59`) | `3.33` | `3 / 3` | `3/3` | `0` |
| `fastapi-orders` | `v0.5.1` | **`3/3` (`pass`)** | `120.44 s` (`5.27`) | `34.00 s` (`1.05`) | `26.68 s` / `26.82 s` (**`0.57`**) | `3.0` | `3 / 3` | `3/3` | `0` |

### Combined Mean Token Usage (`N = 3`, Stage 1 + Stage 2)

| Case | Arm | Avg input tokens | Avg output tokens |
| --- | --- | ---: | ---: |
| `nest` | `baseline` | `510,882` | `6,747` |
| `nest` | `ecc` | `368,178` | `4,072` |
| `nest` | `v0.5.1` | `545,162` | `5,756` |
| `go-orders` | `baseline` | `431,762` | `6,129` |
| `go-orders` | `ecc` | `186,849` | `3,787` |
| `go-orders` | `v0.5.1` | `390,399` | `5,689` |
| `fastapi-orders` | `baseline` | `376,186` | `5,719` |
| `fastapi-orders` | `ecc` | `174,786` | `3,554` |
| `fastapi-orders` | `v0.5.1` | `404,177` | `6,146` |

## 5. Takeaways

- **100% end-to-end reliability across 27 runs (`N = 3`)**: All `27/27` Stage 1 guides and blinded Stage 2 implementations passed external held-out regression tests (`0` contamination hits across `27/27` runs), while **only POB (`9/9`)** delivered Stage 1 guides verified with `--check --strict` citations, operational command safety metadata, and non-skipping test guards (`vitest-json`, `go-test-json`, `pytest-junit`).
- **`gofmt` Docker shim resolved Go tool exits**: After adding `gofmt` alongside `go` in `stage_go_docker_shim`, both `go-orders / v0.5.1` and `go-orders / baseline` recorded **`0` non-zero commands across all 3 rounds** (`vs` `3/3` post-edit `exit 127` misses in Section 3).
- **Non-zero Stage 2 command audit**: On `fastapi-orders` (and single-probe cases on `nest` R1 / `go-orders` R1 `ecc`), every pre-edit non-zero command was `ls -d .venv 2>/dev/null` (`exit 1`/`2`) or `rg --files ... -g AGENTS.md` (`exit 1` when absent); zero `pytest`, app, or guide-documented setup commands failed. On `nest`, post-edit `prettier --check` returned `exit 1` prior to `prettier --write` formatting on all arms (`baseline` 3, `ecc` 3, `v0.5.1` 2).
- **Stage 2 timing converges tightly at small fixture scale**: Across `N = 3` rounds, Time to First Diff stays within `~1–2 s` across arms (`nest`: `23.05–24.17 s`; `fastapi-orders`: `26.67–27.36 s` with lowest variance `sd 0.57 s` on `v0.5.1`; `go-orders` medians: `30.93–31.55 s`). `v0.5.1` achieved the **fastest Stage 2 completion wall time** on `nest` (`37.13 s` vs `39.35 s` baseline / `41.64 s` ECC) and beat `baseline` Stage 1 wall time on both `go-orders` (`102.55 s` vs `116.17 s`) and `nest` (`114.56 s` vs `129.98 s`). On larger/unfamiliar multi-service repositories, upfront `--strict` citation & boundary collection cost (`~103–120 s` Stage 1) trades modest authoring latency for verified structure and non-skipping test safety.
