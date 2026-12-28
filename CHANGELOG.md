# Changelog

All notable changes to **Project Onboarding Brief** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Merged Dependabot bump for `vitest` (`4.1.12` -> `5.1.2`) and added `version-update:semver-major` ignore rules in `.github/dependabot.yml` to keep `typescript` pinned to `~5.9.x` and `@types/node` on `^22.x`.
- Expanded `benchmarks/run_e2e.py` with a deterministic multi-router Python `FastAPI` fixture (`fastapi-orders` via offline `pob-fastapi:3.12` Docker shim), multi-round summary stats (`min`, `median`, `mean`, `max`, `stdev`), and shell-escaped ripgrep exclusion handling in contamination checks, verified across `N = 3` (`27` runs) in `benchmarks/eval-v050-results.md`.

## [0.5.1] - 2026-12-25

### Added
- Visual identity assets (`assets/branding/`, `assets/diagrams/`, `assets/benchmarks/`, `assets/demos/`) with GitHub light/dark `<picture>` support.
- Extracted documentation under `docs/` (`cli-reference.md`, `installation.md`, `compatibility.md`, `examples/order-platform-onboarding.md`).
- Open-source community files (`CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, `ROADMAP.md`), issue/PR templates, and monthly Dependabot config.
- Replaced local private-path example in `v0.5.0` collector measurements with verified public `pallets/flask` (`49943b5a`) results and anonymized internal monorepo labels across benchmark notes.
- Added `SKILL.md` license/compatibility/author metadata for Agent Skills compatibility, `gofmt` Docker shim verification in `benchmarks/run_e2e.py`, and CI verification for benchmark Python syntax, SVG XML, and Markdown links.

### Fixed
- Fixed `node:test` `NODE_OPTIONS` reporter guard failing with `EINVAL: invalid argument, fsync` on `/dev/null` in Linux Node `v22.24.0` by routing the unused generator destination to `stdout` while keeping `_POB_TEST_REPORT` file writes (`scripts/test-guards.ts`).

## [0.5.0] - 2026-12-23

### Added
- **Polyglot project discovery (`Python` & `Go`)**: Discovers `pyproject.toml`, `requirements*.txt`, `Pipfile`, `setup.py`, `setup.cfg`, `uv.lock`, `poetry.lock`, `Pipfile.lock`, `go.mod`, `go.work`, and `go.sum` workspaces (`discover-packages.ts`), plus `--no-py` and `--no-go` flags on `collect`.
- **Python & Go static extraction (`extract-python.ts`, `extract-go.ts`)**: Indexes imports, declarations, and HTTP routes/prefixes across FastAPI, Flask, Django, `net/http`, Gin, Echo, Fiber, and Chi alongside JS/TS proxies, plus `--base` incremental parity.
- **Structured `pytest-junit` & `go-test-json` test guards (`test-guards.ts`)**: Enforces file/package matching, expected case identities, and zero-skip assertions across JUnit XML and Go JSON event streams, verified live in `python:3.12-slim` (`pytest 9.2.0`) and `golang:1.23-alpine` (`go 1.23.12`).
- **Task-level E2E Time-to-First-Diff benchmark**: Added `benchmarks/task-v050.md`, `benchmarks/run_e2e.py`, and `benchmarks/eval-v050-results.md`.

## [0.4.1] - 2026-12-23

### Added
- **Structured `bun-junit` and `node-test` guards**: Enforces `expectedTests` case identities and zero-skip rules for `bun test` (JUnit XML) and `node --test` (supporting pre-positional flags and `NODE_OPTIONS`).
- **Safe section-level Markdown merge (`refresh`)**: Preserves custom `#` titles, edited prose, and manual `##` sections when updating guides across commits, flagging `mergeConflicts` unless `--force` is passed.
- **Package script body diffs (`changedScripts`)**: Tracks modifications inside `package.json` `scripts` during `diffEvidence` while staying compatible with legacy `evidence.json` files.

## [0.4.0] - 2026-12-17

### Added
- **Git-aware freshness auditing (`npm run freshness`)**: Classifies cited lines as `fresh`, `shifted`, or `stale` via `git diff -U0 -M` and checks standalone `ONBOARDING.md` files via `--markdown` with `--fail-on-stale` CI gates.
- **Incremental brief refresh (`npm run refresh`)**: Applies byte-verified hunk shifts and 0-hunk `git mv` test renames while flagging overlapping edits in `pendingReview`.
- **Incremental AST collection (`collect --base`)**: Reuses unchanged source entries cleanly while matching full collector JSON output.

## [0.3.0] - 2026-12-16

### Added
- Multi-runtime package and lockfile discovery (`npm`, `pnpm`, `yarn`, `bun`, `workspace-root`, `workspace-member`, `standalone-subproject`).
- JavaScript (`.js`/`.jsx`/`.mjs`/`.cjs`) AST indexing, CommonJS `require()` edge resolution, and `--no-js` flag.
- Cross-boundary HTTP extraction (`httpBoundaries`: proxies, app prefixes, routes, client base URLs, client requests).
- Operational command risk & side-effect schema (`riskLevel`, `sideEffects`, `requiresConfirmation`, `safetyNote`) enforced by `--strict` and `--check`.

## [0.2.5] - 2026-12-15

### Fixed
- Closed strict integrity gaps: `--strict` requires `expectedTests` on Jest/Vitest checks with matching test-file evidence, and `--check` ensures the generated shell guard remains intact under its anchor.

## [0.2.4] - 2026-12-10

### Added
- First-class runner identity guards (`expectedTests` path & `fullName` verification with zero-skip rejection), strict citation validation against clean inventories, and the public `market-v024` benchmark suite (`benchmarks/run_market.py`).

## [0.2.3] - 2026-12-03

### Added
- Minimum passing count test verification guards, working-directory (`cwd`) and preparation step anchors, and structured `benchmark` evaluation harness (`benchmarks/run.py`).

## [0.2.0] - 2026-12-01

### Added
- Initial structured `brief.json` schema (`formatVersion`), `collect-repo` static indexer, `render-report` Markdown generator, and offline `examples/order-platform` demo.
