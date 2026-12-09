# @schlessera/brain-scrape

## 0.45.1

### Patch Changes

- @schlessera/brain-common@0.45.1

## 0.45.0

### Minor Changes

- e802981: `FetchOptions` gains an optional `maxBytes` (#4768). When it is set, `ScrapeClient.getJson`, `getPage` and `getText` read at most that many bytes of a response body, the body of a non-2xx response included: a longer body is refused as it streams in, its stream is cancelled, and that request fails. Unset, behaviour is unchanged, and `get` always returns its `Response` unread. The robots.txt fetcher uses the same bounded reader with its existing limit.

  module-jobs now bounds what one board response may carry: 32 MiB for a listing page or API response and 8 MiB for a detail page. A response past its bound fails that page, counted like any other failed fetch; the rest of the run continues.

- 8f56a3e: `RobotsCache` no longer keeps an origin's robots.txt answer for its whole life (#4813). A definite answer (a 200, with or without rules, or a 4xx) is used for `maxAgeMs`, default 24 hours as RFC 9309 asks, and a failed fetch (a 5xx, a thrown or timed-out fetch, an exceeded bound) for `failureMaxAgeMs`, default 5 minutes; the next check after that fetches robots.txt again, and concurrent checks still share one fetch, including that reload. `maxEntries`, default 1,000, bounds the origins kept, dropping the least recently used. `RobotsCacheOptions` gains these three optional fields and a `now` clock for tests. A failed fetch still means "no rules", as before. A cache built for one scrape run behaves as it did; a cache held for days, like the hosted Apify site-permission checker's, now re-reads a site's rules daily and retries a failed fetch after five minutes instead of allowing everything until a restart.
- 2770d2f: Harden non-core packages and relays:

  - `@schlessera/brain-ui-sdk`: Classify oversized Gemini Files lifecycle responses (exceeding 1 MiB while within the turn byte allowance) as HTTP 502 `response_too_large` instead of `upstream_unreachable`, document `AdmissionSafety.pendingRecording`'s non-rejecting contract, and harden bare `pendingRecording()` awaits and `guardedStream` to fail closed without unhandled rejections (#5136).
  - `@schlessera/brain-scrape`: Bring the browser semaphore and session to parity with `@schlessera/brain-render-puppeteer` (synchronous `concurrency`/`maxQueue` validation, wait timeouts, `close()` rejecting queued waiters and preventing post-close relaunches, detached `page.close()`, bounded `browser.close()`, and `.unref()` on `idleTimer`) (#5148, #2498). Validate initial `http:`/`https:` schemes regardless of `addressPolicy`, pass `--` before the URL to `curl`, enforce streaming `maxBytes` caps and explicit status `0` transport errors on the proxy path, and cancel unread `response.body` before native 429/5xx retries (#5149).
  - `@schlessera/brain-module-jobs`: Validate `http:`/`https:` URLs in `openUrl` before spawning the platform browser launcher (#5154).
  - `@schlessera/brain-module-diagrams`: Route `brain diagram check` file arguments through `brainRelativeArgument` and `safeResolve`, matching `export` and `build` (#5155).
  - `@schlessera/brain-backend-claude`: Replace `as any` casts on `tool_progress` and OTLP `resourceLogs` payloads with runtime shape guards so malformed fields degrade cleanly (#5141).

- 82b4117: `BrowserSession` gains an address policy and a draining `close()` (#5252).

  - `BrowserSessionOptions.addressPolicy` (`"any" | "public-only"`, default `"any"`) and `lookup`. With `"public-only"`, every HTTP(S) request a page makes, navigations and subresources alike, is checked against the HTTP client's address rules, and other schemes except `data:`, `blob:` and `about:` are refused. A refused main-frame navigation rejects `load` with `NonPublicAddressError`; any other refused request is blocked and the page carries on. A supplied `robots` cache must carry the same policy. `runAdapters` gives the browser it builds its client's policy. Chrome resolves names itself, so the check cannot pin the approved address.
  - `close()` lets loads already running finish, each within its page budget, before it closes or disconnects the browser. Before, it closed the browser under them. Queued and new loads are still refused at once.

- abd5fd6: `ScrapeClient` gains `addressPolicy: "any" | "public-only"` (default `"any"`) and a `lookup` option (#2502). `"public-only"` is for callers that fetch a URL a user supplied. It refuses loopback, private, link-local, documentation and other non-public addresses with the new `NonPublicAddressError`, on the initial request, every redirect hop and the robots.txt fetch, whether or not `respectRobots` is on. The request then connects to the address that was checked, keeping the host name for `Host` and TLS verification, so a changed DNS answer cannot redirect it. A request through a proxy cannot be pinned this way; the README describes that window.

  The robots.txt fetch now identifies itself with the client's User-Agent instead of Bun's default. It follows at most 5 redirects one hop at a time and refuses a body over 1 MiB, and `RobotsCacheOptions` gains `userAgent`, `maxBytes`, `maxRedirects`, `addressPolicy` and `lookup` to change that. Hitting a bound counts as a failed fetch and stays permissive. A redirect to a URL with embedded credentials is now refused. Travel's route import uses `"public-only"` instead of its own private address check, with the same refusals.

### Patch Changes

- 82b4117: `ScrapeClient.getJson`, `getPage` and `getText` keep the request's `timeoutMs` deadline running while they read the body (#1817). A server that sends headers and then stalls the body, on a 2xx or on a non-2xx whose body becomes the error's diagnostic, no longer holds the call (and a sequential adapter run) indefinitely: the body is cancelled, its connection closed, and the call rejects with `response body not read within N ms`, without a retry. `get` still returns its `Response` with an unread body that has no deadline.
- 788bee7: `maxBytes` must now be a whole number of bytes, `0` or more (#4963). `ScrapeClient.getJson`, `getPage` and `getText` refuse `NaN`, `Infinity`, a negative or a fractional `FetchOptions.maxBytes` with a `RangeError` naming the option, before any request is made; `new RobotsCache()` refuses such a `RobotsCacheOptions.maxBytes` the same way. Before, `NaN` and `Infinity` silently read the whole body and a negative bound refused every non-empty one. Every valid bound behaves as before, and `0` still reads only an empty body.
- 82b4117: Provider and scrape HTTP answers are read within a deadline and a byte bound (#5252).

  - **`@schlessera/brain-common`** gains the internal entry `./internal/bounded-http`: scrape's bounded body reader, moved here unchanged, and `fetchBounded`, which sends one request and reads its body under one deadline over headers and body and one byte cap, cancelling a late or oversized answer.
  - **`@schlessera/brain-scrape`** reads bodies through that shared reader. No behaviour change.
  - **`@schlessera/brain-module-images`**: OpenAI and Gemini calls, error answers included, are read within ten minutes and 512 MiB. Before, a provider that stalled mid-answer held the call forever and an answer of any size was buffered whole. A stalled answer now fails with `response not complete within 600000 ms` (retryable); an oversized one with `response body exceeds 536870912 bytes`.
  - **`@schlessera/brain-compute-boat`**: a successful JSON answer is read up to 16 MiB; past it the read fails and its effect is unknown, where before it was buffered whole. A body that stalls is cancelled when the call's signal fires, even through a transport that does not tie the body to it.

- 65bb1e4: Apply mechanical formatting to workspace source files.
- Updated dependencies [86003b2]
- Updated dependencies [ee55de1]
- Updated dependencies [141c243]
- Updated dependencies [8688349]
- Updated dependencies [8f56a3e]
- Updated dependencies [c5b1e88]
- Updated dependencies [b26ba78]
- Updated dependencies [82b4117]
- Updated dependencies [ad56343]
- Updated dependencies [35217d2]
- Updated dependencies [c25417e]
- Updated dependencies [2a8f7e0]
- Updated dependencies [5530438]
- Updated dependencies [7cba33a]
- Updated dependencies [2801c64]
- Updated dependencies [0b4e96f]
- Updated dependencies [4e6a2d8]
- Updated dependencies [d6da8bf]
- Updated dependencies [a7169cb]
- Updated dependencies [0ef4dff]
- Updated dependencies [65bb1e4]
- Updated dependencies [dbcab64]
- Updated dependencies [c2b42d7]
- Updated dependencies [a3395c4]
- Updated dependencies [e40cd41]
- Updated dependencies [70970e4]
  - @schlessera/brain-common@0.45.0

## 0.44.0

### Patch Changes

- Updated dependencies [04a6595]
- Updated dependencies [800d965]
- Updated dependencies [bde209b]
- Updated dependencies [ff70ec1]
- Updated dependencies [69151ca]
- Updated dependencies [066107c]
- Updated dependencies [1faf79c]
  - @schlessera/brain-common@0.44.0

## 0.43.1

### Patch Changes

- @schlessera/brain-common@0.43.1

## 0.43.0

### Patch Changes

- @schlessera/brain-common@0.43.0

## 0.42.1

### Patch Changes

- @schlessera/brain-common@0.42.1

## 0.42.0

### Patch Changes

- Updated dependencies [52cbd1d]
- Updated dependencies [8b4fbdc]
- Updated dependencies [f5433b3]
- Updated dependencies [185803c]
- Updated dependencies [1283ca4]
  - @schlessera/brain-common@0.42.0

## 0.41.0

### Minor Changes

- 825cd04: Breaking (pre-1.0, ruled on #343 question 1): package entry points now export only the supported API. Names that only brain-kit's own packages used moved to `/internal` entry points, which have no compatibility guarantee and need the same lockstep version: `@schlessera/brain/internal` (path-safety, scratch, generated-region, taxonomy, context and write helpers, in addition to the existing native-handle helpers), and the new `@schlessera/brain-scrape/internal`, `@schlessera/brain-render-template/internal`, `@schlessera/brain-ui-kit/internal`, `@schlessera/brain-ui-server/internal` and `@schlessera/brain-ui-sdk/internal/client`; `@schlessera/brain-ui-sdk/internal` and `@schlessera/brain-backend-pi/internal` gain entries. Other incidental exports were removed: core's database, indexing, ingestion, search, archive, audit, validation, skills-discovery and config-loading functions (use `@schlessera/brain/queries` for content-index reads), the modules' ledger, scoring, routing and database helpers, pi's runtime building blocks, Claude's model-discovery helpers, ui-sdk's per-kind block schemas, tone tables, classification and web-search internals, ui-server's route, cron, staging and keyterm helpers, ui-react's URL helpers and default-root singletons, and the link-policy duplicates on the ui-kit root (use `@schlessera/brain-ui-kit/links`). Every removed or moved name, with its migration path, is listed in `docs/decisions/public-export-boundary.md`. The supported surface includes every type reachable through a public signature; from 1.0, breaking it needs a major version.

### Patch Changes

- 1caadca: Add `@schlessera/brain-common`, an internal-only package with no compatibility promise. Its `./internal/env` entry holds the environment descriptor core and `./internal/frontmatter` holds the cache-free `parseFrontmatter`. The packages that carried byte-identical copies of these files now depend on it instead. Environment and frontmatter parsing behave exactly as before, and every public export is unchanged. module-finance, module-jobs, module-travel and ui-server no longer depend on `gray-matter` directly.
- Updated dependencies [1caadca]
  - @schlessera/brain-common@0.41.0

## 0.40.0

### Minor Changes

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

## 0.39.0

## 0.38.0

### Patch Changes

- 550a41e: `ScrapeClient` now paces every retry and checks every redirect. A retry after a 429, a 5xx or a failed request waits out the host's `Crawl-delay` and per-host spacing, the same as the first attempt. Redirects are followed by the client one hop at a time, at most 20, on both the native and the proxy path: each hop is checked against its own site's robots.txt and paced for its host, and a disallowed hop throws `RobotsDisallowedError` without being requested. `allowDisallowed` covers only the origin that was asked for. A hop to another origin, including an https-to-http downgrade, carries only the `User-Agent` and `Accept` headers, so a credential set for the requested site stays with it. curl runs with `--globoff`, so a bracket or brace in a URL is one request rather than several, and a redirect to anything but http(s) is refused. `getPage` reports the final URL on the proxy path too.
- e4b5251: Each of the nine extension seams (`EmbeddingProvider`, `CompletionProvider`, `AgentRunner`, `SkillEmitter`, `AgentBackend`, `SpeechProvider`, `AsrClient`, `ToolRenderer`, `SiteAdapter`) now carries its own `@experimental` tag, as do `BackendBridge`, `BackendCapabilities`, `StartTurnRequest`, `RendererPack`, `SpeechSession`, `AsrClientOptions`, `AdapterResult` and `ScrapeContext`, so an editor tooltip and the published declarations say what the docs already did. No shape changes. The ui-sdk README now states protocol rev 4.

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

- d242f3a: `RateLimiter` ignores a delay that is not a finite positive number. A `NaN` or
  `Infinity` delay used to hold every later delayed caller for that host forever;
  now it counts as no delay, and the default still applies. A finite delay longer
  than one timer can wait (2^31 - 1 ms) is clamped to that length, where it used
  to spin on the timer's 1 ms overflow. `ScrapeClient` drops an unusable
  per-call `delayMs` before combining it with the site's `Crawl-delay`, so the
  site's floor survives. A `Crawl-delay` longer than this client can wait,
  including `Infinity`, now refuses the request with `RobotsDisallowedError`,
  which gains an optional `reason`. With `allowDisallowed` it contributes no delay,
  and the caller's own delay still applies. `SCRAPE_RESPECT_ROBOTS` is described
  as what it is: a switch for clients built from `resolveEnv()`, not the whole
  process.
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

- f6d3e4f: `RateLimiter` grants concurrent callers to one host that have a delay one at a
  time, in arrival order (a zero-delay call still goes straight through), so they
  are spaced by the delay instead of reading the same
  last-request time and firing together. Each caller's delay is measured from
  when the previous request was actually granted and re-checked after every
  sleep, so a timer that fires late never lets the next caller in early. A
  `Crawl-delay` override still spaces its own call by the larger value.

## 0.36.0

## 0.35.0

## 0.34.1

## 0.34.0

## 0.33.1

## 0.33.0

## 0.32.0

### Patch Changes

- 82f5971: Ship the package's LICENSE file with every release.

## 0.31.0

## 0.30.1

## 0.30.0

## 0.29.0

## 0.28.1

## 0.28.0

## 0.27.0

## 0.26.0

## 0.25.0

## 0.24.0

## 0.23.0

## 0.22.0

## 0.21.0

## 0.20.0

## 0.19.0

## 0.18.0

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

## 0.16.0

### Minor Changes

- f068ec2: Make browser crash recovery testable, and give the scraper the recovery it was
  missing.

  Both packages launch Chrome lazily and cache the handle. A few lines decide
  whether a crashed browser is replaced on the next call or leaves a dead handle
  cached until the process restarts — and with `puppeteer.launch` hardcoded, the
  only way to exercise them was to start real Chrome and kill it. Both now take a
  `launch` option, so a fake browser can be crashed on demand.

  **`brain-render-puppeteer`** gains the seam and tests for all four behaviours
  that were previously "verified by inspection": a crashed browser is replaced; a
  FAILED launch is not cached (a rejected promise left there is returned to every
  future caller, so one transient failure — Chrome mid-install, a momentary OOM —
  disables rendering for the life of the process); a late crash handler cannot
  discard the browser that already replaced it; and repeated failures keep
  retrying rather than latching. Four of the five tests fail against the code
  with the recovery removed.

  **`brain-scrape` had no recovery at all.** Its session was modelled on the
  renderer's lifecycle but shipped without the `disconnected` handling, so a
  Chrome crash mid-scrape left the dead handle cached and every subsequent page
  load failed against it. Fixed, with the same identity guards and the same
  seam. This is a bug fix, not a testing improvement.

  A caller overriding `launch` owns the isolation arguments too — the renderer's
  defaults are its security posture, not a convenience.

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
