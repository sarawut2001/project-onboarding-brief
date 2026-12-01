# project-onboarding-brief

An Agent Skill that helps developers read an unfamiliar project. It collects verifiable source references and turns an agent-authored brief into a Markdown guide with component and sequence diagrams.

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

## Use in Codex

1. Open the Git repository you want to analyze. For an Nx monorepo, open the workspace root so the collector can read shared TypeScript configs and follow imports between apps and libraries.
2. In the desktop app, type `@` in the composer and select `project-onboarding-brief`. In the Codex CLI or IDE extension, type `$project-onboarding-brief` or select it from `/skills`. [Invoking Codex skills](https://learn.chatgpt.com/docs/build-skills#how-chatgpt-and-codex-use-skills)
3. Name one workflow to trace and tell Codex where to save the guide.

> Write an onboarding guide for a developer joining this repo. Explain the architecture and trace checkout from the UI through the API to the database. Include the payment rules and one failure path, with file and line citations. Save the guide to `docs/ONBOARDING.md`.

## Try the demo

Run the demo from the installed skill directory.

```sh
cd "$HOME/.agents/skills/project-onboarding-brief" &&
npm run demo
```

The demo analyzes [the sample order project](examples/order-platform/README.md). Open `out/ONBOARDING.md` for the generated guide or `out/evidence.json` for the collected evidence. The demo uses a [checked-in brief input](examples/order-platform-brief.json) and runs without an agent or an API key. To run the sample checkout and fulfillment flow after building, use `node dist/examples/order-platform/src/demo.js`.

## Run the scripts directly

```sh
npm run build
npm run collect -- /path/to/repo out/evidence.json
npm run report -- /path/to/repo out/evidence.json /path/to/brief.json out/ONBOARDING.md
```

Run these commands from the skill directory. Use [SKILL.md](SKILL.md) with an agent to inspect the inventory, verify claims against source, and author `brief.json` using [the report format](references/report-format.md).

The collector indexes Git-tracked files and unignored additions in the requested scope. It records the local snapshot, TypeScript declarations and static imports, and metadata for selected docs, manifests, configs, and SQL/Prisma files. It also records line counts and hashes for HTML templates, CSV fixtures, and shell scripts ending in `.sh`, `.bash`, `.zsh`, or `.ksh` so reports can cite them. Files larger than 256 KiB and symlinks are omitted. The collector reads source without running project code.

Static import targets are resolved within the collected TypeScript files. For aliases, the collector uses TypeScript's `paths`, `baseUrl`, and `extends` handling. It checks the closest Nx `tsconfig.app.json`, `tsconfig.lib.json`, or test config that includes a file, with nearby `tsconfig.json` and `tsconfig.base.json` as fallbacks. Analyze from the workspace root to include shared configs and cross-project targets. Dynamic imports, sources outside the scope, and runtime resolution are outside this index.
