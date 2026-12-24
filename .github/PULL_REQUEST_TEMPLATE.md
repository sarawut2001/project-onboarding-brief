## Summary

<!-- Explain what changed and why. Link related issues cleanly. -->

## Type of Change

- [ ] Bug fix
- [ ] Language / framework / test-runner support
- [ ] Documentation or benchmark update
- [ ] Refactor / CI improvement

## Verification Checklist

- [ ] `npm run build` passes cleanly
- [ ] `npm test` passes (zero skipped/weakened tests)
- [ ] `npm run demo` and `npm run report -- ... --check --strict` pass
- [ ] `npm run freshness -- ... --fail-on-stale` and `--markdown --fail-on-stale` pass
- [ ] `node tests/check-demo-test-command.mjs` and `node tests/check-demo-report-integrity.mjs` pass
- [ ] If modifying `SKILL.md`, progressive-disclosure footprint stays minimal
- [ ] No private company names, local user paths, or credentials included
