# project-onboarding-brief

An Agent Skill that helps a new developer understand an unfamiliar project, run it locally, and get started on a first task.

## What v0.2.3 gives you

- **A short project overview** that explains what the system does and who uses it.
- **Local setup steps** with working directories, required files, services, settings, and a readiness check. When an earlier step creates a required file such as `.env`, the guide links back to that step. When an input needs to come from the team, the guide flags the blocked command and says what to ask for.
- **A first task** with files in reading order and acceptance criteria. The guide lists existing tests separately from tests to add and prefers test scripts declared by the project. Generated Jest and Vitest commands return a failure when too few tests pass, including when every test is skipped.
- **A cited workflow walkthrough** with source links, architecture, and a sequence diagram. The collector indexes Nx `nx.json` and `project.json` files and Angular `proxy.conf.json` files with line counts and SHA-256 hashes.
- **A final report check** that verifies the full Git commit SHA in the report header and preserves references to file preparation steps after Markdown edits.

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
  examples/order-platform-brief.json out/ONBOARDING.md --check
```

The demo analyzes [the sample order project](examples/order-platform/README.md) and uses a [checked-in brief input](examples/order-platform-brief.json), so you can run it without an agent or an API key.

- Open `out/ONBOARDING.md` to see the Git commit SHA, local commands, and a first task about an unpaid order. Its acceptance criterion links to the Vitest command with a check for two passing tests.
- Open `out/evidence.json` to see the files and source references collected for the guide.

To verify the focused test, copy the whole shell block under **Existing tests you can run now** and run it from the skill directory. It returns exit code `0` when both tests pass and `1` when a name filter skips both. To run the sample checkout and fulfillment flow after building, use `node dist/examples/order-platform/src/demo.js`.

## Run the scripts directly

```sh
npm run build
npm run collect -- /path/to/repo out/evidence.json
npm run report -- /path/to/repo out/evidence.json /path/to/brief.json out/ONBOARDING.md
npm run report -- /path/to/repo out/evidence.json /path/to/brief.json out/ONBOARDING.md --check
```

Run these commands from the skill directory. Use [SKILL.md](SKILL.md) with an agent to inspect the inventory, verify claims against source, and author `brief.json` using [the report format](references/report-format.md).

Run `--check` after the last Markdown edit. It reads the final file without rewriting it and exits with `1` if the snapshot header, a required setup anchor, or a file preparation link is missing.

The collector indexes Git-tracked files and unignored additions in the requested scope. It records the local snapshot, TypeScript declarations and static imports, and metadata for selected docs, manifests, configs, and SQL/Prisma files. It also records line counts and hashes for HTML templates, CSV fixtures, and shell scripts ending in `.sh`, `.bash`, `.zsh`, or `.ksh` so reports can cite them. Files larger than 256 KiB and symlinks are omitted. The collector reads source without running project code.

Static import targets are resolved within the collected TypeScript files. For aliases, the collector uses TypeScript's `paths`, `baseUrl`, and `extends` handling. It checks the closest Nx `tsconfig.app.json`, `tsconfig.lib.json`, or test config that includes a file, with nearby `tsconfig.json` and `tsconfig.base.json` as fallbacks. Analyze from the workspace root to include shared configs and cross-project targets. Dynamic imports, sources outside the scope, and runtime resolution are outside this index.

## Benchmark report quality

[GitHub Actions CI](.github/workflows/ci.yml) builds the skill, runs the tests, and generates the demo report on pushes and pull requests.

The [first-day onboarding benchmark](benchmarks/README.md) includes the runner and scoring rubric for comparing Codex alone and pinned skill versions, including v0.2.2 and v0.2.3, on Helpdesk and Ghostfolio.
