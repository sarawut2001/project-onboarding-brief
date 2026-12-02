# project-onboarding-brief

An Agent Skill that helps a new developer understand an unfamiliar project, run it locally, and get started on a first task.

## What v0.2.2 gives you

- **A short project overview** that explains what the system does and who uses it.
- **Local setup steps** with working directories, required files, services, settings, and a readiness check. The renderer checks for required files in the checkout and marks a command as blocked if it cannot find a required file. The guide records what to ask the team for when that information is available.
- **A first task** with files in reading order and acceptance criteria. The guide links each criterion to an existing test or describes the assertion to add. A generated Jest command can fail when the run reports too few passing tests, including when every test is skipped.
- **A cited workflow walkthrough** with source links, architecture, and a sequence diagram. The collector indexes Nx `nx.json` and `project.json` files and Angular `proxy.conf.json` files with line counts and SHA-256 hashes.

The renderer supports English and Thai headings. New briefs use report format 3 and older briefs still render. The report lists services and settings for the developer to confirm locally and displays the source-backed commands to run.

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

> I just joined this project. Give me a short overview, show how to run it locally, and suggest a first task with the files and tests to start from. Trace checkout if it fits this repo, and cite the code and setup instructions. Save the guide to `docs/ONBOARDING.md`.

## Try the demo

Run the demo from the installed skill directory.

```sh
cd "$HOME/.agents/skills/project-onboarding-brief" &&
npm run demo
```

The demo analyzes [the sample order project](examples/order-platform/README.md) and uses a [checked-in brief input](examples/order-platform-brief.json), so you can run it without an agent or an API key.

- Open `out/ONBOARDING.md` to see the project overview, local commands, and a first task about an unpaid order. Its acceptance criterion links to the existing Vitest command and the expected test summary.
- Open `out/evidence.json` to see the files and source references collected for the guide.

To run the focused test from the guide, use `npm test -- examples/order-platform/src/checkout.test.ts` and expect one file and two tests to pass. To run the sample checkout and fulfillment flow after building, use `node dist/examples/order-platform/src/demo.js`.

## Run the scripts directly

```sh
npm run build
npm run collect -- /path/to/repo out/evidence.json
npm run report -- /path/to/repo out/evidence.json /path/to/brief.json out/ONBOARDING.md
```

Run these commands from the skill directory. Use [SKILL.md](SKILL.md) with an agent to inspect the inventory, verify claims against source, and author `brief.json` using [the report format](references/report-format.md).

The collector indexes Git-tracked files and unignored additions in the requested scope. It records the local snapshot, TypeScript declarations and static imports, and metadata for selected docs, manifests, configs, and SQL/Prisma files. It also records line counts and hashes for HTML templates, CSV fixtures, and shell scripts ending in `.sh`, `.bash`, `.zsh`, or `.ksh` so reports can cite them. Files larger than 256 KiB and symlinks are omitted. The collector reads source without running project code.

Static import targets are resolved within the collected TypeScript files. For aliases, the collector uses TypeScript's `paths`, `baseUrl`, and `extends` handling. It checks the closest Nx `tsconfig.app.json`, `tsconfig.lib.json`, or test config that includes a file, with nearby `tsconfig.json` and `tsconfig.base.json` as fallbacks. Analyze from the workspace root to include shared configs and cross-project targets. Dynamic imports, sources outside the scope, and runtime resolution are outside this index.

## Benchmark report quality

The [first-day onboarding benchmark](benchmarks/README.md) includes the runner and scoring rubric used to compare Codex alone, v0.2.0, and v0.2.1 on pinned Helpdesk and Ghostfolio cases.
