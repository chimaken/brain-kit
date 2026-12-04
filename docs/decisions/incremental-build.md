# `bun run build` reuses a package whose fingerprint still matches

**2026-12-04, maintainer ruling on [#5257](https://github.com/schlessera/brain-kit/issues/5257#issuecomment-7405101425) (criterion 1, option O2).**
It supersedes the part of [ci-build-cache-removal.md](ci-build-cache-removal.md)
("What stays") that kept `bun run build` a full rebuild with no stamp read or
written. The deletion of the dormant isolated CI build operation stands.

## Decision

- **A repeat build skips a package only while its recorded fingerprint
  matches** (`isFresh`, `scripts/build-fingerprint.ts`), and only when nothing
  it references was rebuilt in the same run. Every other package is built.
- **Inputs:** every file under the package's `src/`; its `package.json`; its
  build config and every config it extends, read through any alias; the
  `package.json` and emitted `.d.ts` files of every package it references,
  directly or not; `bun.lock`; the builder's own scripts as loaded (the
  closure of `scripts/build.ts`); and the compiler actually run, by content:
  `node_modules/.bin/tsc` and the TypeScript files it loads, plus the Tailwind
  launcher and CLI for `ui-kit` and `ui-react`.
- **Outputs:** every file under `dist/`, with its path, executable bits and
  contents, and the `tsc -b` build info (or its absence, for a plain config).
- **Fast, content-only.** Every file is read and hashed with xxHash3
  (`Bun.hash.xxHash3`), a non-cryptographic hash: the fingerprint detects
  change, not tampering. No timestamp or stat field is trusted; the tests did
  not need a stat shortcut to be fast.
- **Fail closed.** A missing, unreadable, malformed or other-format record, a
  symlink or special file inside a hashed tree, an unresolvable config parent
  or compiler, or a referenced package without emitted output all mean "no
  fingerprint", and the package rebuilds. The record is deleted before a
  package's compile starts, so a failed or cancelled build rebuilds next time.
- **How a package rebuilds.** If its own fingerprint does not match, its
  `dist/` and build info are deleted and it compiles from clean. If only a
  reference was rebuilt, its verified outputs stay and `tsc -b` updates them.
  Packages are processed in dependency levels for both job counts, so a
  reference is always decided before its dependent. An unselected reference
  whose fingerprint does not match loses its build info, so `tsc -b`
  compiles it again.
- **`--force`** deletes the build info and fingerprint of every selected
  package and its references and compiles them all from clean.
- **Where it lives.** `packages/<dir>/tsconfig.build.fingerprint.json`, beside
  the build info and outside the published `dist/`, gitignored, removed by
  `bun run clean`, packed with `dist/` into the shared CI build
  ([shared-ci-build.md](shared-ci-build.md)) and excluded from the website's
  publication inputs.
- **Receipts.** A reused package is `complete` with no compiler child and
  `reused: true`; a runtime test invocation accepts it as attested
  (`completedBuild`, `scripts/test-invocation.ts`).

## Measured

Host: 16 cores, 30 GB, TypeScript 6.0.3, Bun 1.4.4, one run at a time; all
22 packages; two series. Before this ruling every `bun run build`, repeat or
not, rebuilt all 22 packages (71.6 s on the same host).

| `bun run build` | Wall | Peak RSS |
| --- | --- | --- |
| After `bun run clean` | 49.5–50.1 s | 1,041–1,044 MiB |
| Nothing changed | 0.40–0.43 s | 75–86 MiB |
| One-line edit in a leaf (`ui-server`) | 8.1 s (one package) | 1,041–1,047 MiB |
| One-line edit in `common` (18 packages: `common` from clean, every dependent through `tsc -b`) | 11.3–11.4 s | 576–587 MiB |
| `--force` | 49.4–49.6 s | 1,041–1,044 MiB |

## Why

- The maintainer chose an incremental `bun run build` (O2) over keeping a full
  rebuild and leaving incremental builds to `tsc -b` alone (O1).
- `tsc -b` alone trusts its build info: with `dist/` edited or deleted it emits
  nothing ([tsc-build-references.md](tsc-build-references.md)), and it does not
  see a same-version compiler edit. The fingerprint covers both, so the
  freshness proof of Re-ruling 5 still holds: changed configuration,
  compilers, sources and damaged output always rebuild.
- Checking all 22 fingerprints, every input and output hashed, takes
  137–166 ms; the rest of a no-op build is the workspace lease and the build
  receipt. No stat-based shortcut was needed.
