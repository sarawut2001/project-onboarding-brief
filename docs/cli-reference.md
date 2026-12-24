# CLI & Flags Reference

All scripts run from the repository or installed skill directory after `npm ci && npm run build`. Require **Node.js `>= 22.12.0`** and **Git**.

```sh
npm run build
npm run collect -- <target-repo> <evidence.json> [options]
npm run report -- <target-repo> <evidence.json> <brief.json> <output.md> [options]
npm run freshness -- <target-repo> <evidence.json> <brief.json> [<output.md>] [options]
npm run refresh -- <target-repo> <old-evidence.json> <old-brief.json> <new-evidence.json> <new-brief.json> [options]
```

## 1. `npm run collect`

Static read-only analyzer producing `evidence.json` (`version: 1`) without running target installs, builds, or tests.

```sh
npm run collect -- /path/to/repo out/evidence.json [--no-js] [--no-py] [--no-go] [--base old-evidence.json]
```

| Flag | Purpose |
| --- | --- |
| `--base <old-evidence.json>` | Incremental mode: reuses unchanged TS/JS/Py/Go entries while guaranteeing output parity with a full scan. Automatically falls back to full indexing when `tsconfig*`, Python/Go manifests, package layout, or boundary hub files change. |
| `--no-js` | Exclude `.js`, `.jsx`, `.mjs`, `.cjs` source/test indexing and `require()` extraction. |
| `--no-py` | Exclude `.py`, `.pyi` source/test indexing, Python imports, declarations, and FastAPI/Flask/Django routes. |
| `--no-go` | Exclude `.go` source/test indexing, internal Go imports, declarations, and `net/http`/Gin/Echo/Fiber/Chi routes. |

### Collector indexing scope & safety guarantees

- Indexes Git-tracked files plus unignored working-tree additions inside scope.
- Excludes real `.env*` secret files while still indexing safe templates (`.env.example`, `.env.sample`, `.env.template`).
- Skips `.git`, `node_modules`, `dist`, `build`, `coverage`, `out`, `__pycache__`, `.venv`, `venv`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.tox`, `.eggs`, and `vendor`.
- Records `packages[]` and `lockfiles[]` metadata (`packageManagers`), omitting >256 KiB binary/oversized lockfiles and symlinks from raw digest reads (`skipped[]`).
- For TS/JS path aliases, resolves the closest `tsconfig.app.json`, `tsconfig.lib.json`, or test config including the file, falling back to `tsconfig.json` and `tsconfig.base.json`. Run from the workspace root for Nx/monorepo cross-package resolution.

## 2. `npm run report`

Renders `brief.json` against `evidence.json` into `ONBOARDING.md` (with relative citation links and shell guards), or verifies edited Markdown integrity.

```sh
npm run report -- /path/to/repo out/evidence.json out/brief.json out/ONBOARDING.md [--strict] [--check]
```

| Flag | Purpose |
| --- | --- |
| `--strict` | Requires `formatVersion: 3`, named `expectedTests` (`path` + `fullName`) on Jest, Vitest, Bun (`bun-junit`), Node (`node-test`), Pytest (`pytest-junit`), and Go (`go-test-json`) checks, matching test-file citations on linked acceptance criteria, valid declared package scripts, and `riskLevel`/`sideEffects` metadata on high-risk commands (`db:*`, `migrate`, `flush`, `deploy`, `--write`, `--fix`, destructive resets). |
| `--check` | Reads an existing `ONBOARDING.md` without rewriting it; fails (`exit 1`) if the snapshot header, preparation step anchors/links, command safety warnings, or exact generated test shell guards under `<a id="first-task-test-...">` have been removed or weakened. Run after every manual Markdown polish. |

### Command safety schema (`brief.json`)

- `riskLevel`: `"safe" | "caution" | "destructive"`
- `sideEffects`: non-empty subset of `"none"`, `"installs-deps"`, `"starts-service"`, `"writes-files"`, `"db-mutation"`, `"resets-data"`, `"external-deploy"`
- `requiresConfirmation`: `boolean` (cannot be `false` on `"destructive"` or `"db-mutation"` / `"resets-data"` / `"external-deploy"`)
- `safetyNote`: single-line operational context shown before the command block

## 3. `npm run freshness`

Audits existing onboarding artifacts against `git diff -U0 -M` and the working tree without requiring an AI agent.

```sh
# Brief + Evidence + optional Markdown audit:
npm run freshness -- /path/to/repo out/evidence.json out/brief.json [out/ONBOARDING.md] [--json] [--fail-on-stale] [--no-js] [--no-py] [--no-go]

# Markdown-only audit when brief/evidence JSON are not available:
npm run freshness -- --markdown /path/to/repo out/ONBOARDING.md [--json] [--fail-on-stale]
```

- Classifies every cited slice as `fresh`, `shifted` (non-overlapping Git `-U0 -M` hunks with byte-identical text; dirty baselines conservatively classify changes as `stale`), or `stale`.
- Checks script bodies in `package.json` (`changedScripts`), `expectedTests` paths, Markdown header staleness, and structural `evidenceDiff` deltas (routes, proxies, declarations, tests).
- `--fail-on-stale` exits with `1` whenever overall status is `shifted` or `stale` — ideal for CI documentation gates.

## 4. `npm run refresh`

Updates stale documentation safely when source code evolves across commits.

```sh
npm run refresh -- /path/to/repo old-evidence.json old-brief.json new-evidence.json new-brief.json \
  [--output ONBOARDING.md] [--apply-shifts | --no-apply-shifts] [--dry-run] [--strict] [--force] [--json] [--no-js] [--no-py] [--no-go]
```

| Flag | Purpose |
| --- | --- |
| `--apply-shifts` *(default on)* | Automatically updates byte-verified shifted line numbers and 0-hunk identical `git mv` test renames. |
| `--no-apply-shifts` | Reports shifts without modifying brief citations. |
| `--dry-run` | Prints summary/JSON without writing `new-brief.json` or `--output`. |
| `--output <ONBOARDING.md>` | Re-renders or section-merges existing `ONBOARDING.md` when no stale conflicts remain (`canAutoRender`). Preserves custom `#` titles, edited prose, and custom `##` sections while flagging `mergeConflicts` if manual edits overlap updated guards/commands. |
| `--force` | Overwrites conflicting manually edited sections during merge (still requires stale items resolved first). |

See [references/report-format.md](../references/report-format.md) for the complete `formatVersion: 3` brief authoring rules.
