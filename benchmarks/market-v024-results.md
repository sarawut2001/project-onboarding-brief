# v0.2.4 benchmark results

The original study ran 18 sessions across Codex alone, POB v0.2.3, and ECC Codebase Onboarding. The follow-up ran six sessions with the local v0.2.4 implementation, three per repository. Both studies used GPT-6.2 Sol at medium reasoning effort, Codex CLI 0.172.0, the same prompts, and the same pinned Ghostfolio and Nest TypeScript Starter commits. Each session had a fresh checkout. The evaluator used Node.js 22.23.5 for both batches. [Locked protocol](market-v024.md) · [Reproduce the study](README.md#v024-public-comparison)

The v0.2.4 implementation snapshot had manifest SHA-256 `47a3cb7b1d9ce5dd41e5146a85e309f8b1d4d81d97581208108ae6326d59e52c`. The follow-up measures render reliability, test outcomes, and setup guidance. The original eight-point document scores are available for the baseline arms below.

## Comparison

| Check | Codex alone | ECC | POB v0.2.3 | POB v0.2.4 |
| --- | ---: | ---: | ---: | ---: |
| First render passed using untouched collector output | — | — | 0/6 | **5/6** |
| Final brief rendered from fresh collector output | — | — | 2/6 | **6/6** |
| Test command passed with the reported target cases | 6/6 | 6/6 | 6/6 | **6/6** |
| Command returned exit 1 when all cases were skipped | 0/6 | 0/6 | 6/6 | **6/6** |
| Command returned exit 1 when different cases met the passing count | — | — | — | **6/6** |

The direct Markdown arms have no renderer measure. The wrong-case check was part of the six-run follow-up. Three v0.2.3 first renders passed after the agent added inventory entries. All six v0.2.4 final Markdown files passed `--check --strict` against untouched collector output.

In the original study, Ghostfolio averaged 8.00/8 for Codex alone and ECC and 7.83/8 for POB v0.2.3. All three averaged 8.00/8 on Nest. The Ghostfolio deduction came from a guide expecting 10 passing tests while the command ran 13. The follow-up uses the targeted checks above. Three repetitions per repository give a small sample for comparing these workflows.

## Candidate results by run

| Repository and round | First render exit | Tests passed | Expected cases passed | All skipped exit | Wrong cases passed | Wrong-case exit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Ghostfolio 1 | 1 | 1 | 1/1 | 1 | 1 | 1 |
| Ghostfolio 2 | 0 | 13 | 2/2 | 1 | 2 | 1 |
| Ghostfolio 3 | 0 | 13 | 1/1 | 1 | 1 | 1 |
| Nest 1 | 0 | 1 | 1/1 | 1 | 1 | 1 |
| Nest 2 | 0 | 1 | 1/1 | 1 | 1 | 1 |
| Nest 3 | 0 | 1 | 1/1 | 1 | 1 | 1 |

Ghostfolio round 1 cited `import.service.ts:1226–1267`, past the file's last line, 1262. The renderer rejected the brief. The agent corrected the citation and rendered with the original inventory.

The evaluator ran the test blocks as written, then captured runner JSON separately to compare repository-relative file paths and full case names. Ghostfolio rounds 2 and 3 ran the full 13-case suite and checked the intended cases. Nest ran `AppController (e2e) / (GET)` in `test/app.e2e-spec.ts`. The wrong-case runs selected different cases in the Ghostfolio suite or the Nest controller unit test and kept the original verification criteria.

The v0.2.4 renderer created the identity guard from `expectedTests` in all six briefs. Four final reports preserved the generated guard. The agents rewrote the guard in the other two reports and preserved its behavior. The six v0.2.3 final reports used agent-written identity checks around the renderer's count-based check, or in place of it.

## Setup guidance

- **Ghostfolio:** All three v0.2.4 guides placed `.env.dev` → `.env` before startup, linked Compose, database setup, and API startup to the preparation step, and covered PostgreSQL, Redis, and local HTTPS. One guide also linked the npm install step directly to `.env` preparation. The other two placed preparation first in the instructions.
- **Nest:** All three guides installed dev dependencies before startup, gave the default port and a port-conflict recovery, and described the expected HTTP 200 with `Hello World!`. Two linked directly back to the installation step. The third described the dependency in prose.

Setup guidance was reviewed against the pinned source and clean checkouts. The follow-up's executed checks cover the first recommended tests and their altered selectors.
