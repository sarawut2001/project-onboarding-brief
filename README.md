# project-onboarding-brief

An Agent Skill that helps a new developer understand an unfamiliar project, run it locally, and get started on a first task.

## What v0.3.0 gives you

- **A short project overview** that explains what the system does and who uses it.
- **Multi-runtime package & lockfile discovery** summarizing package managers (`npm`, `pnpm`, `yarn`, `bun`), lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`), frameworks, and workspace vs standalone subproject structure across TypeScript and JavaScript repositories.
- **Local setup steps with operational safety metadata** showing working directories, required files, services, settings, file preparation links, blocked-command callouts, and `safe` / `caution` / `destructive` warnings (`sideEffects`, `requiresConfirmation`, `safetyNote`) with `--strict` and `--check` guards for high-risk commands.
- **A cross-boundary HTTP route & proxy index** (`httpBoundaries`) capturing Angular `proxy.conf.json`, Next.js `rewrites`, Vite dev proxies, NestJS global prefixes/versioning/controllers, Elysia/Express/Fastify/Hono router chains, Next App Router `route.*` handlers, and static Axios/`HttpClient`/`fetch` client call sites.
- **A first task** with files in reading order and acceptance criteria. The guide lists existing tests separately from tests to add and prefers test scripts declared by the project. In `--strict` mode, Jest and Vitest JSON checks require named `expectedTests` entries, and linked acceptance criteria must cite test files verified by their linked tests. Generated guards fail when wrong cases run or when too few tests pass, including when every test is skipped.
- **A cited workflow walkthrough** with source links, architecture, and a sequence diagram. The collector can cite TypeScript and JavaScript (`.js`/`.jsx`/`.mjs`/`.cjs`, including `require()`), npm/pnpm/yarn/bun manifests and lockfiles, Nest CLI/Vitest/Jest/Next/Playwright/ESLint/Drizzle configs, Nx configs, and Angular proxy configs with line counts and SHA-256 hashes.
- **A final report check** (`--check`) that verifies the full Git commit SHA, checks that file preparation links, anchors, and generated command safety warnings stay with the right commands, and ensures each generated shell test guard remains intact under its test anchor after Markdown edits.

The renderer supports English and Thai headings. New briefs use report format 3 and older briefs still render. The report lists services and settings for the developer to confirm locally and displays the source-backed commands to run.

The skill prefers test scripts declared by the project. For npm, the renderer checks the named script in the package at the command's working directory and passes test arguments through it.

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
npm run report -- /path/to/repo out/evidence.json /path/to/brief.json out/ONBOARDING.md --strict
npm run report -- /path/to/repo out/evidence.json /path/to/brief.json out/ONBOARDING.md --check --strict
```

Run these commands from the skill directory. Use [SKILL.md](SKILL.md) with an agent to inspect the inventory, verify claims against source, and author `brief.json` using [the report format](references/report-format.md).

Pass `--strict` to require `formatVersion: 3`, named cases for Jest and Vitest JSON checks, matching test-file evidence for linked acceptance criteria, and safety metadata (`riskLevel`/`sideEffects`) on high-risk commands such as database migrations/setup, destructive resets, deployments, or `--write`/`--fix` file mutations. Pass `--no-js` to `npm run collect` to exclude JavaScript sources. Run `--check` after the last Markdown edit. It checks the snapshot header, setup preparation links and anchors, generated command safety warnings, and the generated shell guard at its test anchor. It exits with `1` when a required part is missing or a guard has changed.

The collector indexes Git-tracked files and unignored additions in the requested scope. It records the local snapshot, package/lockfile summary (`packageManagers`, `packages`), cross-boundary HTTP hints (`httpBoundaries`), TypeScript and JavaScript declarations and static `import`/`require()` edges, and metadata for selected docs, manifests and lockfiles (`package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`), workspace/runtime/runner configs (such as `.nvmrc`, `bunfig.toml`, `nx.json`, `project.json`, `proxy.conf.json`, `angular.json`, `nest-cli.json`, `pnpm-workspace.yaml`, `Makefile`, `jest.config.*`, `jest.preset.*`, `vitest.config.*`, `next.config.*`, `playwright.config.*`, `vite.config.*`, `drizzle.config.*`, `eslint.config.*`), safe environment templates (`.env.example`, `.env.sample`, `.env.template`), and SQL/Prisma files while keeping real `.env*` secret files excluded. Test files include names such as `app.e2e-spec.ts` and `*.test.js`. It also records line counts and hashes for HTML templates, CSV fixtures, and shell scripts ending in `.sh`, `.bash`, `.zsh`, or `.ksh` so reports can cite them. Binary/oversized lockfiles (>256 KiB) and symlinks are omitted from file digests while non-symlink lockfiles remain reflected in `packages`. The collector reads source without running project code.

Static import targets are resolved within the collected TypeScript and JavaScript files. For aliases, the collector uses TypeScript's `paths`, `baseUrl`, and `extends` handling with `allowJs: true`. It checks the closest Nx `tsconfig.app.json`, `tsconfig.lib.json`, or test config that includes a file, with nearby `tsconfig.json` and `tsconfig.base.json` as fallbacks. Analyze from the workspace root to include shared configs and cross-project targets. Dynamic imports, sources outside the scope, and runtime resolution are outside this index.

## Benchmark report quality

[GitHub Actions CI](.github/workflows/ci.yml) builds the skill, runs the tests, checks the demo report in strict mode, exercises all three test outcomes, and runs the report integrity and command safety checks on pushes and pull requests.

- **v0.3.0 Discovery, Boundary & Safety Verification**: Across eOffice-v2, Ghostfolio, Nest TypeScript Starter, and a CommonJS/ESM Express JavaScript fixture, v0.3.0 discovered package-manager/subproject structure (`bun.lock`, `pnpm-lock.yaml`, standalone vs workspace packages), indexed JS sources and `require()` edges, extracted proxy/rewrite -> prefix -> route -> client HTTP chains with verified citations, and blocked unlabeled high-risk commands (`db:setup`, `database:migrate`, `deploy`, `db:push`) and stripped safety warnings (`0` false positives on read-only checks). See the [v0.3.0 verification results](benchmarks/discovery-v030-results.md).
- **v0.2.5 Integrity & Historical Studies**: On Nest TypeScript Starter (Codex CLI) and Ghostfolio (separate Gemini verification), v0.2.5 rejected all four adversarial integrity mutations (`missing_expected_tests`, wrong criterion test citation, removed shell guard, and weakened `process.exit` guard) that v0.2.4 accepted, while rejecting wrong-suite execution (`exit 1`) and preserving first-attempt strict renders. See the [v0.2.5 integrity verification results](benchmarks/integrity-v025-results.md), [v0.2.4 benchmark results](benchmarks/market-v024-results.md) (where v0.2.4 improved first-attempt strict renders from **0/6** to **5/6**), and [reproduction commands](benchmarks/README.md#v024-public-comparison).

The benchmark also covers Helpdesk and Ghostfolio with earlier pinned skill versions. See the [full benchmark guide](benchmarks/README.md).

## License

[MIT](LICENSE)
