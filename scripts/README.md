# Scripts

Repository tooling, invariant gates, CI orchestration, and measurement harnesses.

## Layout

| Directory | Contents |
| --- | --- |
| `scripts/checks/` | Lint and invariant gates (`bun run lint`), package-consumer checks, and ratchet baselines (`react-ratchet-baseline.json`, `test-helper-baseline.json`). |
| `scripts/measure/` | Standalone benchmark, capability, turn-surface, and pi-schema measurement harnesses. |
| `scripts/merge/` | Merge gates, server-side merge landing (`land.ts`), integration proof, fast lane, heavy feedback, review receipts, and local composite-action expansion. |
| `scripts/red-main/` | Red-main incident tracking, coordination, store, and expedited-fix helpers. |
| `scripts/github/` | GitHub tracker, board sync, label sync, issue queue, PR status, and action-pin helpers. |
| `scripts/lib/` | Shared Git and TypeScript source-tree helpers used across scripts. |
| `scripts/test-health/` | Recurring test-health audit selection, batching, and catalog modules (entry point: `scripts/test-health.ts`). |
| `scripts/native-proof/` | Linux host/btrfs/loop-device diagnostic proof scripts. |
| `scripts/design-system/` | Design-system preview bundler and shims. |
| `scripts/captures/`, `scripts/fixtures/`, `scripts/measurements/`, `scripts/probes/` | Feature capture configs, script fixtures, archived measurement manifests, and probe harnesses. |
| `scripts/tests/`, `scripts/skill-tests/` | Unit and contract tests for the tooling and repo-local skills. |

### Kept at `scripts/` root

- **Primary CLI entry points** wired into root `package.json`, workspace `prepublishOnly` hooks, or `bunfig.toml`: `build.ts`, `clean.ts`, `lint.ts`, `typecheck.ts`, `publish.ts`, `api-report.ts`, `env-docs.ts`, `capture.ts`, `visual.mjs`, `test-health.ts`, `test-network-preload.ts`, `check-dist.ts`, and `tsconfig.mjs.json`.
- **Ruled proof-system files** named by `scripts/proof-system-paths.json` (`test.ts`, `check-pr.ts`, `ci-*`, `unit-*`, and `proof-system-paths.json`), `red-main-cli.ts` (invoked on checked-out PR heads by `main`'s `heavy-feedback.yml`), and browser/test/build runners referenced across proof harnesses and historical checkout checks.
