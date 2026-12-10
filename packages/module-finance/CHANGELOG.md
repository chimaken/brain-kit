# @schlessera/brain-module-finance

## 0.45.1

### Patch Changes

- @schlessera/brain@0.45.1

## 0.45.0

### Minor Changes

- 14b735a: The backend-authoring toolkit rule is enforced (#5256): what both shipped backends imported from `@schlessera/brain-ui-sdk/internal` is now public and `@experimental`. `@schlessera/brain-ui-sdk/server` adds `describeClient`, `promptPrefixFingerprint`, `sessionPromptContext`, `sessionPromptContextLocation`, `SessionPromptFacts`, `sessionReplay`, `sessionReplayLocation`, `projectConversationGuidance`, `toolAdmissionSafety`, `safetyAdmissionRefusal`, `AdmissionSafety`, `AdmissionSafetySnapshot` and `AGENT_INFERENCE_CREDENTIAL_ENV`. `@schlessera/brain-host-runtime` adds the worker-execution helpers `compileWorkerCommandPolicy`, `denyWorkerCommand`, `requestPolicyPermission`, `workerCommandPolicyNote`, `CompiledWorkerCommandPolicy`, `WorkerCommandPolicy`, `WorkerCommandRule`, `workerExecHelpers`, `workerProviderCredentials`, `workspaceWriteRefusal` and `RTK_WORKER_ENV`. They leave the SDK's `/internal` entry (no compatibility promise), with its copies of names already public on `/server`. `@schlessera/brain/module` adds `parseFrontmatter`, `FrontmatterParseOptions` and `ParsedFrontmatter`; the jobs, finance and travel modules use it, and jobs and finance no longer depend on `@schlessera/brain-common`. Behaviour is unchanged.

### Patch Changes

- 8f56a3e: Internal: `brain finance sync` and the ledger hygiene check now read one plan of the files sync would rewrite, instead of two copies of the same loop, so they cannot disagree about which files are stale (#4718). The only observable difference: every file's next content is computed before the first write, so a ledger whose generated-region markers are malformed now stops the sync before any file is written, where earlier ledgers used to be rewritten first.
- 11c0c6d: **#5251:** `brain finance sync` and `brain finance new` write ledgers and the clients `_index.md` through `writeFileSafely`: a failed write (full disk, file-size limit) leaves the document as it was instead of truncated, and `finance new` never replaces an existing ledger.
- 65bb1e4: Apply mechanical formatting to workspace source files.
- 16724d7: Use an Odysseus-world legal-name example in the starter ledger comment.
- Updated dependencies [0238a18]
- Updated dependencies [92f1120]
- Updated dependencies [df1e105]
- Updated dependencies [e3bf372]
- Updated dependencies [8f43b9a]
- Updated dependencies [8f43b9a]
- Updated dependencies [23d6af8]
- Updated dependencies [86003b2]
- Updated dependencies [ee55de1]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [6dc22ae]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [4fdbaa2]
- Updated dependencies [1f2e466]
- Updated dependencies [1f2e466]
- Updated dependencies [cf10c5a]
- Updated dependencies [4fdbaa2]
- Updated dependencies [4fdbaa2]
- Updated dependencies [4fdbaa2]
- Updated dependencies [4fdbaa2]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [788b9f0]
- Updated dependencies [1f2e466]
- Updated dependencies [1f2e466]
- Updated dependencies [1f2e466]
- Updated dependencies [1f2e466]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [3edfc91]
- Updated dependencies [3edfc91]
- Updated dependencies [3edfc91]
- Updated dependencies [3edfc91]
- Updated dependencies [3edfc91]
- Updated dependencies [e878e42]
- Updated dependencies [e878e42]
- Updated dependencies [e878e42]
- Updated dependencies [e878e42]
- Updated dependencies [3edfc91]
- Updated dependencies [e878e42]
- Updated dependencies [3edfc91]
- Updated dependencies [dc54aa6]
- Updated dependencies [f940c26]
- Updated dependencies [e878e42]
- Updated dependencies [a184603]
- Updated dependencies [92f1120]
- Updated dependencies [92f1120]
- Updated dependencies [92f1120]
- Updated dependencies [92f1120]
- Updated dependencies [ad56343]
- Updated dependencies [14b735a]
- Updated dependencies [35217d2]
- Updated dependencies [c25417e]
- Updated dependencies [2a8f7e0]
- Updated dependencies [5530438]
- Updated dependencies [7cba33a]
- Updated dependencies [2801c64]
- Updated dependencies [0b4e96f]
- Updated dependencies [4549834]
- Updated dependencies [4e6a2d8]
- Updated dependencies [c40d04d]
- Updated dependencies [5270e30]
- Updated dependencies [d6da8bf]
- Updated dependencies [0035761]
- Updated dependencies [561091e]
- Updated dependencies [4604ecc]
- Updated dependencies [8de5ecb]
- Updated dependencies [a7169cb]
- Updated dependencies [0ef4dff]
- Updated dependencies [65bb1e4]
- Updated dependencies [dbcab64]
- Updated dependencies [c2b42d7]
- Updated dependencies [44be369]
- Updated dependencies [4e65995]
- Updated dependencies [23e3288]
- Updated dependencies [2bd9041]
- Updated dependencies [a3395c4]
- Updated dependencies [8e9855e]
- Updated dependencies [6887b8c]
- Updated dependencies [5a0ce18]
- Updated dependencies [3fc052f]
- Updated dependencies [98a15b9]
- Updated dependencies [81c8fd1]
- Updated dependencies [8a197a1]
- Updated dependencies [f9b8dde]
- Updated dependencies [14d6986]
- Updated dependencies [dd50bf0]
- Updated dependencies [e1ce188]
- Updated dependencies [6f1d7d9]
- Updated dependencies [3624e5c]
- Updated dependencies [2b101ab]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [7e69bfd]
- Updated dependencies [e40cd41]
- Updated dependencies [c147ba4]
- Updated dependencies [3fce93b]
- Updated dependencies [69e4519]
  - @schlessera/brain@0.45.0

## 0.44.0

### Patch Changes

- 04a6595: Refuse unsupported frontmatter languages before parser engine dispatch in data-only governance, skills, schedules and content workflows. Preserve supported YAML, jobs' legacy JSON scoring input, policy last-valid fallback, approval checks, cache independence and travel's custom YAML date parser.
- Updated dependencies [603a754]
- Updated dependencies [c69d04e]
- Updated dependencies [04a6595]
- Updated dependencies [d2bb3b3]
- Updated dependencies [61c73e2]
- Updated dependencies [800d965]
- Updated dependencies [bde209b]
- Updated dependencies [ff70ec1]
- Updated dependencies [dc5d3c7]
- Updated dependencies [69151ca]
- Updated dependencies [4931275]
- Updated dependencies [caae12d]
- Updated dependencies [066107c]
- Updated dependencies [918b34a]
- Updated dependencies [caae12d]
- Updated dependencies [c5d2755]
- Updated dependencies [8476426]
- Updated dependencies [caae12d]
- Updated dependencies [79bab30]
- Updated dependencies [d5692af]
- Updated dependencies [1faf79c]
  - @schlessera/brain@0.44.0
  - @schlessera/brain-common@0.44.0

## 0.43.1

### Patch Changes

- @schlessera/brain@0.43.1
- @schlessera/brain-common@0.43.1

## 0.43.0

### Patch Changes

- @schlessera/brain@0.43.0
- @schlessera/brain-common@0.43.0

## 0.42.1

### Patch Changes

- @schlessera/brain@0.42.1
- @schlessera/brain-common@0.42.1

## 0.42.0

### Patch Changes

- Updated dependencies [52cbd1d]
- Updated dependencies [8b4fbdc]
- Updated dependencies [3b408f8]
- Updated dependencies [5876df6]
- Updated dependencies [f5433b3]
- Updated dependencies [185803c]
- Updated dependencies [999dbe6]
- Updated dependencies [46056f6]
- Updated dependencies [703a922]
- Updated dependencies [1283ca4]
- Updated dependencies [7a10cdf]
- Updated dependencies [b8862b3]
- Updated dependencies [4914236]
  - @schlessera/brain-common@0.42.0
  - @schlessera/brain@0.42.0

## 0.41.0

### Minor Changes

- a4120ed: Add `@schlessera/brain/module`, the supported entry for module authors (`@experimental` until 1.0). It carries the path-containment and atomic-write helpers (`safeResolve`, `resolveWritable`, `writeFileSafely`, `WriteRefusedError`), the scratch helpers, frontmatter splitting and generated regions, `buildTaxonomy`, `getMarkdownFiles`, `runRegistry`, and completion-provider resolution (`resolveCompletionProvider`, `geminiCompletions`, `GEMINI_FLASH_MODEL`). `CommandContext` gains an optional `completions`, the brain's `completions` config block, so a module command honours the configured provider. The first-party modules now use this entry instead of `@schlessera/brain/internal`, so a module published outside this repository can do everything they do. `GEMINI_FLASH_MODEL` is now typed `string` rather than its literal value.
- 825cd04: Breaking (pre-1.0, ruled on #343 question 1): package entry points now export only the supported API. Names that only brain-kit's own packages used moved to `/internal` entry points, which have no compatibility guarantee and need the same lockstep version: `@schlessera/brain/internal` (path-safety, scratch, generated-region, taxonomy, context and write helpers, in addition to the existing native-handle helpers), and the new `@schlessera/brain-scrape/internal`, `@schlessera/brain-render-template/internal`, `@schlessera/brain-ui-kit/internal`, `@schlessera/brain-ui-server/internal` and `@schlessera/brain-ui-sdk/internal/client`; `@schlessera/brain-ui-sdk/internal` and `@schlessera/brain-backend-pi/internal` gain entries. Other incidental exports were removed: core's database, indexing, ingestion, search, archive, audit, validation, skills-discovery and config-loading functions (use `@schlessera/brain/queries` for content-index reads), the modules' ledger, scoring, routing and database helpers, pi's runtime building blocks, Claude's model-discovery helpers, ui-sdk's per-kind block schemas, tone tables, classification and web-search internals, ui-server's route, cron, staging and keyterm helpers, ui-react's URL helpers and default-root singletons, and the link-policy duplicates on the ui-kit root (use `@schlessera/brain-ui-kit/links`). Every removed or moved name, with its migration path, is listed in `docs/decisions/public-export-boundary.md`. The supported surface includes every type reachable through a public signature; from 1.0, breaking it needs a major version.

### Patch Changes

- 1caadca: Add `@schlessera/brain-common`, an internal-only package with no compatibility promise. Its `./internal/env` entry holds the environment descriptor core and `./internal/frontmatter` holds the cache-free `parseFrontmatter`. The packages that carried byte-identical copies of these files now depend on it instead. Environment and frontmatter parsing behave exactly as before, and every public export is unchanged. module-finance, module-jobs, module-travel and ui-server no longer depend on `gray-matter` directly.
- Updated dependencies [8e5c9e8]
- Updated dependencies [b0815ec]
- Updated dependencies [62cf4d6]
- Updated dependencies [a8f884f]
- Updated dependencies [6cb61cb]
- Updated dependencies [20557bf]
- Updated dependencies [b81ff20]
- Updated dependencies [1caadca]
- Updated dependencies [a4120ed]
- Updated dependencies [08663e0]
- Updated dependencies [825cd04]
- Updated dependencies [e12287d]
- Updated dependencies [2edf82b]
- Updated dependencies [2907722]
- Updated dependencies [1a943d8]
- Updated dependencies [1de5e19]
- Updated dependencies [651718a]
- Updated dependencies [d57dc62]
- Updated dependencies [e632b50]
- Updated dependencies [dbea4f5]
- Updated dependencies [ae61e82]
- Updated dependencies [d4eff9f]
- Updated dependencies [a95a924]
- Updated dependencies [8cb13a6]
- Updated dependencies [a26209c]
- Updated dependencies [7719bca]
- Updated dependencies [2a7de32]
- Updated dependencies [83585eb]
- Updated dependencies [9072d22]
- Updated dependencies [b300bb3]
- Updated dependencies [d641a7d]
  - @schlessera/brain@0.41.0
  - @schlessera/brain-common@0.41.0

## 0.40.0

### Minor Changes

- c8e81ad: Add module dormancy, context estimates and source-preserving CLI toggles with explicit instruction ownership and legacy migration checks.

### Patch Changes

- 1e725f3: Correct the finance directory relocation guide: `clientsDir` alone configures the module's type directory, commands and hygiene check. Remove the redundant taxonomy override and describe ledger/dashboard paths relative to the configured directory.
- 9c830e4: Frontmatter parsing no longer goes through gray-matter's process-wide cache. Two byte-identical documents parsed in one process now get independent data, so changing one can no longer change what is read for the other. Broken frontmatter is reported as invalid on every parse, not only the first; before, a second parse of the same bytes in a long-lived process read as an empty success. The cache also kept every distinct document string in memory for the life of the process, and that is gone. Frontmatter semantics and formatting are unchanged.
- Updated dependencies [b1b83cd]
- Updated dependencies [e977423]
- Updated dependencies [113fa0a]
- Updated dependencies [6b311b2]
- Updated dependencies [fe5c751]
- Updated dependencies [eac3e7a]
- Updated dependencies [5df68f6]
- Updated dependencies [c926d42]
- Updated dependencies [f19da8b]
- Updated dependencies [22ed27c]
- Updated dependencies [9c830e4]
- Updated dependencies [36ad7da]
- Updated dependencies [523ffa8]
- Updated dependencies [c8e81ad]
- Updated dependencies [a39b7bc]
- Updated dependencies [4503591]
- Updated dependencies [fb992c8]
- Updated dependencies [2898ef1]
- Updated dependencies [619ee2b]
- Updated dependencies [2480efe]
- Updated dependencies [a4cc575]
- Updated dependencies [d981938]
- Updated dependencies [ac34a83]
- Updated dependencies [56a9005]
- Updated dependencies [67c7403]
- Updated dependencies [878e6cf]
- Updated dependencies [a5e1ecf]
- Updated dependencies [e977423]
- Updated dependencies [502d6d9]
- Updated dependencies [fa6a62c]
- Updated dependencies [17146c4]
  - @schlessera/brain@0.40.0

## 0.39.0

### Patch Changes

- Updated dependencies [0c19962]
- Updated dependencies [ba23fcc]
  - @schlessera/brain@0.39.0

## 0.38.0

### Minor Changes

- ff023f6: `_index.md` registry tables can be generated from the children's frontmatter. An index opts in with a `registry:` frontmatter block: `columns` (frontmatter keys, plus `title`, `path` and `link`), and optionally `where`, `sort` and `split`. The new `brain registry` command then writes the table between `<!-- brain:generated:registry -->` markers and keeps every byte of the prose around it. It bumps `updated` only on a file whose table changed. An index that was edited while the command ran is left for the next run. An index or child that cannot be read or parsed, and a file with stray or doubled markers, are reported under `invalid` and left as they are. An index or child whose frontmatter never closes is reported the same way. Markers count only on a line of their own, and generated values, module-finance's included, render a line break, a `|` and a `<!--` so they cannot break a table or pass for a marker (`inertGeneratedText`, exported). `brain registry --check` writes nothing and exits 1 when a table is out of date; it is the only form that runs in a directory without a `brain.config`. `brain maintain` runs the same step first, as `registry`. `brain audit` checks an opted-in index for the new `index-stale` warning instead of `index-lag`.

  Core exports the one generated-region mechanism the project uses (`readGeneratedRegion`, `replaceGeneratedRegion`, `rewriteGeneratedRegion`, `splitFrontmatterBlock`). **module-finance changes a written file format:** its ledgers and dashboard now carry `<!-- brain:generated:finance -->` markers instead of `BEGIN GENERATED` / `END GENERATED`. A file with the old markers is still read, and the next `brain finance sync` rewrites it to the new syntax with the same tables. The ledger template ships the new markers.

### Patch Changes

- Updated dependencies [1751c05]
- Updated dependencies [ee55f82]
- Updated dependencies [6757475]
- Updated dependencies [e2325b2]
- Updated dependencies [3c2b20e]
- Updated dependencies [3bcb130]
- Updated dependencies [8c6a3f5]
- Updated dependencies [9ce7d84]
- Updated dependencies [61d2869]
- Updated dependencies [93e12bd]
- Updated dependencies [8c97273]
- Updated dependencies [60e9fbd]
- Updated dependencies [bad7650]
- Updated dependencies [0268bf1]
- Updated dependencies [7668c7c]
- Updated dependencies [3c1310c]
- Updated dependencies [a57da97]
- Updated dependencies [25e4911]
- Updated dependencies [00391fd]
- Updated dependencies [c7aed00]
- Updated dependencies [2ed2d21]
- Updated dependencies [a554aa7]
- Updated dependencies [e499c82]
- Updated dependencies [e89de6e]
- Updated dependencies [968d151]
- Updated dependencies [1c30db2]
- Updated dependencies [995ed30]
- Updated dependencies [d176c64]
- Updated dependencies [5bef3b7]
- Updated dependencies [ff9ebc2]
- Updated dependencies [6b30469]
- Updated dependencies [5d9a179]
- Updated dependencies [55fe04c]
- Updated dependencies [a59b3b1]
- Updated dependencies [548561f]
- Updated dependencies [2fac781]
- Updated dependencies [48377ab]
- Updated dependencies [6f9ab3b]
- Updated dependencies [82f6b55]
- Updated dependencies [54b21fe]
- Updated dependencies [5b9daa4]
- Updated dependencies [2d59201]
- Updated dependencies [8e5229a]
- Updated dependencies [dd5e87f]
- Updated dependencies [d1ad02b]
- Updated dependencies [2b02102]
- Updated dependencies [97baef6]
- Updated dependencies [f82fc83]
- Updated dependencies [9c53741]
- Updated dependencies [8e84ba8]
- Updated dependencies [d4b62d3]
- Updated dependencies [acd47da]
- Updated dependencies [faba978]
- Updated dependencies [3b71a3a]
- Updated dependencies [b5bf884]
- Updated dependencies [ff023f6]
- Updated dependencies [18c4495]
- Updated dependencies [d350daa]
- Updated dependencies [e4b5251]
- Updated dependencies [51ad062]
- Updated dependencies [7e5e363]
- Updated dependencies [bc10acc]
- Updated dependencies [2025590]
- Updated dependencies [4224247]
- Updated dependencies [5b8e614]
- Updated dependencies [cc5b868]
- Updated dependencies [cb19184]
- Updated dependencies [48c4000]
- Updated dependencies [7c513fb]
- Updated dependencies [02b3d13]
- Updated dependencies [2cb91e2]
- Updated dependencies [4cdb0c3]
- Updated dependencies [806d061]
- Updated dependencies [532347f]
- Updated dependencies [02b2c85]
- Updated dependencies [803a496]
  - @schlessera/brain@0.38.0

## 0.37.0

### Patch Changes

- Updated dependencies [dd8ae8a]
- Updated dependencies [0970d31]
- Updated dependencies [b3529ac]
- Updated dependencies [5f7dbb5]
- Updated dependencies [e802456]
- Updated dependencies [acad158]
- Updated dependencies [ac94af4]
- Updated dependencies [95ef35d]
- Updated dependencies [731282f]
- Updated dependencies [2d553e2]
- Updated dependencies [fb1d784]
- Updated dependencies [4fc7f0b]
- Updated dependencies [4157941]
- Updated dependencies [0d28bae]
- Updated dependencies [f4edb02]
- Updated dependencies [af2affb]
  - @schlessera/brain@0.37.0

## 0.36.0

### Patch Changes

- @schlessera/brain@0.36.0

## 0.35.0

### Patch Changes

- Updated dependencies [545f2f9]
- Updated dependencies [7a4b5af]
- Updated dependencies [cc48069]
- Updated dependencies [1ddc4bb]
- Updated dependencies [60e05c6]
- Updated dependencies [84b748c]
- Updated dependencies [8adb53d]
  - @schlessera/brain@0.35.0

## 0.34.1

### Patch Changes

- @schlessera/brain@0.34.1

## 0.34.0

### Patch Changes

- @schlessera/brain@0.34.0

## 0.33.1

### Patch Changes

- @schlessera/brain@0.33.1

## 0.33.0

### Patch Changes

- Updated dependencies [54725c0]
  - @schlessera/brain@0.33.0

## 0.32.0

### Patch Changes

- @schlessera/brain@0.32.0

## 0.31.0

### Patch Changes

- @schlessera/brain@0.31.0

## 0.30.1

### Patch Changes

- @schlessera/brain@0.30.1

## 0.30.0

### Patch Changes

- @schlessera/brain@0.30.0

## 0.29.0

### Patch Changes

- @schlessera/brain@0.29.0

## 0.28.1

### Patch Changes

- @schlessera/brain@0.28.1

## 0.28.0

### Patch Changes

- Updated dependencies [e381a99]
  - @schlessera/brain@0.28.0

## 0.27.0

### Patch Changes

- @schlessera/brain@0.27.0

## 0.26.0

### Patch Changes

- @schlessera/brain@0.26.0

## 0.25.0

### Patch Changes

- @schlessera/brain@0.25.0

## 0.24.0

### Patch Changes

- @schlessera/brain@0.24.0

## 0.23.0

### Patch Changes

- @schlessera/brain@0.23.0

## 0.22.0

### Patch Changes

- @schlessera/brain@0.22.0

## 0.21.0

### Patch Changes

- @schlessera/brain@0.21.0

## 0.20.0

### Patch Changes

- @schlessera/brain@0.20.0

## 0.19.0

### Patch Changes

- @schlessera/brain@0.19.0

## 0.18.0

### Patch Changes

- @schlessera/brain@0.18.0

## 0.17.0

### Patch Changes

- a714ee1: Per-package `test` scripts now pass `--timeout 30000`, so `bun run test` inside a package no longer flakes on bun's 5s default when suites spawn the CLI.
- ef519d1: Harden the publish surface: what a consumer installs now matches what the
  declarations, bundler and runtime actually reach for.

  - `@schlessera/brain-backend-pi` declares `@earendil-works/pi-agent-core`
    (exact-pinned, like its sibling pi pins) instead of borrowing it from
    hoisting — its public `history.d.ts` types reference the package, so a
    strict installer (pnpm, npm with isolated modes) could not typecheck it.
  - `@schlessera/brain-ui-react` sets `sideEffects` to `["**/*.css"]` — the
    blanket `false` licensed bundlers to tree-shake a direct
    `import "@schlessera/brain-ui-react/styles.css"` away entirely.
  - `./theme.css` now resolves from `dist/` (copied verbatim at build) like
    `./styles.css` already did, so both stylesheets survive a dist-only tarball
    and the export map is uniform. The import specifier is unchanged.
  - `@schlessera/brain-module-finance`, `-images` and `-speaking` declare the
    same optional `@types/bun` peer that `-jobs` already carried: their module
    declaration graphs reach `bun:sqlite` types through `@schlessera/brain`.
  - Every package exports `"./package.json"` — tooling like Vite, Tailwind and
    Jest stats it, and the export map previously made that unreachable.
  - `engines.bun` is aligned with reality: bun-runtime packages require
    `>=1.3.5` (the CVE-2026-24910 floor `brain doctor` warns below), and
    packages that import cleanly under plain Node carry no bun engines field.
    Scrape keeps its (bumped) engines despite importing node-clean: its proxy
    fetch path shells out through `Bun.spawn`, so the runtime constraint is
    real even though the import is not.
  - Backend loading in `@schlessera/brain-ui-server` uses `await import()`
    instead of CJS `require()`, and only "the backend package itself is not
    installed" maps to the install-hint error. An installed-but-broken backend
    (missing transitive dep, syntax error, `ERR_REQUIRE_ESM`) now surfaces its
    real error instead of a misleading "not installed".

- Updated dependencies [210446f]
- Updated dependencies [6e1fd43]
- Updated dependencies [a714ee1]
- Updated dependencies [ef519d1]
  - @schlessera/brain@0.17.0

## 0.16.0

### Patch Changes

- @schlessera/brain@0.16.0

## 0.15.0

### Patch Changes

- Updated dependencies [4d3d28a]
- Updated dependencies [0af99c4]
  - @schlessera/brain@0.15.0

## 0.14.0

### Minor Changes

- 59de559: - Added: every package reads the environment in one chokepoint that declares
  each variable, exports the contract (`ENV_VARS`, `resolveEnv`, `readEnvVar`)
  from the package entry, and generates its README env table from it.
  - Added: `ui-server` exports a resolved `ServerConfig` and returns an app handle
    (`config`, `db`, `wsHost`, `isTurnActive`, `cancelActiveTurns`, `close`), so
    two differently-configured apps coexist in one process.
  - Added: `openBrainDb`/`withBrainDb` gate every `brain.db` read on
    `schema_version`; `assertBackendResolvable` refuses to boot when the selected
    agent backend is not installed.
  - Changed: `@schlessera/brain-backend-claude` is an optional peer of
    `ui-server`, not a dependency — a deployment declares the backend it uses.
  - Changed: the module contract carries the config generic through
    `CommandContext`, `HygieneContext` and `CommandModule`, so a module author no
    longer casts a value the loader already validated.
  - Changed: the Gemini providers no longer delete and restore `GOOGLE_API_KEY`
    around client construction.
  - Removed: `configureDb`, `getDb`, `closeDb`, `configureWsHost`,
    `defaultWsHost`, `cancelActiveTurn`, `isTurnActive`, the `brainClient`
    namespace and the `getBackends`/`getBackendsInfo` module functions — their
    replacements live on the app handle.

### Patch Changes

- Updated dependencies [59de559]
  - @schlessera/brain@0.14.0

## 0.13.1

### Patch Changes

- Updated dependencies [01004ef]
  - @schlessera/brain@0.13.1

## 0.13.0

### Patch Changes

- Updated dependencies [a4eb4d0]
- Updated dependencies [fc5c897]
- Updated dependencies [2be49b8]
  - @schlessera/brain@0.13.0

## 0.12.1

### Patch Changes

- @schlessera/brain@0.12.1

## 0.12.0

### Patch Changes

- Updated dependencies [4281c59]
  - @schlessera/brain@0.12.0

## 0.11.0

### Patch Changes

- @schlessera/brain@0.11.0

## 0.10.0

### Patch Changes

- Updated dependencies [e6f55e0]
- Updated dependencies [e33db75]
- Updated dependencies [50f6ec7]
- Updated dependencies [683f3e3]
- Updated dependencies [fc79a8f]
  - @schlessera/brain@0.10.0

## 0.9.0

### Patch Changes

- @schlessera/brain@0.9.0

## 0.8.0

### Patch Changes

- @schlessera/brain@0.8.0

## 0.7.2

### Patch Changes

- @schlessera/brain@0.7.2

## 0.7.1

### Patch Changes

- @schlessera/brain@0.7.1

## 0.7.0

### Patch Changes

- Updated dependencies [b8cbf72]
  - @schlessera/brain@0.7.0

## 0.6.3

### Patch Changes

- @schlessera/brain@0.6.3

## 0.6.2

### Patch Changes

- @schlessera/brain@0.6.2

## 0.6.1

### Patch Changes

- Updated dependencies [89d8a72]
  - @schlessera/brain@0.6.1

## 0.6.0

### Patch Changes

- @schlessera/brain@0.6.0

## 0.5.1

### Patch Changes

- @schlessera/brain@0.5.1

## 0.5.0

### Patch Changes

- @schlessera/brain@0.5.0

## 0.4.0

### Patch Changes

- @schlessera/brain@1.0.0

## 0.3.0

### Patch Changes

- Updated dependencies [9e4668b]
- Updated dependencies [e08752c]
  - @schlessera/brain@0.3.0

## 0.2.1

### Patch Changes

- Republish with correct internal dependency pins. The 0.2.0 manifests pinned
  cross-dependencies to 0.1.0, a version that was never published, making five
  of the eight packages uninstallable.
- Updated dependencies
  - @schlessera/brain@0.2.1

## 0.2.0

### Minor Changes

- rename brainform to brain-kit

### Patch Changes

- Updated dependencies
  - @schlessera/brain@0.2.0
