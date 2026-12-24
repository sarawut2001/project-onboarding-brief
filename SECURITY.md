# Security Policy

## Scope & Built-in Security Boundaries

**Project Onboarding Brief (POB)** is a local static analysis CLI and agent skill with the following deliberate boundaries:

- **Static-only collection (`npm run collect`):** Never executes target repository code, package scripts, migrations, or build steps during indexing.
- **Secret file protection:** Excludes real `.env*` files from indexing while allowing explicitly safe template filenames (`.env.example`, `.env.sample`, `.env.template`).
- **Symlink & size boundaries:** Omitted symlinks and binary/oversized lockfiles (`> 256 KiB`) are excluded from file digest reads (`skipped[]`).
- **Strict safety metadata (`--strict` / `--check`):** Requires `riskLevel` and `sideEffects` annotations on database mutations, resets, deployments, and `--write`/`--fix` file mutations, and checks that generated shell test guards and safety warnings are preserved cleanly.
- **No telemetry or remote uploads:** All analysis and rendering run locally; the tool sends zero telemetry.

> **Installation safety note:** Only install this skill directly from [`github.com/sarawut2001/project-onboarding-brief`](https://github.com/sarawut2001/project-onboarding-brief). Inspect any third-party copy or mirror carefully before trusting scripts or running build steps.

## Reporting a Vulnerability

If you discover a security issue—such as:

- Shell injection or quoting bypass inside `scripts/test-guards.ts`
- Path traversal outside the target repository root in `scripts/render-report.ts` or `scripts/collect-repo.ts`
- Unintended reading of private `.env*` secrets or symlinks outside scope

Please **do not** disclose details in a public GitHub issue while unpatched.

- Use GitHub **Private Vulnerability Reporting** (if enabled under the repository **Security** tab), or
- Open a minimal issue requesting a private contact channel without posting exploit payloads.

Include steps to reproduce, the affected script/flag, and the expected vs. actual behavior.
