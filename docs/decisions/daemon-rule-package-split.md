# The daemon rule, and the host-runtime and Apify package split

**2026-12-03, maintainer Re-ruling 7 ([epic #5253](https://github.com/schlessera/brain-kit/issues/5253), [#5256](https://github.com/schlessera/brain-kit/issues/5256)).**
Replaces the unqualified "Anything requiring a daemon" line under
[ROADMAP.md, "Deliberately not doing"](../../ROADMAP.md#deliberately-not-doing).
Enforces [backend-authoring-toolkit.md](backend-authoring-toolkit.md) as it
stands; it does not change that record's classification rule.

## Decision

- **The local CLI and core never need a daemon.** `brain` runs as a command
  and as an MCP server its caller starts; nothing it needs runs in the
  background, and no CLI or core feature may come to depend on one.
- **The optional self-hosted governed mode may run one.** Its root-owned
  native Btrfs storage service (`brain-native-store`), the Linux worker
  sandbox, the egress proxy and the provider/inference relay are host runtime.
  They move out of `@schlessera/brain-ui-sdk` into a dedicated lockstep
  package, `@schlessera/brain-host-runtime`, which only the hosted server and
  the agent backends depend on.
- **Apify leaves `brain-common`.** The Apify control plane moves out of
  `@schlessera/brain-common` into a dedicated lockstep package,
  `@schlessera/brain-apify`.
- **The backend-authoring toolkit is enforced.** A helper only one backend
  imports moves into that backend. A helper both backends import is public on
  `@schlessera/brain-ui-sdk/server`, or lives in `brain-host-runtime` when it
  is host-only execution. First-party modules parse frontmatter through
  `@schlessera/brain/module` instead of `brain-common/internal/frontmatter`.
- **These are moves.** Runtime semantics of the sandbox, the storage service,
  the egress proxy, the relays and Apify do not change. A removal from an
  ordinary entry point, or the bin changing package, is a breaking change
  under [the integration contract](../integration-contract.md) and is
  recorded there with this ruling as its authority.

## Why

Measured when #5256 was filed; the code links are pinned to `main` at
[`e9c58ffa5cd4c62ff12cf5cdf63d21affa5046af`](https://github.com/schlessera/brain-kit/tree/e9c58ffa5cd4c62ff12cf5cdf63d21affa5046af),
where the counts had drifted only slightly:

- **The roadmap line was false.** The hosted governed mode already shipped a
  root-owned service,
  [`packages/host-runtime/src/bin/brain-native-store.ts`](https://github.com/schlessera/brain-kit/blob/e9c58ffa5cd4c62ff12cf5cdf63d21affa5046af/packages/host-runtime/src/bin/brain-native-store.ts),
  designed in [native-brain-storage.md](native-brain-storage.md). A rule that
  the shipped product contradicts stops anyone from noticing when a real
  daemon dependency creeps into the CLI.
- **The SDK was mostly host infrastructure.** About 26.1k of the 55.3k
  non-test lines under `packages/ui-sdk/src/` (about 47%), plus 842 lines of
  embedded Python, were Linux worker-sandbox, Btrfs storage, egress-proxy and
  relay runtime. `ui-server` imported it from 85 files (153 symbols) through
  `@schlessera/brain-ui-sdk/internal`. A third-party backend author installing
  the SDK for its wire protocol and seams received all of it.
- **`brain-common` was mostly Apify.** 3,356 of its 5,107 source lines
  (65.7%) were the Apify control plane, spread over its `./internal/*`
  subpaths, which drove 516 `/internal` imports across 12 packages.
- **The toolkit rule was not applied.** `ui-sdk/internal` held 34 helpers that
  only one backend imports, contrary to the 2026-10-09 rule in
  [backend-authoring-toolkit.md](backend-authoring-toolkit.md).

## Alternatives rejected

- **Delete the daemon line.** That drops the guarantee that matters: the
  local CLI and core stay daemon-free. The rule is narrowed, not removed.
- **Keep the host runtime in the SDK behind a subpath.** A subpath does not
  remove the code, the bin or the Linux-only dependencies from what every SDK
  consumer installs, and `/internal` already showed that a subpath boundary
  is not enforced.
- **A separate repository for the host runtime.** It would break lockstep
  versioning and the single test and release pipeline that the hosted server,
  the backends and the runtime are proved together in.
- **A new seam for storage or sandboxing.** No second implementation is
  plausible within a year; the packages are concrete code in new homes, not
  extension points ([ROADMAP.md, rule 2](../../ROADMAP.md#what-binds-future-work)).

## Consequences

- `ROADMAP.md` states the narrowed rule and lists each new package once it
  exists.
- Each new package is added through the release skill's new-package
  checklist, versions in lockstep and carries its own API report.
- Moving a public name or the `brain-native-store` bin between packages is
  recorded in `docs/integration-contract/package-api.md` under a `CONTRACT:`
  commit, with a changeset that names the break.
