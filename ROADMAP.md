# Roadmap

This roadmap summarizes delivered milestones and planned work. Priorities are subject to community feedback.

## Shipped (`v0.2.x` – `v0.5.1`)

- **v0.2.x**: Structured `formatVersion: 3` brief schema, SHA-256 citation verification, `--check --strict`, Jest/Vitest `expectedTests` guards.
- **v0.3.0**: Multi-subproject/lockfile discovery, JavaScript & `require()` AST indexing, `httpBoundaries` extraction, operational command `riskLevel`/`sideEffects` metadata.
- **v0.4.0 – v0.4.1**: Git-diff `freshness` auditing (`brief` + `--markdown` + `--fail-on-stale`), incremental AST reuse (`--base`), byte-verified citation shifting & 0-hunk `git mv` test migration (`refresh`), section-level safe Markdown merging, `changedScripts` diffs, `bun-junit` and `node-test` guards.
- **v0.5.0**: Python & Go discovery/extraction (`FastAPI`, `Flask`, `Django`, `net/http`, `Gin`, `Echo`, `Fiber`, `Chi`), `pytest-junit` and `go-test-json` guards (verified live in Docker), and the two-stage "Time to First Diff" benchmark harness (`benchmarks/run_e2e.py`).
- **v0.5.1**: OSS documentation, visual assets, `SKILL.md` metadata, `gofmt` Docker shim, CI link/SVG/Python checks, Linux Node 22 `node-test` guard fix, `fastapi-orders` offline E2E fixture, and `N = 3` (`27`-run) benchmark validation across TypeScript, Go, and Python.

## Upcoming

### Near Term (`v0.5.x` — Distribution & Community Launch)
- Cross-harness install verification (`npx skills add sarawut2001/project-onboarding-brief`) and directory / launch publication.

### Medium Term (`v0.6.0` — Frictionless Cross-Agent Install & Deeper Polyglot)
- Smooth `npx skills add` ergonomics (self-diagnosing preflight check or zero-install Node launcher guidance so unbuilt clones fail cleanly with exact instructions).
- Native plugin descriptors where useful (`.claude-plugin` / Antigravity discovery testing) once validated end-to-end across harnesses.
- Expanded ecosystem detection (Rust `Cargo.toml` / `cargo test --message-format=json` and Java/Kotlin Maven/Gradle boundary exploration based on user requests).

### Exploring (`v0.7.0+`)
- Optional CI GitHub Action (`sarawut2001/project-onboarding-brief/action` or reusable workflow) running `freshness --fail-on-stale` cleanly on pull requests.
- Optional static viewer export generated directly from `evidence.json` + `brief.json` without leaving the offline local model.
