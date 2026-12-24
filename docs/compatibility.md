# Compatibility & Support Matrix

## AI Agent Platforms

| Platform / Client | Support Level | Discovery & Invocation | Notes |
| --- | :--- | :--- | --- |
| **Codex App & Codex CLI** | **Verified** | `~/.agents/skills/project-onboarding-brief` (`@project-onboarding-brief` / `$project-onboarding-brief`) | Tested directly in benchmark suites (`benchmarks/run.py`, `benchmarks/run_e2e.py`). |
| **Claude Code** | **Compatible (`SKILL.md`)** | `~/.claude/skills/project-onboarding-brief` or `<repo>/.claude/skills/` | Uses standard `SKILL.md` progressive disclosure; requires `npm ci && npm run build` in the skill folder. |
| **Antigravity** | **Compatible (`SKILL.md`)** | Workspace `.agents/skills/project-onboarding-brief` (`.agent/`, `~/.gemini/config/`) | Discovers `SKILL.md` hierarchically; run `npm ci && npm run build` in the skill directory. |
| **Skills CLI (`npx skills`)** | **Spec-compatible (manual build needed)** | `npx skills add sarawut2001/project-onboarding-brief` | `SKILL.md` follows `agentskills.io` schema (`name`, `description`, `license`, `compatibility`). Because `dist/` is gitignored, run `npm ci && npm run build` in the installed skill directory after cloning/adding. |
| **GitHub Copilot & Cursor** | **Spec-compatible** | `.github/skills/` / `.cursor/` skill mounts | Not yet exercised in CI benchmarks; collector/renderer scripts run identically via Node.js. |

## Supported Languages, Frameworks & Package Managers

Defined in [`scripts/schema.ts`](../scripts/schema.ts) and [`scripts/discover-packages.ts`](../scripts/discover-packages.ts):

| Ecosystem | Manifests & Lockfiles | Static Extraction | HTTP Boundaries (`proxies`, `appPrefixes`, `routes`, `clients`) |
| --- | --- | --- | --- |
| **TypeScript / JavaScript** | `package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb` | ES `import`, `require()`, aliases (`tsconfig*.json`), functions/classes/interfaces/types, test globs (`*.test.*`, `*.spec.*`, `*.e2e-spec.*`) | **Proxies:** `angular-proxy`, `next-rewrite`, `vite-proxy`<br>**Servers:** `nestjs`, `elysia`, `express`, `fastify`, `hono`, `next-app-router`<br>**Clients:** `fetch`, `axios` |
| **Python** | `pyproject.toml`, `requirements*.txt`, `Pipfile`, `setup.py`, `setup.cfg`, `uv.lock`, `poetry.lock`, `Pipfile.lock` | `import` / `from ... import`, `def` / `async def` / `class`, framework detection (`fastapi`, `django`, `flask`, `starlette`, `sqlalchemy`, `alembic`, `pytest`, `pydantic`, `celery`) | **Servers:** `fastapi` (`include_router`), `flask` (Blueprints), `django` (`urls.py` / `include`) |
| **Go** | `go.mod`, `go.work`, `go.sum` | Internal module imports, structs/interfaces/functions/methods, `*_test.go` convention | **Servers:** `net-http` (Go 1.22+ patterns), `gin`, `echo`, `fiber`, `chi` |

## Supported Test Verification Guards (`resultCheck`)

| `resultCheck.kind` | Runner | Format Checked | Identity Checks (`--strict`) | Zero-Skip Enforcement |
| --- | --- | --- | --- | --- |
| `jest-json` | Jest | JSON (`--json --outputFile`) | Repo-relative file `path` + `assertionResults[].fullName` | Yes (`numPassedTests >= minimumPassed` + `success`) |
| `vitest-json` | Vitest | JSON (`--reporter=json --outputFile`) | Repo-relative file `path` + `assertionResults[].fullName` | Yes |
| `bun-junit` | `bun test` | JUnit XML (`--reporter=junit`) | Hierarchical `classname` + test case `name` | Yes (fails on skipped/errored/missing) |
| `node-test` | `node --test` | Node test reporter (CLI or `NODE_OPTIONS`) | File & test identity verification | Yes (supports pre-positional script args) |
| `pytest-junit` | `pytest` | JUnit XML (`--junitxml`) | Module/class `classname` + `name` (supports `src/` layout & subprojects) | Yes (`skipped`/`errors` rejected; verified in `python:3.12-slim` `pytest 9.2.0`) |
| `go-test-json` | `go test -json` | NDJSON stream | Package match vs `go.mod` + leaf `TestParent/subtest` pass events | Yes (verified in `golang:1.23-alpine` `go 1.23.12`) |
| `summary` | Any custom runner | Manual verification summary | Shared cited test file under `--strict` | Manual checklist guidance |
