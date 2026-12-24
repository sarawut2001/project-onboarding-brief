# Installation & Troubleshooting

## Prerequisites

- **Git** (used for repository scoping, diff/shift detection, and commit snapshots)
- **Node.js `>= 22.12.0`** with npm (`engines.node` in [package.json](../package.json))
- *(Optional)* Python / Pytest or Go `1.22+` only if you want to **execute** generated Python/Go test guards locally; static analysis (`npm run collect`) runs purely in Node.js with zero Python or Go runtime needed.

---

## Install by Platform

### Codex CLI & Codex Desktop (Recommended / Primary Verified)

Codex automatically discovers global skills from `~/.agents/skills`:

```sh
mkdir -p "$HOME/.agents/skills" &&
git clone https://github.com/sarawut2001/project-onboarding-brief.git \
  "$HOME/.agents/skills/project-onboarding-brief" &&
cd "$HOME/.agents/skills/project-onboarding-brief" &&
npm ci &&
npm run build
```

1. Open the target Git repository root (important for Nx / workspace monorepos so shared `tsconfig` and cross-project imports resolve).
2. Restart Codex if the skill does not appear immediately.
3. Invoke with `@project-onboarding-brief` (Codex Desktop) or `$project-onboarding-brief` / `/skills` (Codex CLI).

---

### Claude Code

```sh
mkdir -p "$HOME/.claude/skills" &&
git clone https://github.com/sarawut2001/project-onboarding-brief.git \
  "$HOME/.claude/skills/project-onboarding-brief" &&
cd "$HOME/.claude/skills/project-onboarding-brief" &&
npm ci &&
npm run build
```

*(For project-scoped sharing instead of global installation, clone/symlink into `<project>/.claude/skills/project-onboarding-brief` and run `npm ci && npm run build` there.)*

---

### Antigravity

Antigravity discovers workspace skills hierarchically from `.agents/skills/`:

```sh
mkdir -p .agents/skills &&
git clone https://github.com/sarawut2001/project-onboarding-brief.git \
  .agents/skills/project-onboarding-brief &&
cd .agents/skills/project-onboarding-brief &&
npm ci &&
npm run build
```

*(Note: add `.agents/skills/project-onboarding-brief/node_modules/` and `dist/` to `.gitignore` if committing workspace skill references, or symlink to `~/.agents/skills/project-onboarding-brief`.)*

---

### Skills CLI (`npx skills`)

```sh
npx skills add sarawut2001/project-onboarding-brief
```

> **Important post-install build step:** `npx skills add` copies the repository files without running Node build scripts, and `dist/` / `node_modules/` are not committed to Git. Right after installing via `npx skills add`, navigate to the installed skill folder (for example `.agents/skills/project-onboarding-brief` or `~/.agents/skills/project-onboarding-brief`) and run:
>
> ```sh
> npm ci && npm run build
> ```

---

## Updating

From your installed clone:

```sh
cd "$HOME/.agents/skills/project-onboarding-brief" &&
git pull --ff-only &&
npm ci &&
npm run build
```

To confirm everything works after updating:

```sh
npm run demo &&
npm run report -- examples/order-platform out/evidence.json examples/order-platform-brief.json out/ONBOARDING.md --check --strict
```

---

## Uninstalling

Remove the installed skill folder and any generated `out/` artifacts inside it:

```sh
rm -rf "$HOME/.agents/skills/project-onboarding-brief"
# or "$HOME/.claude/skills/project-onboarding-brief"
```

---

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Cannot find module '.../dist/scripts/collect-repo.js'` | Skill was cloned or copied via `npx skills add` without building | Run `npm ci && npm run build` inside the installed skill folder. |
| Node syntax or `node --test` flag errors | Node.js older than `22.12.0` | Upgrade to Node.js `>= 22.12.0` (verify with `node -v`). |
| Missing cross-package imports in monorepo | Collector invoked inside a subpackage instead of repo root | Open or pass the monorepo root directory, or pass scoped folder while keeping root `tsconfig` / `go.work` reachable. |
| Skill doesn't appear in Codex / Claude after cloning | Agent session cached skills at startup | Restart the Codex app/CLI session or verify `SKILL.md` is directly under `<skills-dir>/project-onboarding-brief/SKILL.md`. |
| Windows path / script execution issues | Running outside a POSIX shell | Use **Git Bash** or WSL on Windows (`npm run collect`, `render-report --check`, and generated shell guards require `/bin/sh` / bash utilities such as `mktemp`). |
