# Contributing to Project Onboarding Brief

Thank you for helping improve **Project Onboarding Brief (POB)**!

## Development Setup

Requirements: **Git** and **Node.js `>= 22.12.0`**.

```sh
git clone https://github.com/sarawut2001/project-onboarding-brief.git
cd project-onboarding-brief
npm ci
npm run build
npm test
```

## Verification Checklist Before Every PR

All checks in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) must pass locally before submitting a pull request:

```sh
npm run build
npm test
npm run demo
npm run report -- examples/order-platform out/evidence.json examples/order-platform-brief.json out/ONBOARDING.md --check --strict
npm run freshness -- examples/order-platform out/evidence.json examples/order-platform-brief.json out/ONBOARDING.md --fail-on-stale
npm run freshness -- --markdown examples/order-platform out/ONBOARDING.md --fail-on-stale
node tests/check-demo-test-command.mjs
node tests/check-demo-report-integrity.mjs
```

If you modify `benchmarks/*.py`, verify syntax cleanly:

```sh
python3 -m py_compile benchmarks/run.py benchmarks/run_market.py benchmarks/run_e2e.py
```

## Guidelines

1. **Keep [`SKILL.md`](SKILL.md) concise:** Coding agents inject `SKILL.md` into context windows when activated. Put detailed specs and CLI tables in `references/` or `docs/`, never bloat `SKILL.md` with prose or promotional text.
2. **Keep collectors strictly static & read-only:** Scripts under `npm run collect` must inspect source/manifests without executing target project code or reading real `.env*` secret files.
3. **Preserve backward compatibility:** Keep `evidence.json` (`version: 1`) and `brief.json` additions backwards-compatible with existing tests unless explicitly versioned.
4. **Adding a new language or HTTP framework:**
   - Update manifest/lockfile detection in `scripts/discover-packages.ts` and `scripts/schema.ts`.
   - Keep extraction deterministic and opt-out capable (`--no-<lang>` parity with `--base` incremental mode).
   - Add unit + incremental parity tests in `tests/evidence-report.test.ts`.
5. **Adding a new test runner guard (`resultCheck.kind`):**
   - Extend `scripts/schema.ts`, `scripts/test-guards.ts`, and `references/report-format.md`.
   - Verify both valid passing output **and** skip/wrong-suite rejection (`exit 1`) in `tests/evidence-report.test.ts` and `tests/check-demo-report-integrity.mjs`.
6. **Sanitize benchmark & example outputs:** Never commit local filesystem paths (`/Users/...`), credentials, or proprietary source/route details from private repositories.

## Reporting Bugs or Suggesting Languages/Runners

- Open an issue using the [Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) or [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml) template.
