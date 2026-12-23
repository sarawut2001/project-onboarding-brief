# project-onboarding-brief

An Agent Skill that helps a new developer understand an unfamiliar project, run it locally, and get started on a first task.

## What v0.5.0 gives you

- **Polyglot project discovery (Python & Go alongside JS/TS)**: Discovers `pyproject.toml`, `requirements.txt`, `setup.py`, `setup.cfg`, and `go.mod` workspaces, extracts Python functions/classes and FastAPI/Flask/Django routes as well as Go types/functions and `net/http`/`gin`/`chi`/`echo`/`fiber` routes, and maps Python/Go test files (`*test*.py`, `*_test.go`) cleanly alongside JavaScript/TypeScript.
- **Structured test guards across Jest, Vitest, Bun (`bun-junit`), Node (`node-test`), Python (`pytest-junit`), and Go (`go-test-json`)**: Enforces `expectedTests` file paths and hierarchical `describe` case names or class/function names (`pytest` JUnit XML `classname` + `name`; `go test -json` package + `Test` events with zero-skip enforcement) across all six runners, verified live in `python:3.12-slim` (`pytest 9.2.0`) and `golang:1.23-alpine` (`go 1.23.12`).
- **Task-level E2E Time-to-First-Diff benchmark (`v0.5.0`)**: Extends doc-only grading with two-stage developer execution ([protocol](benchmarks/task-v050.md), [results](benchmarks/eval-v050-results.md)), showing fastest time to first valid edit (`21.09 s` on NestJS, `34.02 s` on `go-orders`) and `100%` held-out test pass across tested arms.
- **Safe section-level Markdown merge (`npm run refresh`)**: Preserves manual `#` title tweaks, edited non-conflicting prose, and custom `##` team sections—patching only shifted inline citation links when generated commands/guards are unchanged, while still blocking overwrite via `mergeConflicts` if manual edits collide with updated guards/commands unless `--force` is passed.
- **Package script body diffs (`changedScripts`)**: Tracks modifications inside `package.json` `scripts` (`before -> after`) across commits while staying backward compatible with `v0.3.0`/`v0.4.0` `evidence.json` files.
- **Living documentation & drift auditing (`npm run freshness`)**: Compares `evidence.json` + `brief.json` (or standalone `ONBOARDING.md` via `--markdown`) against `git diff -U0 -M` and the working tree, failing CI cleanly via `--fail-on-stale` and applying byte-verified shifts + 0-hunk `git mv` test renames via `npm run refresh`.
- **Equivalence-verified incremental collection (`--base`) & core v0.3.0/v0.4.0 capabilities**: Reuses unchanged TypeScript/JavaScript AST entries cleanly, extracts cross-boundary `httpBoundaries` and multi-runtime `packages[]`, enforces `safe`/`caution`/`destructive` operational risk metadata, and validates final guides with `--check --strict`.

## Install from GitHub

You need Codex, Git, and Node.js 22.12 or newer. Run these commands in a terminal on macOS, Linux, or Git Bash on Windows.

```sh
mkdir -p "$HOME/.agents/skills" &&
git clone https://github.com/sarawut2001/project-onboarding-brief.git \
  "$HOME/.agents/skills/project-onboarding-brief" &&
cd "$HOME/.agents/skills/project-onboarding-brief" &&
npm ci &&
npm run build
```

Codex discovers skills in `~/.agents/skills` across local projects. Restart Codex if the skill does not appear. [Codex skill discovery](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)

To update an unmodified installation that you cloned from GitHub, run these commands.

```sh
cd "$HOME/.agents/skills/project-onboarding-brief" &&
git pull --ff-only &&
npm ci &&
npm run build
```

## Use in Codex

