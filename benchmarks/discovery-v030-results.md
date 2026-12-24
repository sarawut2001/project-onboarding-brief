# v0.3.0 discovery, HTTP boundary, and safety verification results

The v0.3.0 release adds multi-runtime package/lockfile discovery, JavaScript (`.js`/`.jsx`/`.mjs`/`.cjs`) indexing and `require()` edge extraction, cross-boundary HTTP route/proxy indexing (`httpBoundaries`), and command operational risk metadata/guards while maintaining backward compatibility with `formatVersion: 2 | 3` briefs and legacy target commands.

Unit and CLI regression checks run deterministically in CI via [evidence-report.test.ts](../tests/evidence-report.test.ts) and [check-demo-report-integrity.mjs](../tests/check-demo-report-integrity.mjs).

## Head-to-head collector & guard comparison (`v0.2.5` @ `c4fd124` vs `v0.3.0`)

Executed directly on clean checkouts on Node.js `v22.17.1` across three pinned target repositories plus an isolated CommonJS/ESM Express JavaScript fixture (`js-express-app` @ `42cc4bd5b263afa5ca662274fcbb07d2dcc027d3`):

| Target | Key discovery delta (`v0.2.5` → `v0.3.0`) | Cross-boundary HTTP extracted (`v0.3.0`) | Strict links & safety guard check (`v0.2.5` → `v0.3.0`) |
| --- | --- | --- | --- |
| **Private Monorepo A** (`10c24bbd`) | Files `744 → 747` (`bun.lock` manifests added; `frontend/next.config.ts` reclassified `source → config`); `packageManagers: ["bun"]`; separates `root` + 2 `standalone-subproject` apps (`backend`, `frontend`) | `1` Next rewrite (`/api/:path*`), `136` Elysia routes (`/api/<domain>/*`), `1` Axios `baseURL` (`/api`), `6` client requests | **30/30** links verified (`0` broken); unlabeled `bun run db:setup` rejected (`0 → 1`); stripped safety warning rejected (`0 → 1`) |
| **Ghostfolio** (`c26c3936`) | Configs `33 → 43` (`eslint.config.cjs`, `jest.config.ts`); `workspace-root` preserves `lockfiles: ["package-lock.json"]` even though `package-lock.json` (>256 KiB) is recorded in `skipped` | `3` Angular proxies (`proxy.conf.json`), `1` NestJS prefix/versioning (`api`, `URI v1`), `149` Nest routes (including `.well-known` exclusion), `103` client requests | **17/17** links verified (`0` broken); unlabeled `npm run database:migrate` rejected (`0 → 1`); stripped safety warning rejected (`0 → 1`) |
| **Nest TypeScript Starter** (`3096ee7c`) | Configs `4 → 6`, sources `6 → 4` (`vitest.config.ts` & `vitest.config.e2e.ts` moved to `"config"`); `single-package` (`nestjs`, `vitest`) | `1` NestJS route (`GET /` at `src/app.controller.ts#L8-L9`) | **13/13** links verified (`0` broken); unlabeled `npm run deploy` rejected (`0 → 1`); stripped safety warning rejected (`0 → 1`) |
| **JS Express Fixture** (`42cc4bd5`) | Indexed files `2 → 8` (`pnpm-lock.yaml`, `.js`/`.cjs`/`.mjs` sources + `src/orders.test.js`); `require()` edges `0 → 3` resolved; `frameworks: ["drizzle", "express"]` | `1` Express mount prefix (`/api/orders`), `1` mounted route (`POST /api/orders`), `1` `fetch` client request | `v0.2.5` could not cite JS/CJS/lockfiles; `v0.3.0` verified **16/16** links (`0` broken), rejected unlabeled `npm run db:push` & stripped warnings, and passed `npm test` (`1` pass, exit `0`) |

## What improved and verified boundaries

- **Multi-subproject & oversized/binary lockfile handling**: Non-workspace repos like Private Monorepo A accurately report `root` vs `standalone-subproject` packages and Bun lockfiles (`bun.lock`), while monorepos with lockfiles over 256 KiB (Ghostfolio `package-lock.json`) still expose lockfile/package-manager identity without lifting the file-read size guard.
- **No false-positive safety noise on read-only scripts**: Verification against real repository scripts (`bun run db:check-ownership`, `bun run check:runtime`, `npm run database:validate-schema`, `npm run format:check`, `npm test`) kept read-only checks unflagged while enforcing safety metadata on `db:setup`, `database:migrate`, `database:seed`, `format:write`, `deploy`, and indirect script targets (`npm run format` → `prettier --write`).
- **CLI symlink resilience**: Canonicalized CLI entrypoint checks (`isMainModule`) ensure symlinked installations and macOS `/tmp` → `/private/tmp` paths execute CLI entrypoints cleanly.
