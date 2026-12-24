# v0.4.0 living documentation, diff, and incremental verification results

The v0.4.0 release adds Git-diff freshness auditing (`npm run freshness`), byte-verified hunk shifting and 0-hunk rename recovery (`scripts/diff-citations.ts`, `npm run refresh`), structural evidence diffing (`scripts/diff-evidence.ts`), and equivalence-verified incremental AST collection (`npm run collect -- --base <old-evidence.json>`).

Deterministic unit, CLI freshness/refresh, and manual-edit guard checks run in CI via [evidence-report.test.ts](../tests/evidence-report.test.ts), [check-demo-report-integrity.mjs](../tests/check-demo-report-integrity.mjs), and [ci.yml](../.github/workflows/ci.yml).

## Real Git-history freshness & structural diff on a Private Monorepo (TypeScript + Bun)

Evaluated directly against real historical commits in an internal multi-app TypeScript/Bun repository (`Private Monorepo A`) on Node.js `v22.17.1`, starting from the pinned v0.3.0 baseline brief (`10c24bbd`, 747 indexed files) across four milestone commits along the main and feature branches using one sequential detached checkout path:

| Commit | Change summary since `10c24bbd` | Full vs `--base` incremental (`equals`) | Citations before refresh (`30` total) | Auto-shifted & verified (`--apply-shifts`) | Real stale items & structural delta (`evidenceDiff`) |
| --- | --- | --- | --- | --- | --- |
| `10c24bbd` | Pinned baseline | Full `2558.8 ms` (`747` files) | `30` fresh | — | Brief & `--markdown` both `FRESH` (`0` stale) |
| `079e0fc5` | Module A integration + Next.js/React patch (`+47` files) | Full `2022.1 ms` vs `1942.9 ms` (`100%` identical) | `24` fresh, `4` shifted, `2` stale | `4` shifted (`README.md` `+20`, `backend/src/app.ts` `+2`), `manualEditsDetected: false` | `2` stale overlapping edits in `backend/package.json` (`#L6-15`, `#L14`), `+1` script (`db:<module>:dry-run`), `+30` routes (`/api/<module-a>/*`), `+156` declarations |
| `cf6bd8a6` | Module B + feature branch merge (`+165` files) | Full `2587.7 ms` vs hop `1982.5 ms` (`1.3x`, `100%` identical) | `24` fresh, `4` shifted, `2` stale | `4` shifted (`README.md` `+38`, `backend/src/app.ts` `+4`), `manualEditsDetected: false` | `2` stale overlapping edits in `backend/package.json`, `+35` routes, `+268/-1` declarations |
| `9f7fa96d` | Mainline HEAD (`+211` files; 1-commit hop: `13` files) | Full `1920.2 ms` vs 1-commit hop `917.3 ms` (**`2.1x`**, `100%` identical) | `24` fresh, `4` shifted, `2` stale | `4` shifted (`README.md` `+38`, `backend/src/app.ts` `+4`), `manualEditsDetected: false` | `2` stale in `backend/package.json`, `+35` routes, `+285/-3` declarations |
| `6fb061c0` | Feature branch HEAD + Module C queue (`+263` files) | Full `2257.4 ms` vs hop `2007.0 ms` (`1.1x`, `100%` identical) | `23` fresh, `4` shifted, `3` stale | `4` shifted (`README.md` `+38`, `backend/src/app.ts` `+4`), `manualEditsDetected: false` | Added `frontend/package.json#L5-11` stale overlap (`3` stale total), `+39` routes (`/api/<module-a>/*`, `/api/<module-b>/*`, `/api/<module-c>/*`), `+463/-9` declarations |

Highlights from the Git-history run:
- `checkMarkdownFreshness` (`--markdown`) matched full brief citation drift link-for-link at every milestone (`24/4/2` at `079e0fc5`, `cf6bd8a6`, `9f7fa96d`; `23/4/3` at `6fb061c0`, plus `markdownHeaderStale: true`).
- `refreshBrief` safely applied the 4 byte-verified shifts (`README.md` `+20`/`+38`, `backend/src/app.ts` `+2`/`+4`) while keeping overlapping edits in `backend/package.json` and `frontend/package.json` in `pendingReview` (`canAutoRender: false`), never clobbering `ONBOARDING.md`.

## Incremental scale (`--base`) & living refresh on `Ghostfolio` (`1,455` files)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/benchmarks/v040-incremental-speedup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../assets/benchmarks/v040-incremental-speedup-light.svg" />
    <img src="../assets/benchmarks/v040-incremental-speedup-light.svg" alt="AST indexing speedup via --base on Ghostfolio" width="100%" />
  </picture>
</p>

Executed on a clean clone of `Ghostfolio` (`c26c3936fcdc7fae6e235a53937a40b951a50a0b`, `1,455` indexed files) on Node.js `v22.17.1`:

