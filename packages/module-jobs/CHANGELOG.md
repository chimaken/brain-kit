# @schlessera/brain-module-jobs

## 0.45.1

### Patch Changes

- @schlessera/brain@0.45.1
- @schlessera/brain-scrape@0.45.1

## 0.45.0

### Minor Changes

- 14b735a: The backend-authoring toolkit rule is enforced (#5256): what both shipped backends imported from `@schlessera/brain-ui-sdk/internal` is now public and `@experimental`. `@schlessera/brain-ui-sdk/server` adds `describeClient`, `promptPrefixFingerprint`, `sessionPromptContext`, `sessionPromptContextLocation`, `SessionPromptFacts`, `sessionReplay`, `sessionReplayLocation`, `projectConversationGuidance`, `toolAdmissionSafety`, `safetyAdmissionRefusal`, `AdmissionSafety`, `AdmissionSafetySnapshot` and `AGENT_INFERENCE_CREDENTIAL_ENV`. `@schlessera/brain-host-runtime` adds the worker-execution helpers `compileWorkerCommandPolicy`, `denyWorkerCommand`, `requestPolicyPermission`, `workerCommandPolicyNote`, `CompiledWorkerCommandPolicy`, `WorkerCommandPolicy`, `WorkerCommandRule`, `workerExecHelpers`, `workerProviderCredentials`, `workspaceWriteRefusal` and `RTK_WORKER_ENV`. They leave the SDK's `/internal` entry (no compatibility promise), with its copies of names already public on `/server`. `@schlessera/brain/module` adds `parseFrontmatter`, `FrontmatterParseOptions` and `ParsedFrontmatter`; the jobs, finance and travel modules use it, and jobs and finance no longer depend on `@schlessera/brain-common`. Behaviour is unchanged.

### Patch Changes

- 8f56a3e: Internal: removes code only tests used (#4697). The jobs module drops the unexported-from-root `SOURCE_STATUSES` list and `BaseAdapter`'s two forwarding methods (the SimplyHired and We Work Remotely adapters call `stripHtml` and `parseRssItems` from `@schlessera/brain-scrape` directly); the images module drops `sizeToNearestGeminiAspect`, which no report called. No entry-point export, CLI output or stored field changes.
- 8f56a3e: Internal: the jobs module formats a salary range and reads stored tags in one place each (#4717). Output is byte-identical on the pinned runtime, and number grouping is now pinned to `en-US` (including the stored `salary_raw` the Remote OK adapter builds) instead of following the runtime's default locale. One display difference: a stored `tags` value that is not a JSON array of strings, which the module's own writers never produce, no longer prints a `Tags:` line in the review list, detail view or interactive card; the `--json` projection already treated it as an empty list.
- e802981: `FetchOptions` gains an optional `maxBytes` (#4768). When it is set, `ScrapeClient.getJson`, `getPage` and `getText` read at most that many bytes of a response body, the body of a non-2xx response included: a longer body is refused as it streams in, its stream is cancelled, and that request fails. Unset, behaviour is unchanged, and `get` always returns its `Response` unread. The robots.txt fetcher uses the same bounded reader with its existing limit.

  module-jobs now bounds what one board response may carry: 32 MiB for a listing page or API response and 8 MiB for a detail page. A response past its bound fails that page, counted like any other failed fetch; the rest of the run continues.

- c29fd0f: The jobs and diagrams manifests no longer load their runtime when core imports them, which it does in every `brain` process (#4797). The jobs settings form reads its board labels and browser needs from `JOB_BOARDS` instead of instantiating every scrape adapter, and the scoring migration loads `yaml` on its first call; the diagrams manifest loads its hygiene check, the SVG model and `yaml` only when an audit runs the check. The settings form, the migration and the hygiene findings are unchanged.
- 8f56a3e: Opening `jobs.db` no longer writes to it (#4809). Every open used to seed two `jobs_metadata` threshold rows with `INSERT OR IGNORE`, which takes the write lock even when it inserts nothing, so `brain jobs review`, the `jobs_review` MCP tool and the show, stats and search commands failed with `database is locked` while another process held a write for longer than the five-second busy timeout. Nothing read those rows (scoring takes its thresholds from the criteria file), so the seed and the unused internal `getMetadata`/`setMetadata` accessors are gone. Rows already present in an existing database are left as they are.
- 8f56a3e: Deduplication and the `duplicate_of` lookups no longer read the whole jobs table (#4810). Without planner statistics, SQLite preferred the index on the boolean `is_duplicate` column over the fingerprint index, so each duplicated fingerprint read every non-duplicate row, and every `duplicate_of = ?` statement (ingest refresh, delete, `jobs gc --purge`) scanned the table. `jobs.db` moves to internal schema version 3 on its first open: the `is_duplicate` index and three indexes no statement uses (`company_normalized`, `title_normalized`, `published_at`) are dropped once, and `duplicate_of` gains an index. An up-to-date database is opened without any write. `runDedup` now applies its duplicate marks in one transaction, so a failure part-way marks nothing. No column, `--json` output or MCP shape changes.
- 8f56a3e: Scoring and job deletion are now all or nothing (#4811). `scoreNewJobs` and `rescoreAllJobs` (what the settings form's "Rescore now" runs) apply their updates in one transaction, so a pass that fails part-way leaves every row with its previous score instead of a mix, and they read their candidates in pages of 500 by id instead of loading every job description at once. `deleteJob` removes the search row, the duplicate references and the job in one transaction, so a failure can no longer leave a job that search does not find. Scores on success and every `--json` shape are unchanged.
- 2770d2f: Harden non-core packages and relays:

  - `@schlessera/brain-ui-sdk`: Classify oversized Gemini Files lifecycle responses (exceeding 1 MiB while within the turn byte allowance) as HTTP 502 `response_too_large` instead of `upstream_unreachable`, document `AdmissionSafety.pendingRecording`'s non-rejecting contract, and harden bare `pendingRecording()` awaits and `guardedStream` to fail closed without unhandled rejections (#5136).
  - `@schlessera/brain-scrape`: Bring the browser semaphore and session to parity with `@schlessera/brain-render-puppeteer` (synchronous `concurrency`/`maxQueue` validation, wait timeouts, `close()` rejecting queued waiters and preventing post-close relaunches, detached `page.close()`, bounded `browser.close()`, and `.unref()` on `idleTimer`) (#5148, #2498). Validate initial `http:`/`https:` schemes regardless of `addressPolicy`, pass `--` before the URL to `curl`, enforce streaming `maxBytes` caps and explicit status `0` transport errors on the proxy path, and cancel unread `response.body` before native 429/5xx retries (#5149).
  - `@schlessera/brain-module-jobs`: Validate `http:`/`https:` URLs in `openUrl` before spawning the platform browser launcher (#5154).
  - `@schlessera/brain-module-diagrams`: Route `brain diagram check` file arguments through `brainRelativeArgument` and `safeResolve`, matching `export` and `build` (#5155).
  - `@schlessera/brain-backend-claude`: Replace `as any` casts on `tool_progress` and OTLP `resourceLogs` payloads with runtime shape guards so malformed fields degrade cleanly (#5141).

- 11c0c6d: **#5251:** `brain jobs` keeps scraped text out of frontmatter and reads without writing.

  - `brain jobs scaffold` writes the opportunity's `title` and `summary` as escaped YAML strings, so a scraped company or title holding a backslash, a quote, a line break or a control character can no longer end the frontmatter or add a key. `status.md` is written through `writeFileSafely` and never replaces an existing file.
  - `brain jobs review`, `search`, `show`, `stats`, `open` and the MCP tool `jobs_review` open an existing database read-only: no journal-mode pragma and no schema migration, so they work on a read-only file or mount including on a database whose schema migration is still pending. A WAL database in a directory where SQLite cannot create its `-shm` index is read as immutable when no `-wal` holds content the main file lacks; otherwise the read is refused rather than returning older rows. An absent database is still created, as before.
  - Schema creation and migration run in one immediate transaction; an up-to-date database is still opened without a write.
  - Every subcommand closes its database when a statement fails part-way, and a malformed stored score breakdown is skipped explicitly instead of by a catch-all.

- 65bb1e4: Apply mechanical formatting to workspace source files.
- Updated dependencies [0238a18]
- Updated dependencies [92f1120]
- Updated dependencies [82b4117]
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
- Updated dependencies [e802981]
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
- Updated dependencies [8f56a3e]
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
- Updated dependencies [788bee7]
- Updated dependencies [2770d2f]
- Updated dependencies [a184603]
- Updated dependencies [92f1120]
- Updated dependencies [92f1120]
- Updated dependencies [92f1120]
- Updated dependencies [92f1120]
- Updated dependencies [82b4117]
- Updated dependencies [82b4117]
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
- Updated dependencies [abd5fd6]
- Updated dependencies [c147ba4]
- Updated dependencies [3fce93b]
- Updated dependencies [69e4519]
  - @schlessera/brain@0.45.0
  - @schlessera/brain-scrape@0.45.0

## 0.44.0

### Minor Changes

- 79bab30: A strict, voice or autonomous turn now sees its own applications in the same turn (#2848). Its worker reads a turn data tree at `/tmp/brain-worker-data`: the documents as the turn started plus every change the turn's host applications committed, with a search index the server brings up to date before the next search. `brain` commands in either shell, Claude's `brain` MCP server and pi's brain tools, `read_file`, `grep`, `brain_read` and shell use it as their data root, while `brain.config.ts`, modules and module settings still load from the frozen view at the brain path. A peer's change made during the turn does not enter it. Admission copies the startup documents into the tree and seeds its index (about 0.1-0.4 s on 2,000 notes).

  Claude's `Read`, `Grep` and `Glob`, and shell commands that name the brain path, still see the turn-start bytes. A Claude `Read` of a file the turn changed is refused and names `mcp__brain__brain_read`, which reads the current version.

  A provider-restricted turn's own applications now reach its private search index too (#2846), and no masked document does: a change enters only if its path is outside the masked folders, neither its result nor its base declares a type the recipient may not see, and its base is what the turn could already see, never a peer's. Such a turn's `brain_add` plans on its own data tree and index, in a masked worker. The private index is now read-only to the agent: `brain index` and `brain` CLI captures inside a masked turn fail, and the server keeps it current instead.

  Core maps a worker's `BRAIN_WORKER_CONFIG_ROOT` back to its `BRAIN_WORKER_DATA_ROOT` during root discovery, and readers there retry `SQLITE_READONLY_RECOVERY` and `SQLITE_BUSY_RECOVERY` a bounded number of times. `@schlessera/brain/module` exports `configurationRoot(root)`; jobs scoring reads `settings/jobs.json` and its criteria document through it. `BackendBridge.awaitIndex` takes the tool's input as an optional second argument.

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
  - @schlessera/brain-scrape@0.44.0

## 0.43.1

### Patch Changes

- @schlessera/brain@0.43.1
- @schlessera/brain-scrape@0.43.1
- @schlessera/brain-common@0.43.1

## 0.43.0

### Patch Changes

- @schlessera/brain@0.43.0
- @schlessera/brain-scrape@0.43.0
- @schlessera/brain-common@0.43.0

## 0.42.1

### Patch Changes

- @schlessera/brain@0.42.1
- @schlessera/brain-scrape@0.42.1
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
  - @schlessera/brain-scrape@0.42.0

## 0.41.0

### Minor Changes

- a4120ed: Add `@schlessera/brain/module`, the supported entry for module authors (`@experimental` until 1.0). It carries the path-containment and atomic-write helpers (`safeResolve`, `resolveWritable`, `writeFileSafely`, `WriteRefusedError`), the scratch helpers, frontmatter splitting and generated regions, `buildTaxonomy`, `getMarkdownFiles`, `runRegistry`, and completion-provider resolution (`resolveCompletionProvider`, `geminiCompletions`, `GEMINI_FLASH_MODEL`). `CommandContext` gains an optional `completions`, the brain's `completions` config block, so a module command honours the configured provider. The first-party modules now use this entry instead of `@schlessera/brain/internal`, so a module published outside this repository can do everything they do. `GEMINI_FLASH_MODEL` is now typed `string` rather than its literal value.
- 825cd04: Breaking (pre-1.0, ruled on #343 question 1): package entry points now export only the supported API. Names that only brain-kit's own packages used moved to `/internal` entry points, which have no compatibility guarantee and need the same lockstep version: `@schlessera/brain/internal` (path-safety, scratch, generated-region, taxonomy, context and write helpers, in addition to the existing native-handle helpers), and the new `@schlessera/brain-scrape/internal`, `@schlessera/brain-render-template/internal`, `@schlessera/brain-ui-kit/internal`, `@schlessera/brain-ui-server/internal` and `@schlessera/brain-ui-sdk/internal/client`; `@schlessera/brain-ui-sdk/internal` and `@schlessera/brain-backend-pi/internal` gain entries. Other incidental exports were removed: core's database, indexing, ingestion, search, archive, audit, validation, skills-discovery and config-loading functions (use `@schlessera/brain/queries` for content-index reads), the modules' ledger, scoring, routing and database helpers, pi's runtime building blocks, Claude's model-discovery helpers, ui-sdk's per-kind block schemas, tone tables, classification and web-search internals, ui-server's route, cron, staging and keyterm helpers, ui-react's URL helpers and default-root singletons, and the link-policy duplicates on the ui-kit root (use `@schlessera/brain-ui-kit/links`). Every removed or moved name, with its migration path, is listed in `docs/decisions/public-export-boundary.md`. The supported surface includes every type reachable through a public signature; from 1.0, breaking it needs a major version.
- e12287d: Breaking: module hygiene checks no longer receive a raw `ctx.db` connection to `brain.db`. `HygieneContext` is now `{ queries, root, config }`, where `queries` is a frozen `ContentIndexQueries` object core binds to the brain root: the nine `@schlessera/brain/queries` operations, called with the same options minus `brainPath`. A check that read SQL must call the matching query and throw on `ok: false`; the audit reports that as a failed `module-hygiene` check. The jobs `jobs-stage` check now uses `findIndexDocuments`, with the same selection, and fails visibly when the index is missing or incompatible instead of reading SQL.

### Patch Changes

- 1caadca: Add `@schlessera/brain-common`, an internal-only package with no compatibility promise. Its `./internal/env` entry holds the environment descriptor core and `./internal/frontmatter` holds the cache-free `parseFrontmatter`. The packages that carried byte-identical copies of these files now depend on it instead. Environment and frontmatter parsing behave exactly as before, and every public export is unchanged. module-finance, module-jobs, module-travel and ui-server no longer depend on `gray-matter` directly.
- b300bb3: Repair packaged documentation links to the integration contract's authoritative surface files. Runtime behavior is unchanged.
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
  - @schlessera/brain-scrape@0.41.0

## 0.40.0

### Minor Changes

- 3991148: Add the read-only jobs_review MCP tool, sharing validated queue access with the CLI and leaving missing databases uncreated.
- c8e81ad: Add module dormancy, context estimates and source-preserving CLI toggles with explicit instruction ownership and legacy migration checks.
- 4503591: Add schema-driven module Settings with per-module JSON overrides, validated revision-guarded saves, explicit source-preserving migrations and separate lifecycle/actions. Jobs exposes its complete scoring format, adapter choices and execution settings, preserving legacy scoring representation during migration and edits.
- 14bacbb: BREAKING before 1.0: browser loads now enforce robots.txt and Crawl-delay on main-frame navigation, including redirects, and use the package User-Agent by default. Share HTTP/browser policy state per run, add an origin-scoped per-call permission override, and include policy waits in the page budget while preserving jobs JSON/status shapes.
- 3811290: Approved pre-1.0 breaking SiteAdapter migration (#344/#545): AdapterResult now
  requires an evidence-derived status (ok, empty, unparseable or not_run).
  ok([]) reports diagnostic unparseable rather than implying confirmed empty.
  All ten jobs boards now implement the shared SiteAdapter and execute through
  runAdapters in selection order, with owned-browser cleanup and isolated source
  failures. The jobs CLI report/status/cursor semantics remain unchanged.

  Embedding migration: replace jobs ScraperAdapter with JobAdapter and jobs
  ScrapeResult with brain-scrape AdapterResult<RawJob>; replace
  bind(ctx).scrape(opts) with scrape(ctx, options), lastCursor with cursor and
  result.jobs with result.items. Source identity comes from the adapter's
  id/source or the runner outcome's id. Job-specific metadata, PageLedger,
  enrichment, persistence and scoring remain in module-jobs.

### Patch Changes

- a52371d: Use the four curated job boards when board settings are omitted, deriving schema, settings choices and scraper defaults from each board's declared policy. Preserve explicit brain config selections and per-key JSON overrides.
- 9c830e4: Frontmatter parsing no longer goes through gray-matter's process-wide cache. Two byte-identical documents parsed in one process now get independent data, so changing one can no longer change what is read for the other. Broken frontmatter is reported as invalid on every parse, not only the first; before, a second parse of the same bytes in a long-lived process read as an empty success. The cache also kept every distinct document string in memory for the life of the process, and that is gone. Frontmatter semantics and formatting are unchanged.
- adcf1f9: Make the contributed daily scrape follow configured boards without adding every board or browser board. Existing user-authored schedules are not rewritten.
- 96e845e: Reject missing or invalid jobs-search limits with usage guidance before opening the database.
- 619ee2b: Use the Odysseus world consistently in fixture corpora, package guidance and examples.
- a5e1ecf: Reject unknown and retired job boards before execution or settings writes; honor explicit empty selections and retain settings diagnostics during CLI dispatch.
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
- Updated dependencies [14bacbb]
- Updated dependencies [a4cc575]
- Updated dependencies [d981938]
- Updated dependencies [ac34a83]
- Updated dependencies [56a9005]
- Updated dependencies [67c7403]
- Updated dependencies [3811290]
- Updated dependencies [878e6cf]
- Updated dependencies [a5e1ecf]
- Updated dependencies [e977423]
- Updated dependencies [502d6d9]
- Updated dependencies [fa6a62c]
- Updated dependencies [17146c4]
  - @schlessera/brain@0.40.0
  - @schlessera/brain-scrape@0.40.0

## 0.39.0

### Patch Changes

- Updated dependencies [0c19962]
- Updated dependencies [ba23fcc]
  - @schlessera/brain@0.39.0
  - @schlessera/brain-scrape@0.39.0

## 0.38.0

### Minor Changes

- 8e5229a: The job pipeline now lives in frontmatter. An opportunity's `status.md` records `stage` (`researching` to `offer`, or `closed`), `fit`, `applied`, `next_step` (with its date in `deadline`) and `closed_reason`.
  - `brain jobs scaffold` writes `stage: researching`, `tags: [job-search]` and the research-opportunity section set.
  - The `research-opportunity` and `interview-scheduled` skills set these fields instead of editing prose and the index table.
  - New `brain jobs pipeline` gives the opportunities' `_index.md` a registry spec, with an Active and a Closed table by `stage`, and regenerates it. From then on `brain registry` and `brain maintain` keep it current. It refuses, with the file untouched, an index whose frontmatter it cannot extend safely, and a path outside the brain root.
  - Two `jobs-stage` audit checks flag an opportunity without a stage and one still researching after 60 days.
  - A registry `split` can now be `{ key, tables: { Label: [values] } }`, one table per label.
  - `runRegistry` and `registrySpecSchema` are exported from `@schlessera/brain`.

### Patch Changes

- 12bed13: The Built In and NoDesk boards now read the company from each job card instead of storing it as `Unknown`. Built In reads the card's company link; NoDesk reads the result card's company heading and no longer takes a neighbouring card's company. Rows already stored pick up the company on the next scrape.
- 35d8fe3: The reasons recorded for the jobs boards that are off by default no longer say "Cloudflare 403 or empty responses" for three boards where that is no longer true. `builtin` now gives the browser reason `nodesk` and `dice` give, `simplyhired` names the intermittent rate limiting that was measured, and `jobgether` names the robots.txt rule that limits a run to one page.
- ddbaaa9: The `research-opportunity` and `interview-scheduled` skills now resolve the opportunity directory before writing, as `brain jobs scaffold` does: `taxonomy.types.opportunity.dir` from `brain config check --json`, else the module's `opportunitiesDir` from `brain config get`. They stop when the config is invalid or the module is not enabled, and every path they name goes through the resolved directory. A brain that moved its opportunities with `opportunitiesDir` no longer gets new files in `career/opportunities`.
- 259c934: The NoDesk board no longer stores category pages such as `full-time-remote` as jobs. It reads only the title link of each result card, and waits for the result cards rather than the page's navigation before reading.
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
- Updated dependencies [550a41e]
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
  - @schlessera/brain-scrape@0.38.0

## 0.37.0

### Minor Changes

- ba4ef6b: A job board that parses nothing says so, instead of reporting zero found and
  zero errors.

  `jobs scrape` now reports a **state** per board rather than only a count, in the
  run summary and in the `--json` envelope's `sources[]` rows: `ok`, `empty`
  (the board's own envelope, carrying no postings), `unparseable` (a page arrived,
  did not say it was empty, and yielded nothing) or `not_run` (nothing readable
  arrived at all). `empty` is the only zero-row state allowed to carry no errors, and an
  adapter may only claim it from a positive signal — an API answering with its
  envelope and an empty record list, a feed with a channel and no item markup
  at all — so a
  board with no way to prove its own empty state reports a served page it read
  nothing off as drift.

  Fed a page that is not its board's, every one of the eleven adapters now
  reports; four of them returned in silence before. `remoteineurope`, whose
  domain 301s to another job site and answers 200 there, is the one this was
  named after: it reports an error per page, and names the site that served the
  redirect. Every selected board keeps a row in the report, including one whose
  adapter never returned, and `scrape_runs.status` follows — `unparseable` and
  `not_run` are logged as `failed`, so a board that could not be read stops
  advancing its cursor.

  `@schlessera/brain-scrape` gains `ScrapeClient.getPage`, which returns a text
  body alongside the URL it was actually served from. `getText` delegates to it
  and is unchanged.

- 7581178: `remotive` is no longer enabled by default. Its `robots.txt` disallows `/api/*`,
  the only path the adapter fetches, so every run ended in five refused requests.
  The adapter stays, and `jobs scrape remotive` or a `boards` entry still selects
  it, but it can only succeed with the site's permission.
- bcb16c7: `jobs scrape` follows a job with no description to its own page on the board
  (`source_url`, only on the hosts the adapter names, never the apply link) and takes the description from that page's
  `JobPosting` structured data. This covers `nodesk`, `simplyhired`, `dice`,
  `remotelyde` and `jobgether`. `builtin` now reads its descriptions from its own
  listing's structured data. A row that already has a description, from the feed
  or an earlier run, is not fetched, and two rows for one posting cost one
  request (none, if either already has a description). The description is stored
  as the page served it and stripped once. Detail requests go through the run's shared client and the run's
  `--proxy`, so robots.txt and per-host pacing apply, with a 2 s floor between
  detail requests to one host (retries and redirects are not paced separately;
  see #259). The new `enrichment` config (`concurrency`, default 4;
  `maxDetailPages`, default 100, `0` = off) bounds them, and the cap is shared
  round-robin across boards. Each board's row in the `--json` report gains
  `jobs_enriched`, `enrichment_failed` and `enrichment_truncated`, and a non-zero
  failed or truncated count also has a line in `errors`. A failed detail page never
  costs the row. A stored row that gains a description is scored again, and an
  automatic queue or dismiss decision on it is reconsidered. A decision a person
  made is kept.
- ea9f125: Re-scraping a stored job now refreshes its `source_url` and `company`, so an
  adapter repair reaches rows stored before it. A changed company or title
  recomputes `company_normalized`, `title_normalized` and `fingerprint`, and
  rebuilds the job's full-text row. An incoming `Unknown` company never replaces
  a real one. When a row's fingerprint changes, it leaves its dedup group: it
  stops being marked as a duplicate, the rows marked as duplicates of it are
  released, and the dedup pass after the scrape regroups them.
- 97d19d9: Removed the `remoteineurope` board, which was retired because its domain now
  redirects every page to We Work Remotely (already scraped as `weworkremotely`).
  It is gone from `ALL_SOURCES` and the default `SOURCES`. `jobs scrape
remoteineurope` now exits 1 and says the board was retired. Before, it fetched
  the redirected pages and reported that it could parse nothing from them. A `boards` config that names it gets the same reason
  as a warning, and the other boards still run. The new `RETIRED_SOURCES` export
  lists retired names with their reasons.
- c75da0d: JSON-LD extraction moves into the scraping base, and the `JobPosting` mapping
  into one place in `module-jobs`.

  `extractJsonLd(html)` matches an `application/ld+json` script whatever other
  attributes it carries, in whatever order, quoted or not — measured against real
  boards, the bare-tag pattern this replaces saw none of them — and reports a
  malformed tag as one error instead of throwing or swallowing it.
  `jsonLdNodes`, `jsonLdByType` and `itemListEntries` flatten the four shapes a
  page serves nodes in: bare, an array, a `@graph`, or nested inside another
  node.

  On top of it, `module-jobs` gains one shared mapper: both documented
  `baseSalary` shapes reach the same internal figure, hourly and monthly rates
  are annualized through the factor `salary.ts` already uses, employment type is
  read in the spellings boards actually write, and a publication date that is not
  ISO-8601 — Jobgether serves a JavaScript `Date.toString()` — is converted or
  dropped rather than stored as an ISO string it is not. An `ItemList` that names
  jobs without describing them comes back as references, never as rows with an
  invented company.

  The remotely.de adapter loses its private copy of all of this and reads through
  the shared path instead. Wiring the remaining boards onto it is per-board work.

### Patch Changes

- ef5fba5: No behaviour change. The jobgether adapter's comments no longer say it is
  capped at ten rows or that the endpoint can only page by query string. The
  page size is the server's, and a POST body can page too, which is the route the
  scraping-politeness decision rules out.
- a8fbf67: No behaviour change. A one-line comment in the jobgether adapter, where it
  makes its single request, now points at `docs/decisions/scraping-politeness.md`,
  the record of why the board is capped at one page.
- 75e6e19: `jobs scrape jobgether` and `jobs scrape remotelyde` store job postings again.

  Both boards reported rows that were not jobs. `jobgether` fetched five
  `/remote-jobs/<location>/<category>` pages that answer HTTP 410; it now reads
  the JSON endpoint the site's `robots.txt` points a crawler at, in one request
  with no query string, and every row carries a title, a company and an ISO
  posting date. `remotelyde` fell back to scanning `href="/remote-jobs/<slug>"`,
  which is the site's own category navigation, so every stored row was a
  navigation link with the company `Unknown`; it now parses the `/job/<slug>`
  cards, from `www` and `/remote-jobs/seite/<n>` rather than from the apex and a
  `?page=` query that both redirect. A card whose company or title cannot be read
  is dropped with an error naming the field, instead of being stored as
  `Unknown`.

- 7c79a42: `brain jobs scrape dice` stores an openable link. Dice is the only board whose
  result card carries a relative `href`, and the adapter handed it on unchanged,
  so every stored row's `url` and `source_url` was `/job-detail/<guid>` — a link
  nothing in the review queue, an opportunity doc or the CLI could follow. The
  card link is now resolved against `https://www.dice.com`, the way every other
  adapter already prefixes its origin.

  The company comes off the card's `/company-profile/` link instead of being
  guessed at by scanning the card's text lines, which had left one row in ten
  stored as the literal `Unknown`.

  `source_id` is unchanged — still the relative path — so the next scrape updates
  the rows already stored rather than inserting a second copy of each. The ingest
  upsert refreshes `url` but not `source_url` or `company`, so a row stored before
  this release keeps the older values in those two fields; new rows are correct in
  all three.

- ead8379: When a re-scraped job joins an existing dedup group, a duplicate whose canonical
  was deleted (by `jobs gc --purge` or a delete) stays hidden. Before, regrouping
  released it back into the review queue.
- e21686c: Manifest only: `happy-dom` joins this package's devDependencies, so the three
  browser boards' page extractors can be run against their committed fixtures in
  a test without launching Chrome. Nothing a consumer installs or calls changes —
  `dependencies`, `peerDependencies`, `exports` and `engines` are untouched — but
  the manifest ships, so this is recorded rather than waved through.
- Updated dependencies [dd8ae8a]
- Updated dependencies [0970d31]
- Updated dependencies [ba4ef6b]
- Updated dependencies [b3529ac]
- Updated dependencies [5f7dbb5]
- Updated dependencies [e802456]
- Updated dependencies [acad158]
- Updated dependencies [ac94af4]
- Updated dependencies [95ef35d]
- Updated dependencies [731282f]
- Updated dependencies [d242f3a]
- Updated dependencies [f6d3e4f]
- Updated dependencies [2d553e2]
- Updated dependencies [fb1d784]
- Updated dependencies [4fc7f0b]
- Updated dependencies [4157941]
- Updated dependencies [0d28bae]
- Updated dependencies [f4edb02]
- Updated dependencies [af2affb]
- Updated dependencies [c75da0d]
  - @schlessera/brain@0.37.0
  - @schlessera/brain-scrape@0.37.0

## 0.36.0

### Patch Changes

- @schlessera/brain@0.36.0
- @schlessera/brain-scrape@0.36.0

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
  - @schlessera/brain-scrape@0.35.0

## 0.34.1

### Patch Changes

- @schlessera/brain@0.34.1
- @schlessera/brain-scrape@0.34.1

## 0.34.0

### Patch Changes

- @schlessera/brain@0.34.0
- @schlessera/brain-scrape@0.34.0

## 0.33.1

### Patch Changes

- @schlessera/brain@0.33.1
- @schlessera/brain-scrape@0.33.1

## 0.33.0

### Patch Changes

- Updated dependencies [54725c0]
  - @schlessera/brain@0.33.0
  - @schlessera/brain-scrape@0.33.0

## 0.32.0

### Patch Changes

- Updated dependencies [82f5971]
  - @schlessera/brain-scrape@0.32.0
  - @schlessera/brain@0.32.0

## 0.31.0

### Patch Changes

- @schlessera/brain@0.31.0
- @schlessera/brain-scrape@0.31.0

## 0.30.1

### Patch Changes

- @schlessera/brain@0.30.1
- @schlessera/brain-scrape@0.30.1

## 0.30.0

### Patch Changes

- @schlessera/brain@0.30.0
- @schlessera/brain-scrape@0.30.0

## 0.29.0

### Patch Changes

- @schlessera/brain@0.29.0
- @schlessera/brain-scrape@0.29.0

## 0.28.1

### Patch Changes

- @schlessera/brain@0.28.1
- @schlessera/brain-scrape@0.28.1

## 0.28.0

### Patch Changes

- Updated dependencies [e381a99]
  - @schlessera/brain@0.28.0
  - @schlessera/brain-scrape@0.28.0

## 0.27.0

### Patch Changes

- @schlessera/brain@0.27.0
- @schlessera/brain-scrape@0.27.0

## 0.26.0

### Patch Changes

- @schlessera/brain@0.26.0
- @schlessera/brain-scrape@0.26.0

## 0.25.0

### Patch Changes

- @schlessera/brain@0.25.0
- @schlessera/brain-scrape@0.25.0

## 0.24.0

### Patch Changes

- @schlessera/brain@0.24.0
- @schlessera/brain-scrape@0.24.0

## 0.23.0

### Patch Changes

- @schlessera/brain@0.23.0
- @schlessera/brain-scrape@0.23.0

## 0.22.0

### Patch Changes

- @schlessera/brain@0.22.0
- @schlessera/brain-scrape@0.22.0

## 0.21.0

### Patch Changes

- @schlessera/brain@0.21.0
- @schlessera/brain-scrape@0.21.0

## 0.20.0

### Patch Changes

- @schlessera/brain@0.20.0
- @schlessera/brain-scrape@0.20.0

## 0.19.0

### Patch Changes

- @schlessera/brain@0.19.0
- @schlessera/brain-scrape@0.19.0

## 0.18.0

### Patch Changes

- @schlessera/brain@0.18.0
- @schlessera/brain-scrape@0.18.0

## 0.17.0

### Patch Changes

- 210446f: Unify boolean environment parsing across all packages: every boolean variable
  now accepts 1/true/on/yes and 0/false/off/no (case-insensitive, trimmed), and
  an unset, empty, or unrecognised value falls back to the variable's documented
  default instead of being misread. Defaults and directions are unchanged;
  previously `"1"`-only flags (the Chrome sandbox switches, `TRUST_PROXY`,
  `BRAIN_UI_DANGEROUSLY_DISABLE_AUTH`, `BRAIN_UI_ALLOW_PASSWORD`,
  `BRAIN_UI_ALLOW_LOOPBACK_ORIGIN`) accept the full truthy set, and the disable
  set for `BRAIN_UI_REVERSE_GEOCODE` / `BRAIN_UI_MODEL_DISCOVERY` gains `no`.
  `NO_COLOR` keeps its presence-based contract. Published descriptor types
  (`ENV_VARS` shapes) are unchanged.
- 6e1fd43: Fix per-connection protocol state never reaching the WS dispatcher (declared
  protocolRev was dropped, so the rev-3 turnId-echo requirement was never
  enforced), extract the tool-view diff engine into `lib/diff.ts`, and clean up
  dead imports/variables surfaced by the new oxlint gate.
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
  - @schlessera/brain-scrape@0.17.0

## 0.16.0

### Patch Changes

- Updated dependencies [f068ec2]
  - @schlessera/brain-scrape@0.16.0
  - @schlessera/brain@0.16.0

## 0.15.0

### Minor Changes

- f429307: Add `@schlessera/brain-scrape`, the scraping base, and move `module-jobs` onto
  it.

  `module-jobs` had grown two scrapers. One was an `adapters/` directory behind a
  base class with a `needsBrowser` flag; the other was a `browser-scrape.ts` with
  its own inline site registry, its own hand-rolled CDP-over-WebSocket client and
  its own copy of the ingest path. BuiltIn was implemented in both. Only one of
  the two paths honoured the flag that was supposed to tell them apart, and the
  second one required the user to start Chrome on port 9222 by hand.

  There is now one implementation per site and one way in. `needsBrowser` decides
  whether an adapter is handed an HTTP client or a browser session; both arrive
  through the same context. `browser-scrape.ts`, its CDP client, its ingest path
  and the CLI's parallel browser pipeline are all gone — `--browser` and
  `--browser-only` survive as source selectors.

  What the base package adds that nothing had before:

  - **robots.txt, enforced by default**, cached per origin, with `Crawl-delay`
    raising that host's rate-limit floor. A disallowed URL throws instead of being
    fetched; `allowDisallowed` is a per-call opt-out, so it is always visible
    which site it applies to. A missing or failing robots.txt is permissive — an
    outage is not a policy.
  - **A rate limiter you own.** The previous one kept its clock in a module-level
    Map shared by every caller in the process, so two independently-configured
    scrapers silently throttled each other and a test inherited the previous
    test's timings.
  - **An honest default User-Agent.** It identifies the package instead of
    impersonating Chrome. Sites that filter on User-Agent will refuse it; that is
    now a deliberate per-site decision rather than something every consumer
    inherits.
  - **`puppeteer-core` as an optional peer**, replacing the hand-rolled CDP
    client, with lazy launch, idle close, a per-page wall-clock budget and a
    bounded concurrency queue. It deliberately does not share an instance with
    `@schlessera/brain-render-puppeteer`: that renderer runs with JavaScript off
    and network denied, which is the exact inverse of a scraper.

  **Breaking for `module-jobs` importers:** `scrapeSites` is gone (browser boards
  are ordinary sources now) and `ScraperAdapter` gains `bind(ctx)`. The FX rate
  table moved out of `types.ts`: it is stale by construction in a published
  package, so `rates` in the module config now overrides it per currency.
  `CHROME_CDP_URL` still works, and `SCRAPE_CHROME_URL` wins when both are set.

### Patch Changes

- Updated dependencies [4d3d28a]
- Updated dependencies [0af99c4]
- Updated dependencies [f429307]
  - @schlessera/brain@0.15.0
  - @schlessera/brain-scrape@0.15.0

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

### Minor Changes

- 683f3e3: Rewrite every skill description as a trigger, not a summary

  A skill's description is the entire triggering mechanism — it is all an agent
  sees when deciding whether the skill is relevant to what the user just asked.
  Most of these descriptions were written as summaries: they led with what the
  skill does and how it works, and appended a short "Use when …" clause at the
  end. Some had no trigger at all.

  All 24 shipped descriptions now lead with the situation that should pull the
  skill in, phrased the way a user would actually put it, with mechanism left to
  the body where it belongs. `content-hygiene`, `sync` and `talk-ideas` gained a
  trigger they never had.

  Three CI gates keep it that way: shipped skills must lint clean (no errors _and_
  no warnings), must describe when to use them, and must stay within the
  specification's 1024-character cap.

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

### Minor Changes

- 0eb1b03: Ship three skills and make `jobs scrape` cover both source kinds in one run.

  - **Skills** (`jobs-review`, `research-opportunity`, `interview-scheduled`) — the
    module shipped a CLI and no skills, so the conversational half of the workflow
    lived only in the reference brain. Generalized: no personal names, CV variants,
    or example slugs, and they read the configured `criteria` file and
    `opportunitiesDir` rather than hardcoded paths.
  - **`scrape --browser` is now additive.** It ran _instead of_ the API pass, so no
    single invocation ever covered both — and the module's own cron entry therefore
    silently omitted every browser-only board. `--browser` now appends the Chrome
    pass to the API pass, `--browser-only` keeps the exclusive behavior, and the
    cron entry is `jobs scrape --all --browser`. The Chrome pass probes for a
    reachable browser first and skips with a clear message when there is none, so a
    host without Chrome loses the browser boards rather than the whole scrape.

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
