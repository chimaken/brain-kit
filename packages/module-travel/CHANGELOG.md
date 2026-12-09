# @schlessera/brain-module-travel

## 0.45.1

### Patch Changes

- @schlessera/brain@0.45.1
- @schlessera/brain-scrape@0.45.1
- @schlessera/brain-geo@0.45.1
- @schlessera/brain-common@0.45.1

## 0.45.0

### Minor Changes

- 14b735a: The backend-authoring toolkit rule is enforced (#5256): what both shipped backends imported from `@schlessera/brain-ui-sdk/internal` is now public and `@experimental`. `@schlessera/brain-ui-sdk/server` adds `describeClient`, `promptPrefixFingerprint`, `sessionPromptContext`, `sessionPromptContextLocation`, `SessionPromptFacts`, `sessionReplay`, `sessionReplayLocation`, `projectConversationGuidance`, `toolAdmissionSafety`, `safetyAdmissionRefusal`, `AdmissionSafety`, `AdmissionSafetySnapshot` and `AGENT_INFERENCE_CREDENTIAL_ENV`. `@schlessera/brain-host-runtime` adds the worker-execution helpers `compileWorkerCommandPolicy`, `denyWorkerCommand`, `requestPolicyPermission`, `workerCommandPolicyNote`, `CompiledWorkerCommandPolicy`, `WorkerCommandPolicy`, `WorkerCommandRule`, `workerExecHelpers`, `workerProviderCredentials`, `workspaceWriteRefusal` and `RTK_WORKER_ENV`. They leave the SDK's `/internal` entry (no compatibility promise), with its copies of names already public on `/server`. `@schlessera/brain/module` adds `parseFrontmatter`, `FrontmatterParseOptions` and `ParsedFrontmatter`; the jobs, finance and travel modules use it, and jobs and finance no longer depend on `@schlessera/brain-common`. Behaviour is unchanged.

### Patch Changes

- 46c2e43: Development dependencies only (#4676): `@types/js-yaml` now describes the `js-yaml` 3 line the module runs on (`^3.12.10` instead of `^4.0.9`), so a call that exists only in version 4 no longer type-checks, and the duplicate `typescript` entry in `devDependencies` is removed (it stays a runtime dependency). Nothing a consumer installs or runs changes.
- 8f56a3e: `brain travel validate`, `brain travel sync` and the exported `readTravelCorpus` no longer parse the frontmatter of every markdown file in the brain (#4791). A file is parsed only when its frontmatter block could declare a journey, trip or place: the block mentions `travel`, `trip` or `place`, or holds a backslash, so quoted, escaped, aliased and flow-mapping types are still found. As a result they no longer report malformed frontmatter in documents that cannot be travel documents, and such a note no longer stops `brain travel sync`; `brain validate` still reports it. A malformed travel document is reported as before. The places registry now builds every place's visit summary in one pass over the journeys and trips, with the same counts, deduplication, ordering and date bounds; `summarizePlaceVisits` is unchanged for single lookups.
- 65bb1e4: Apply mechanical formatting to workspace source files.
- abd5fd6: `ScrapeClient` gains `addressPolicy: "any" | "public-only"` (default `"any"`) and a `lookup` option (#2502). `"public-only"` is for callers that fetch a URL a user supplied. It refuses loopback, private, link-local, documentation and other non-public addresses with the new `NonPublicAddressError`, on the initial request, every redirect hop and the robots.txt fetch, whether or not `respectRobots` is on. The request then connects to the address that was checked, keeping the host name for `Host` and TLS verification, so a changed DNS answer cannot redirect it. A request through a proxy cannot be pinned this way; the README describes that window.

  The robots.txt fetch now identifies itself with the client's User-Agent instead of Bun's default. It follows at most 5 redirects one hop at a time and refuses a body over 1 MiB, and `RobotsCacheOptions` gains `userAgent`, `maxBytes`, `maxRedirects`, `addressPolicy` and `lookup` to change that. Hitting a bound counts as a failed fetch and stays permissive. A redirect to a URL with embedded credentials is now refused. Travel's route import uses `"public-only"` instead of its own private address check, with the same refusals.

- 3fce93b: **Breaking: `safeResolve` and `resolveWritable` from `@schlessera/brain/module` now give the strictest containment answer in every row (#3422).** They return `null` for:

  - an absolute path, even one inside the brain root;
  - any `..` segment, even when the result stays inside;
  - `:` or `\` in a segment;
  - a dangling symlink, even one whose target is inside;
  - a path that leaves the root through one symlink and comes back through another, since every existing component must now stay inside, not only the final path.

  A root whose realpath fails was already refused, and still is. The answer is still the canonical path.

  The CLI still accepts an absolute path argument inside the brain. Before resolving one, it converts it to a brain-relative path with the new `brainRelativeArgument(root, arg)`, which `@schlessera/brain/module` also exports for module commands. This covers `--out`, document paths and the other CLI path flags. An absolute path outside the brain is still refused, and so is one that reaches the outside through a symlink inside the brain or has a `..` segment.

  Migration for module authors: pass paths relative to the brain root. A module command that takes a path argument from the user passes it through `brainRelativeArgument(ctx.root, arg)` first, as the first-party commands do. To re-check an absolute path you already hold, such as an earlier answer from `safeResolve`, pass it relative to the root's realpath (`relative(safeResolve(root, ".")!, path)`). Normalise a link target before resolving it (`join(dirname(path), target)`) instead of sending its `..`. Do not rely on a dangling link to name a file you are about to create.

  The ui-sdk's `resolveInRepo` and the server's file `safeResolve` give the same answers. The SDK newly refuses `..`, `:` and `\`, dangling links and out-and-back links. The server newly refuses a missing brain root instead of falling back to the lexical path.

  The deny-direction containment checks now treat `/` as holding every absolute path. Before, a `/` source passed the worker launcher's refusal of "the brain or its ancestors" for a transport bind, a managed worktree generation and a reference source view, and the server's sync transport mounted a local remote of `/`. A host credential state directory of `/` was also accepted. All of these are now refused.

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
- Updated dependencies [141c243]
- Updated dependencies [8688349]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [8f56a3e]
- Updated dependencies [6dc22ae]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [c5b1e88]
- Updated dependencies [b26ba78]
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
- Updated dependencies [8f56a3e]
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
- Updated dependencies [a3395c4]
- Updated dependencies [7e69bfd]
- Updated dependencies [e40cd41]
- Updated dependencies [abd5fd6]
- Updated dependencies [70970e4]
- Updated dependencies [c147ba4]
- Updated dependencies [3fce93b]
- Updated dependencies [69e4519]
  - @schlessera/brain@0.45.0
  - @schlessera/brain-scrape@0.45.0
  - @schlessera/brain-common@0.45.0
  - @schlessera/brain-geo@0.45.0

## 0.44.0

### Patch Changes

- 04a6595: Refuse unsupported frontmatter languages before parser engine dispatch in data-only governance, skills, schedules and content workflows. Preserve supported YAML, jobs' legacy JSON scoring input, policy last-valid fallback, approval checks, cache independence and travel's custom YAML date parser.
- Updated dependencies [603a754]
- Updated dependencies [c69d04e]
- Updated dependencies [04a6595]
- Updated dependencies [d2bb3b3]
- Updated dependencies [61c73e2]
- Updated dependencies [800d965]
- Updated dependencies [3fb5199]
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
  - @schlessera/brain-geo@0.44.0
  - @schlessera/brain-scrape@0.44.0

## 0.43.1

### Patch Changes

- @schlessera/brain@0.43.1
- @schlessera/brain-scrape@0.43.1
- @schlessera/brain-geo@0.43.1
- @schlessera/brain-common@0.43.1

## 0.43.0

### Patch Changes

- @schlessera/brain@0.43.0
- @schlessera/brain-scrape@0.43.0
- @schlessera/brain-geo@0.43.0
- @schlessera/brain-common@0.43.0

## 0.42.1

### Patch Changes

- @schlessera/brain@0.42.1
- @schlessera/brain-scrape@0.42.1
- @schlessera/brain-geo@0.42.1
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
  - @schlessera/brain-geo@0.42.0

## 0.41.0

### Minor Changes

- a4120ed: Add `@schlessera/brain/module`, the supported entry for module authors (`@experimental` until 1.0). It carries the path-containment and atomic-write helpers (`safeResolve`, `resolveWritable`, `writeFileSafely`, `WriteRefusedError`), the scratch helpers, frontmatter splitting and generated regions, `buildTaxonomy`, `getMarkdownFiles`, `runRegistry`, and completion-provider resolution (`resolveCompletionProvider`, `geminiCompletions`, `GEMINI_FLASH_MODEL`). `CommandContext` gains an optional `completions`, the brain's `completions` config block, so a module command honours the configured provider. The first-party modules now use this entry instead of `@schlessera/brain/internal`, so a module published outside this repository can do everything they do. `GEMINI_FLASH_MODEL` is now typed `string` rather than its literal value.
- 2dd5502: Add `brain travel sync [--check]`, which regenerates `trips/_index.md` (Done, Proposed and Dismissed day trips) and `places/_index.md` (countries visited, every place and the places reached each year) from the canonical journey, trip and place records. Only the `travel-trips` and `travel-places` generated regions change; prose around them, including the trips index's choosing rules, keeps its bytes, and an unchanged brain writes nothing. A visit linked from several places counts once, and unknown dates and coordinates stay `unknown`. Any invalid record or malformed region refuses the run and writes neither registry. New `trip-log` and `places` skills propose, record and dismiss trips and record visited places through the photo, route and sync commands; `plan-travel` now records a completed journey's visit.
- 91995dc: Add optional descriptive/date-based output names for travel photo and route
  commands, with `date_source` reporting the date actually applied to a requested
  name. Photos preserve original capture metadata and support explicit forced
  visit dates; legacy names and non-overwriting publication remain intact.

### Patch Changes

- 1caadca: Add `@schlessera/brain-common`, an internal-only package with no compatibility promise. Its `./internal/env` entry holds the environment descriptor core and `./internal/frontmatter` holds the cache-free `parseFrontmatter`. The packages that carried byte-identical copies of these files now depend on it instead. Environment and frontmatter parsing behave exactly as before, and every public export is unchanged. module-finance, module-jobs, module-travel and ui-server no longer depend on `gray-matter` directly.
- 9fae65f: An Outdooractive route URL is now refused with the supported path: export the GPX from the route page while signed in, then import the local file.
- 1c8716a: Accept the global `--human` flag in travel route, validate and migrate commands, preserving their existing human output and rejecting unknown flags.
- 07b5681: Direct saved-settings travel migration refusals to reviewed manual upgrade guidance instead of an unavailable automatic settings migration. Preserve the filename, refusal status and no-changes assurance.
- f2000d0: Update the travel upgrade guidance for the delivered JSON module settings writer and precedence. Document the source-only migration's existing refusals and a reviewed manual upgrade that preserves complete party values, unrelated settings and content. Align speaking's upgrade pointer; command behavior and user formats are unchanged.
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
  - @schlessera/brain-geo@0.41.0
  - @schlessera/brain-common@0.41.0
  - @schlessera/brain-scrape@0.41.0

## 0.40.0

### Minor Changes

- c8e81ad: Add module dormancy, context estimates and source-preserving CLI toggles with explicit instruction ownership and legacy migration checks.
- a1d6b08: Add `brain travel route` for local/direct GPX and public Komoot tour/smarttour geometry, with derived metrics, along-track privacy trimming and non-overwriting normalized GPX output. Outdooractive remains unavailable pending written site permission for its robots-disallowed geometry endpoint.
- 502d6d9: Add standalone travel with canonical journey, day-trip and place formats and a lossless configuration migration.

  Pre-1.0 break: speaking stops contributing travel taxonomy and plan-travel. Install and enable the matching travel module, migrate travelParty with `brain travel migrate`, then restart and sync skills; existing document paths, types and links are preserved.

- 5ff0792: Add `brain travel photo` to create reduced, correctly oriented JPEG copies
  without input metadata. Report original capture time and coordinates separately,
  preserve source bytes, and allocate output names without overwriting existing files.

### Patch Changes

- 67c7403: Add the shared geo library with explicit GPX recovery and unit-bearing track summaries, normalized-track recovery and directional proximity measurements while retaining strict travel parsing and measurements.

  Add configured Nominatim geocoding with qualified candidates, explicit service failures, disk cache/source age and shared operator admission across CLI/server processes.

  Add configured prepared-dataset routing and explicit eligible FOSSGIS fallback, with honest source/transfer/cache metadata and nullable provider estimates.

  Add bounded Overpass POI queries near points or along retained track sections, mapped opening-hours unknowns, ordered fallback and persistent admission refusal handling.

  Share the existing SDK coastline/land/road geometry through geo, keeping compatibility exports/result-or-empty behavior while adding canonical configuration, cached layer sources and shared admission.

  Route SDK reverse geocoding through the shared client while retaining its nullable address result. Public Nominatim now requires explicit informed eligibility; the location tool keeps raw coordinates when eligibility is absent. Both first-party backends expose the opt-in setting.

  Add canonical geo configuration to brain config and the UI server adapter, preserving legacy endpoint/privacy switches and keeping disposable response caches separate from permanent geometry caches and global operator admission.

  Add deterministic vector static PNG maps with bundled fonts, preserved track gaps, numbered stops, complete legends and source/attribution evidence. Wide or unavailable backgrounds yield plain maps; unsupported projection, glyphs or image budgets retain complete text without changing source geometry.

  Add brain geo geocode, route, poi, track and map with one-document JSON contracts and qualified human output. Commands share canonical service configuration and cache/admission, retain original track evidence and protect local map writes through brain/scratch containment.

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
- Updated dependencies [3f0870d]
- Updated dependencies [502d6d9]
- Updated dependencies [fa6a62c]
- Updated dependencies [17146c4]
  - @schlessera/brain@0.40.0
  - @schlessera/brain-scrape@0.40.0
  - @schlessera/brain-geo@0.40.0