1. Open the Git repository you want to analyze. For an Nx monorepo, open the workspace root so the collector can read shared TypeScript configs and follow imports between apps and libraries.
2. In the desktop app, type `@` in the composer and select `project-onboarding-brief`. In the Codex CLI or IDE extension, type `$project-onboarding-brief` or select it from `/skills`. [Invoking Codex skills](https://learn.chatgpt.com/docs/build-skills#how-chatgpt-and-codex-use-skills)
3. Ask for a getting-started guide. Name a workflow or ticket if you have one, and tell Codex where to save the guide.

> I just joined this project. Give me a short overview, show how to run it locally, and suggest a first task with the files and tests to start from. Trace checkout if it fits this repo, and cite the code and setup instructions. Save `ONBOARDING.md` in an output directory outside the project checkout.

## Try the demo

Run the demo from the installed skill directory.

```sh
cd "$HOME/.agents/skills/project-onboarding-brief" &&
npm run demo &&
npm run report -- examples/order-platform out/evidence.json \
  examples/order-platform-brief.json out/ONBOARDING.md --check --strict
```

The demo analyzes [the sample order project](examples/order-platform/README.md) and uses a [checked-in brief input](examples/order-platform-brief.json), so you can run it without an agent or an API key.

- Open `out/ONBOARDING.md` to see the Git commit SHA, local commands, and a first task about an unpaid order. Its acceptance criterion links to the Vitest command that checks the file and the two expected case names.
- Open `out/evidence.json` to see the files and source references collected for the guide.

To verify the focused test, copy the whole shell block under **Existing tests you can run now** and run it from the skill directory. It returns exit code `0` when both expected cases pass and `1` when a different suite passes or a name filter skips both. To exercise all three outcomes and report integrity checks locally, run `node tests/check-demo-test-command.mjs` and `node tests/check-demo-report-integrity.mjs` after the demo. To run the sample checkout and fulfillment flow after building, use `node dist/examples/order-platform/src/demo.js`.

## Run the scripts directly

```sh
npm run build
npm run collect -- /path/to/repo out/evidence.json
npm run collect -- /path/to/repo out/evidence.new.json --base out/evidence.json
npm run report -- /path/to/repo out/evidence.json /path/to/brief.json out/ONBOARDING.md --strict
npm run report -- /path/to/repo out/evidence.json /path/to/brief.json out/ONBOARDING.md --check --strict
npm run freshness -- /path/to/repo out/evidence.json /path/to/brief.json out/ONBOARDING.md --fail-on-stale
npm run freshness -- --markdown /path/to/repo out/ONBOARDING.md --fail-on-stale
npm run refresh -- /path/to/repo out/evidence.json /path/to/brief.json out/evidence.new.json out/brief.new.json --output out/ONBOARDING.md --strict
```

Run these commands from the skill directory. Use [SKILL.md](SKILL.md) with an agent to inspect the inventory, verify claims against source, and author `brief.json` using [the report format](references/report-format.md).

Pass `--strict` to require `formatVersion: 3`, named cases for Jest, Vitest, Bun (`bun-junit`), Node (`node-test`), Python (`pytest-junit`), and Go (`go-test-json`) checks, matching test-file evidence for linked acceptance criteria, and safety metadata (`riskLevel`/`sideEffects`) on high-risk commands such as database migrations/setup, destructive resets, deployments, or `--write`/`--fix` file mutations. Pass `--no-js`, `--no-py`, or `--no-go` to `npm run collect` to exclude specific language analyzers. Run `--check` after the last Markdown edit. It checks the snapshot header, setup preparation links and anchors, generated command safety warnings, and the generated shell guard at its test anchor. It exits with `1` when a required part is missing or a guard has changed.

The collector indexes Git-tracked files and unignored additions in the requested scope. It records the local snapshot, package/lockfile summary (`packageManagers`, `packages`), cross-boundary HTTP hints (`httpBoundaries`), TypeScript and JavaScript declarations and static `import`/`require()` edges, and metadata for selected docs, manifests and lockfiles (`package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`), workspace/runtime/runner configs (such as `.nvmrc`, `bunfig.toml`, `nx.json`, `project.json`, `proxy.conf.json`, `angular.json`, `nest-cli.json`, `pnpm-workspace.yaml`, `Makefile`, `jest.config.*`, `jest.preset.*`, `vitest.config.*`, `next.config.*`, `playwright.config.*`, `vite.config.*`, `drizzle.config.*`, `eslint.config.*`), safe environment templates (`.env.example`, `.env.sample`, `.env.template`), and SQL/Prisma files while keeping real `.env*` secret files excluded. Test files include names such as `app.e2e-spec.ts` and `*.test.js`. It also records line counts and hashes for HTML templates, CSV fixtures, and shell scripts ending in `.sh`, `.bash`, `.zsh`, or `.ksh` so reports can cite them. Binary/oversized lockfiles (>256 KiB) and symlinks are omitted from file digests while non-symlink lockfiles remain reflected in `packages`. The collector reads source without running project code.

Static import targets are resolved within the collected TypeScript and JavaScript files. For aliases, the collector uses TypeScript's `paths`, `baseUrl`, and `extends` handling with `allowJs: true`. It checks the closest Nx `tsconfig.app.json`, `tsconfig.lib.json`, or test config that includes a file, with nearby `tsconfig.json` and `tsconfig.base.json` as fallbacks. Analyze from the workspace root to include shared configs and cross-project targets. Dynamic imports, sources outside the scope, and runtime resolution are outside this index.

## Benchmark report quality

[GitHub Actions CI](.github/workflows/ci.yml) builds the skill, runs the tests, checks the demo report in strict mode, enforces freshness gates (`--fail-on-stale` for both brief and `--markdown` modes), exercises all three test outcomes, and runs the report integrity, command safety, `node-test` guard, script-body diff, and section-merge checks on pushes and pull requests.

- **v0.4.0–v0.4.1 Living Documentation, Runner Guards, Merge & Diff Verification**: Across real historical commits in eOffice-v2 (`10c24bbd` → `079e0fc5` → `cf6bd8a6` → `9f7fa96d` / `6fb061c0`), a 1,455-file Ghostfolio clone, and the JS Express fixture, v0.4.x delivered `100%` bit-identical `--base` incremental collection (up to `6.0x` clean / `5.4x` multi-leaf speedup on Ghostfolio and `2.1x` on a 13-file eOffice-v2 commit), applied byte-verified shifts (`README.md` `+20`/`+38`, `backend/src/app.ts` `+2`/`+4`, `apps/api/src/main.ts` `+2`, 0-hunk JS/TS test renames), enforced live `bun-junit` (`5` passing checks on eOffice-v2) and `node-test` (`NODE_OPTIONS` + CLI pre-positional) guards, detected exact `changedScripts` content diffs, and safely merged custom Markdown sections while blocking conflicting edits. See the [v0.4.x verification results](benchmarks/freshness-v040-results.md).
- **v0.3.0 Discovery, Boundary & Safety Verification**: Across eOffice-v2, Ghostfolio, Nest TypeScript Starter, and a CommonJS/ESM Express JavaScript fixture, v0.3.0 discovered package-manager/subproject structure (`bun.lock`, `pnpm-lock.yaml`, standalone vs workspace packages), indexed JS sources and `require()` edges, extracted proxy/rewrite -> prefix -> route -> client HTTP chains with verified citations, and blocked unlabeled high-risk commands (`db:setup`, `database:migrate`, `deploy`, `db:push`) and stripped safety warnings (`0` false positives on read-only checks). See the [v0.3.0 verification results](benchmarks/discovery-v030-results.md).
- **v0.2.5 Integrity & Historical Studies**: On Nest TypeScript Starter (Codex CLI) and Ghostfolio (separate Gemini verification), v0.2.5 rejected all four adversarial integrity mutations (`missing_expected_tests`, wrong criterion test citation, removed shell guard, and weakened `process.exit` guard) that v0.2.4 accepted, while rejecting wrong-suite execution (`exit 1`) and preserving first-attempt strict renders. See the [v0.2.5 integrity verification results](benchmarks/integrity-v025-results.md), [v0.2.4 benchmark results](benchmarks/market-v024-results.md) (where v0.2.4 improved first-attempt strict renders from **0/6** to **5/6**), and [reproduction commands](benchmarks/README.md#v024-public-comparison).

The benchmark also covers Helpdesk and Ghostfolio with earlier pinned skill versions. See the [full benchmark guide](benchmarks/README.md).

## License

[MIT](LICENSE)
