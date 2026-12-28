<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/branding/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/branding/logo-light.svg" />
  <img src="assets/branding/logo-light.svg" alt="Project Onboarding Brief logo" width="84" height="84" />
</picture>

# Project Onboarding Brief

**Verified developer onboarding that evolves with your codebase.**

[![CI](https://github.com/sarawut2001/project-onboarding-brief/actions/workflows/ci.yml/badge.svg)](https://github.com/sarawut2001/project-onboarding-brief/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-0.5.1-10b981)](CHANGELOG.md)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.12-339933)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Quick Start](#quick-start) · [Example Output](#example-output) · [How It Works](#how-it-works) · [Supported Stack](#supported-stack) · [Benchmarks](#benchmarks) · [Docs](#documentation)

</div>

---

AI agents can write onboarding docs fast—until a line citation drifts by ten lines, a suggested test filter passes after skipping every case, or a database command runs without warning.

**Project Onboarding Brief (POB)** pairs a concise agent skill ([`SKILL.md`](SKILL.md)) with a deterministic static analyzer and strict report verifier (`Node.js` + `ts-morph` + `zod`). Every generated `ONBOARDING.md` ships with **SHA-256 line-verified citations**, **non-skipping executable test guards**, **command safety tags**, and **Git-aware drift maintenance**.

## Why Project Onboarding Brief?

| Failure mode in typical AI guides | How POB prevents it mechanically |
| :--- | :--- |
| **Hallucinated paths & drifted line ranges** | `render-report --strict` hashes every cited slice against `evidence.json` and rejects mismatched lines |
| **Test commands that pass with 0 intended tests** | Embeds runner-specific shell guards asserting repo-relative paths and exact `fullName` cases (`exit 1` on skip or wrong suite) |
| **Unflagged database, reset, or write mutations** | Requires `riskLevel` & `sideEffects` tags under `--strict` for migrations, resets, deploys, and `--write`/`--fix` scripts |
| **Docs silently rot after the next commit** | `freshness` audits `git diff -U0 -M` and working-tree state; `refresh` heals shifted citations while preserving custom prose |

## Quick Start

### 1. Run the offline demo (no API key required)

```sh
git clone https://github.com/sarawut2001/project-onboarding-brief.git
cd project-onboarding-brief
npm ci && npm run demo
npm run report -- examples/order-platform out/evidence.json examples/order-platform-brief.json out/ONBOARDING.md --check --strict
npm run freshness -- examples/order-platform out/evidence.json examples/order-platform-brief.json out/ONBOARDING.md --fail-on-stale
```

<p align="center">
  <img src="assets/demos/pob-cli-demo.svg" alt="POB offline demo, strict check, and freshness terminal output" width="100%" />
</p>

### 2. Install for your AI coding agent

<details open>
<summary><strong>Codex CLI & Codex Desktop</strong> (<code>~/.agents/skills</code> · Verified)</summary>

```sh
mkdir -p "$HOME/.agents/skills" &&
git clone https://github.com/sarawut2001/project-onboarding-brief.git \
  "$HOME/.agents/skills/project-onboarding-brief" &&
cd "$HOME/.agents/skills/project-onboarding-brief" &&
npm ci && npm run build
```

Invoke with `@project-onboarding-brief` in Codex Desktop or `$project-onboarding-brief` in Codex CLI.

> I just joined this project. Give me a short overview, show how to run it locally, and suggest a first task with the files and tests to start from. Cite the code and setup instructions, and save `ONBOARDING.md` outside the project checkout.

</details>

<details>
<summary><strong>Claude Code</strong> (<code>~/.claude/skills</code> · Compatible via <code>SKILL.md</code>)</summary>

```sh
mkdir -p "$HOME/.claude/skills" &&
git clone https://github.com/sarawut2001/project-onboarding-brief.git \
  "$HOME/.claude/skills/project-onboarding-brief" &&
cd "$HOME/.claude/skills/project-onboarding-brief" &&
npm ci && npm run build
```

</details>

<details>
<summary><strong>Antigravity</strong> (workspace <code>.agents/skills</code>)</summary>

```sh
mkdir -p .agents/skills &&
git clone https://github.com/sarawut2001/project-onboarding-brief.git \
  .agents/skills/project-onboarding-brief &&
cd .agents/skills/project-onboarding-brief &&
npm ci && npm run build
```

</details>

<details>
<summary><strong>Skills CLI (<code>npx skills</code>) · Updating · Troubleshooting</strong></summary>

`SKILL.md` follows the [Agent Skills](https://agentskills.io/) layout. Because `dist/` and `node_modules/` are not committed to Git, run `npm ci && npm run build` inside the installed skill folder after `npx skills add sarawut2001/project-onboarding-brief`.

To update an existing installation:

```sh
cd "$HOME/.agents/skills/project-onboarding-brief" &&
git pull --ff-only && npm ci && npm run build
```

See [docs/installation.md](docs/installation.md) for uninstall steps and troubleshooting.

</details>

## Example Output

> Browse a complete generated brief directly on GitHub: [Order Platform Onboarding Guide](docs/examples/order-platform-onboarding.md) · [Checked-in Input Brief](examples/order-platform-brief.json)

```text
out/
├── evidence.json    # Git snapshot, packages[], httpBoundaries, AST imports/declarations, SHA-256 file digests
├── brief.json       # Structured claims (formatVersion: 3), setup requirements, risk metadata, firstTask criteria
└── ONBOARDING.md    # Developer guide verified line-by-line and guard-checked via `--check --strict`
```

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/demos/report-preview-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/demos/report-preview-light.png" />
    <img src="assets/demos/report-preview-light.png" alt="Rendered ONBOARDING.md preview with strict verification badge" width="100%" />
  </picture>
</p>

## How It Works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/diagrams/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/diagrams/architecture-light.svg" />
    <img src="assets/diagrams/architecture-light.svg" alt="POB architecture: collect, strict report verification, and Git-aware freshness" width="100%" />
  </picture>
</p>

1. **Collect (`npm run collect`)**: Static read-only indexer scanning Git-tracked files and unignored additions without running target code. Keeps `.env*` secrets excluded and supports `--base <old-evidence.json>` incremental reuse plus `--no-js` / `--no-py` / `--no-go`.
2. **Author (`SKILL.md` + `references/report-format.md`)**: Agent translates verified inventory into `brief.json` (`formatVersion: 3`) with `observed` vs `inferred` claims, setup prerequisites, HTTP boundary journeys, command risk tags, and targeted tests.
3. **Render & Guard (`npm run report --strict --check`)**: Validates every cited slice digest, blocks unlabeled high-risk commands, embeds non-skipping shell test guards, and checks final Markdown integrity after manual edits.
4. **Maintain (`npm run freshness` / `npm run refresh`)**: Audits drift against `git diff -U0 -M` (and standalone Markdown via `--markdown`), enforces `--fail-on-stale` in CI, heals shifted line citations and 0-hunk `git mv` test renames, detects `package.json` `changedScripts` diffs, and performs section-level merges preserving manual `##` sections.

## Supported Stack

| Ecosystem | Manifests & Lockfiles | Code & HTTP Boundary Extraction | Test Guard (`resultCheck`) |
| :--- | :--- | :--- | :--- |
| **TypeScript / JavaScript** | `package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb` | ES `import`, `require()`, `tsconfig` aliases, Angular/Next/Vite proxies, NestJS, Elysia, Express, Fastify, Hono, Next App Router | `jest-json`, `vitest-json`, `bun-junit`, `node-test` |
| **Python** | `pyproject.toml`, `requirements*.txt`, `Pipfile`, `setup.py`, `setup.cfg`, `uv.lock`, `poetry.lock`, `Pipfile.lock` | Functions/classes, imports, FastAPI, Flask, Django routes | `pytest-junit` (JUnit XML class/name check) |
| **Go** | `go.mod`, `go.work`, `go.sum` | Types/functions, internal imports, `net/http`, Gin, Echo, Fiber, Chi | `go-test-json` (NDJSON leaf subtest check) |
| **Other runners** | Any Git repository | File digests and source line citations | `summary` manual verification check |

## Benchmarks

POB separates **document/guard integrity**, **collector scaling**, and **two-stage end-to-end execution** (`Stage 1` static guide -> `Stage 2` blinded developer first task):

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/benchmarks/v050-time-to-first-diff-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/benchmarks/v050-time-to-first-diff-light.svg" />
    <img src="assets/benchmarks/v050-time-to-first-diff-light.svg" alt="v0.5.1 Stage 2 Time to First Diff comparison across NestJS, Go, and FastAPI (N=3)" width="100%" />
  </picture>
</p>

| Study | Model / Target | Key Observed Outcome | Protocol & Report |
| :--- | :--- | :--- | :--- |
| **Two-Stage Time to First Diff (`N=3`, `27` runs)** | GPT-6.2 Sol (`medium`), `N=3` (`NestJS`, `go-orders`, `fastapi-orders`) | **100% (`27/27`)** held-out pass & **`9/9`** Stage 1 `--strict` pass; `0` contamination hits; fastest Stage 2 completion on `NestJS` (`37.13 s` vs `39.35 s`/`41.64 s`) and lowest FastAPI variance (`sd 0.57 s`) | [Protocol](benchmarks/task-v050.md) · [Results](benchmarks/eval-v050-results.md) |
| **Live Container Guards & Polyglot Collector (`v0.5.0`)** | `python:3.12-slim` (`pytest 9.2.0`), `golang:1.23-alpine` (`go 1.23.12`), `pallets/flask` (`49943b5a`) | Passed real test suites (`exit 0`) and rejected skips/missing cases (`exit 1`); indexed 126 files / 22 Flask routes in `pallets/flask` (`1.32 s`) | [v0.5.x Results](benchmarks/eval-v050-results.md) |
| **Incremental AST & Freshness (`v0.4.x`)** | `Ghostfolio` (1,455 files), `js-express-app`, private TS/Bun monorepo | `100%` bit-identical `--base` evidence vs full scan (`6.0x` clean / `5.4x` multi-leaf collector speedup on Ghostfolio); live `bun-junit` & `node-test` guards | [v0.4.x Results](benchmarks/freshness-v040-results.md) |
| **Discovery & Integrity (`v0.2.4`–`v0.3.0`)** | `NestJS` & `Ghostfolio` (`N=3` market; `v0.2.5` adversarial checks) | First-attempt strict renders improved **`0/6` → `5/6`**; **`4/4`** adversarial guard/citation mutations rejected; HTTP boundary chains verified | [v0.2.4](benchmarks/market-v024-results.md) · [v0.2.5](benchmarks/integrity-v025-results.md) · [v0.3.0](benchmarks/discovery-v030-results.md) |

> **Scope & methodology notes:** Across `N = 3` small-repo runs, Stage 2 Time to First Diff converges within `~1–2 s` across arms (`23–33 s`), while Stage 1 static collection + `--strict` checks take `102.6–120.4 s` (faster than unassisted baseline on `go-orders` and `nest`, vs `58.0–71.2 s` for unverified ECC guides) to enforce verified line citations, safety metadata, and non-skipping test guards. Incremental speedups measure AST indexing time (`collect`), not total developer wall time. Full stats (`min`/`median`/`mean`/`max`/`stdev`), token counts, and command failure logs are reported transparently in [benchmarks/eval-v050-results.md](benchmarks/eval-v050-results.md).

## Comparison

| Capability | Freeform Prompting | Codebase Wikis | Project Onboarding Brief |
| :--- | :---: | :---: | :---: |
| Byte-verified line citations (`--strict`) | No | Prompt / regex | **Yes (SHA-256 + Zod)** |
| Non-skipping runner test guards | No | No | **Yes (6 runners)** |
| Operational command safety gating | No | No | **Yes (`--strict` enforced)** |
| Git-diff drift check & safe prose merge | No | Re-generate all | **Yes (`freshness` / `refresh`)** |
| Bit-identical incremental AST cache | No | Full or hash cache | **Yes (`--base` TS/JS/Py/Go)** |

## Documentation

- [CLI & Flags Reference](docs/cli-reference.md) — full command syntax, collector scoping, safety schema, freshness & refresh flags
- [Installation & Troubleshooting](docs/installation.md) — multi-agent setup, updates, uninstallation, and common issues
- [Compatibility Matrix](docs/compatibility.md) — agent platforms, lockfiles, web frameworks, and runner guards
- [Report Schema & Format Rules](references/report-format.md) — `formatVersion: 3` brief authoring specification
- [Benchmark Hub](benchmarks/README.md) — reproduction scripts (`run.py`, `run_market.py`, `run_e2e.py`) and study notes
- [Changelog](CHANGELOG.md) · [Roadmap](ROADMAP.md)

## Contributing & Security

Contributions are welcome—see [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request, and [SECURITY.md](SECURITY.md) for reporting vulnerabilities cleanly.

[GitHub Actions CI](.github/workflows/ci.yml) runs `build`, `test` (`50/50`), `demo`, strict `--check`, brief & Markdown `--fail-on-stale` freshness gates, and integrity/runner guard verification on every push and pull request.

## License

[MIT](LICENSE) © 2026 sarawut