| Scenario | Full collect | `--base` incremental | Speedup | Exact JSON equivalence | Living brief / guard outcome |
| --- | --- | --- | --- | --- | --- |
| Unchanged tree (`0` files) | `2326.5 ms` | `387.8 ms` | **`6.0x`** | `true` | Baseline `FRESH` |
| 1 leaf TS file edit (`import.service.ts`) | `1994.4 ms` | `918.8 ms` | **`2.2x`** | `true` | Reuses unchanged AST files |
| 3 leaf edits across API service, Angular dialog & spec | `3035.0 ms` | `561.6 ms` | **`5.4x`** | `true` | Reuses unchanged AST files across workspace |
| Hub file edit (`apps/api/src/main.ts` banner insert) | `2225.3 ms` | `1900.2 ms` | `1.2x` | `true` | `SHIFTED` (`#L80-94 → #L82-96`) → auto-healed to `FRESH` & passes `--check --strict` |
| Config fallback (`tsconfig.base.json` edit) | `2292.3 ms` | `3058.2 ms` | fallback | `true` | Automatic full re-index preserves 100% equivalence |
| Stale proxy rule (`/api → /api-v2`) + manual MD edit | — | — | — | — | Flags `overview`, `connections[0]`, and proxy delta (`+1/-1`); `manualEditsDetected: true` blocks overwrite |

## End-to-end JavaScript & demo living checks (`js-express-app`, `examples/order-platform`)

- **`js-express-app` (`42cc4bd5`, CommonJS/ESM + `pnpm-lock.yaml`)**:
  - **Commit 1 (0-hunk `git mv src/orders.test.js → src/orders.spec.js`)**: `checkFreshness` flagged `shifted`; `refreshBrief` automatically migrated both `firstTask.criteria[0]` and `firstTask.tests[0]` links, restored `freshnessAfter: "fresh"`, and passed `verifyFinalReport(..., { strict: true })` cleanly (`manualEditsDetected: false`).
  - **Commit 2 (added `ordersRouter.get('/health', ...)` + mutated `lint:check` script to `"prettier --write ."` + added `db:seed`)**: `refreshBrief` refused auto-render (`canAutoRender: false`), flagged `command` safety drift (`localSetup.verification` now matches file-rewriting mutation under `safe`), surfaced `+1` Express route (`GET /health`) and `+1` script (`db:seed`), and left `ONBOARDING.md` intact.
- **`examples/order-platform` (verified in CI via [check-demo-report-integrity.mjs](../tests/check-demo-report-integrity.mjs))**:
  - Demo baseline passes both `npm run freshness -- --fail-on-stale` and `--markdown --fail-on-stale` with exit `0`.
  - Inserting banner lines above `checkout()` + 0-hunk `git mv` of `src/checkout.test.ts → src/checkout.spec.ts` fails `--fail-on-stale` (exit `1`), heals via `npm run refresh -- --strict` (updating both citations and `expectedTests`), passes `--fail-on-stale` (`0`), and passes `--check --strict` (`0`).
  - Breaking a cited assertion alongside manual prose edits fails `--fail-on-stale` (exit `1`), flags `manualEditsDetected: true`, reports the broken citation in `pendingReview`, and leaves the manually edited Markdown untouched.

## v0.4.1 Runner guards, section-level merge & script body diff

Verified directly on Node.js `v22.17.1` and Bun `v1.4.0` against Private Monorepo A, `js-express-app`, and CI regression checks:

- **Private Monorepo A (`0fe5e2bc`, Bun `v1.4.0`) — `bun-junit` guard**: Rendering a strict brief citing a frontend feature test file (`*.test.ts`, 5 expected cases) with `resultCheck.kind: "bun-junit"`, `minimumPassed: 5`, and `expectedTests` exited `0` (`Verified 5 passing tests.`) on full execution, rejected a filtered single-case pass (`--test-name-pattern=...`) with exit `1`, and rejected running a sibling test file with exit `1`.
- **`js-express-app` (`42cc4bd5`, Node `v22.17.1`) — `node-test` guard, section merge & `changedScripts`**:
  - Hardcoded `"test": "node --test src/orders.test.js"` in `package.json` automatically injected reporter flags via `NODE_OPTIONS`, exiting `0` (`Verified 1 passing tests.`) cleanly.
  - Editing the `#` title, modifying prose inside `Technology and components`, and adding a custom `## Local Conventions` section merged cleanly (`sectionMerged: true`, `mergeConflicts: []`) while passing `--check --strict`.
  - Changing `"lint:check"` from `"eslint src"` to `"prettier --write ."` surfaced exact before/after script body diff in `evidenceDiff.changedPackages[0].changedScripts` without breaking compatibility with legacy inventories lacking `packages[].scripts`.
- **CI runner, merge, and script-body regression guards ([check-demo-report-integrity.mjs](../tests/check-demo-report-integrity.mjs))**: Added automated checks verifying live `node-test` guard execution & skip rejection (`exit 1`), section-level Markdown merge + `--check --strict`, and `changedScripts` detection under Node 22.
