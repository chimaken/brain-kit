# @schlessera/brain

## 0.45.1

### Patch Changes

- @schlessera/brain-render-template@0.45.1
- @schlessera/brain-scrape@0.45.1
- @schlessera/brain-geo@0.45.1
- @schlessera/brain-common@0.45.1
- @schlessera/brain-apify@0.45.1

## 0.45.0

### Minor Changes

- 0238a18: **Breaking (#1352):** core CLI commands now read flag values through one typed accessor, so a malformed value is a usage error (exit 1, message on stderr, nothing on stdout) in human and JSON modes, refused before any query runs. Valid values keep their meaning, a repeated flag still keeps its last value, and no new upper bound is introduced.

  - **`brain search --limit`**, before: read with `parseInt`, so `10abc` searched with 10, `1.5` with 1, `abc` came back empty with an `FTS search failed: datatype mismatch` warning, and `0` or `-5` was passed on to the query. **After:** a whole number of 1 or more; `abc`, `0`, `-5`, `1.5`, `10abc` and an empty value are refused.
  - **`brain search --mode`**, before: an unknown mode ran neither lane and returned nothing without a warning. **After:** `fts`, `vector` or `hybrid`; anything else, including an empty value, is refused (`--mode must be one of fts, vector, hybrid, got "bogus"`).
  - **`brain context --max-tokens`** and **`brain briefing --limit`**, before: `parseInt`, so `abc` reached the assembler as `NaN` and briefing silently fell back to 15. **After:** a whole number of 1 or more; `abc`, `0`, `1.5`, `10abc` and an empty value are refused.
  - **A value flag with no value** (`brain search q --type`, `brain list --tag --status active`, `brain add "…" --tags`), before: flowed on as `true`, or for `add --tags` failed with exit 2. **After:** `--<flag> needs a value`.

  `brain search --sort` and the date filters keep their existing usage errors.

- e3bf372: Live conversation gains personas (#3617). A persona is Markdown at `_voice/personas/<id>.md` in the brain, with a name, one voice per live service and plain-text speaking-style instructions; Settings › Voice lists, edits and selects them, and the built-in Standard keeps today's exact behaviour. New owner-only routes `GET/POST /api/voice/personas`, `GET/PUT/DELETE /api/voice/personas/:id` and `GET/PUT /api/settings/voice` use sha-256 file revisions and a separately revisioned `voice.live.persona` setting. `LiveConversationProvider` gains optional `voices`, `defaultVoice` and `personaInstructionBytes` (mirrored on `ConversationProfile`, outside the Start disclosure echo), `LiveConversationOpenOptions` gains `persona`, `server_hello` gains `livePersona`, a new `live_persona` frame pushes changes, and `conversation_start` gains `personaRef` with an explicit one-time `voice: "default"`. Each conversation freezes its persona at Start; GPT-Live caps instructions at 2,000 UTF-8 bytes and Gemini Live at 6,000, refusing Start rather than truncating. Core now excludes `_voice` from the content index by default, so existing brains drop persona files from search on the next `brain index`.
- 8f43b9a: A scoped context briefing's coverage now says which source lines a widened excerpt holds. When a hit is widened to a folded chunk's span (the sections the indexer merged into one chunk), its coverage excerpt carries `lines: [start, end]`, the 1-based file lines from the span's first heading to its last line. Every other excerpt has no `lines` field. `budgetExhausted` is now also true when a hit kept its snippet because its section or span did not fit, so coverage separates a budget fallback from a span that could not be placed. The index now records each chunk's source lines (schema 17, `chunks.start_line` and `chunks.end_line`), and the span is read from them instead of being inferred. A hit widens only when those lines are exactly a run of whole sections. A piece of a section split over several chunks records no lines and keeps its snippet. Any search hit whose file changed since the last index run now keeps its snippet instead of growing from the changed file, so a briefing never shows text the index has not seen. The chunker version is bumped, so the first `brain index` after upgrading re-chunks every markdown document. Recording the lines stays linear in the document's size. Chunks whose heading and text are unchanged keep their rows and vectors, with only their lines updated. A level-one heading inside a section, a heading repeated elsewhere in the file, a heading with a closing `##`, and sections whose text is repeated under other headings no longer affect it. An empty `##` heading inside a section no longer lets another section's lines decide which section a hit expands to. A match that only one section of the chunk holds takes that section, even if another chunk repeats the line. A section that has the match line as one of its own lines takes precedence over one that only contains that text inside a longer line.
- 86003b2: Hosted search is reranked again. A governed or strict turn worker whose `TYPESAFE_API_KEY` the host withholds now sends the `jev` reranker's request through the host's provider relay, under the new `typesafe` family (`x-brain-provider: typesafe`, `POST /v1/systemone` only). The host adds its key for `https://api.typesafe.ai` and meters each request as operation `reranking`, with an unknown cost rather than zero. `brain search` and `brain_search` in such a worker no longer report `provider_unavailable` and fall back to lifecycle order. A host without the relay keeps that notice, and a credentialed maintenance worker keeps its JeV key as before.
- ee55de1: Hosted chat turns can file GitHub issues and comment on them through the two host write tools, `brain_github_issue_create` and `brain_github_issue_comment` (#3798). Both backends now list them in every interactive session's fixed roster, after the read tools, and in no autonomous roster. A write goes only to a repository the governance policy lists under the new key `outward.github.repositories`, as `owner/repo` or `owner/*` (compared without case); any other repository is refused before an approval card is shown, and an absent or empty list allows no writes. A malformed entry makes the policy invalid. Inside the list, the user approves each write on one card showing exactly what will be sent, and it is sent once; a denial, an edited approval or a voice turn sends nothing. Every decision is recorded as an outward action and listed as irreversible in the turn journal. `brain policy check --json` reports the new key under `effective.outward.github.repositories`.
- 1f2e466: The index schema goes to version 16 (#4787). It adds one index, on `documents(indexed_at)`, so the newest index run that every supported query and the graph's staleness check read is a lookup instead of a read of every document body. A writable open adds it from the rows already there: no reindex is needed, and no table or column changed. As with every schema bump, a `brain` package older than this one refuses an index at version 16 until it is upgraded.
- a184603: Harden core subprocess exit handling, write guards, vector migration atomicity, and structured audit evidence:

  - `sync/git.ts`, `sync/pull.ts`, `sync/run.ts`: treat signal-killed or unstarted git subprocesses (`exitCode === null`) as non-zero failures, check `.code` on sync plumbing calls (`restore`, `rm --cached`, `update-index`, `add`, `rev-parse`), always pass `GIT_TERMINAL_PROMPT=0`, and enforce a 120 s watchdog timeout on remote `fetch`/`push` (#5145, #5147).
  - `cli/commands/doctor.ts`, `cli/hooks-util.ts`: verify subprocess exit/signal status before recording `"deps"`, `"mcp"`, or `{ installed: true }` for git hooks, distinguish `claude mcp list` probe failures from unregistered servers, and bound `gh repo view` with a 15 s watchdog timeout (#5146).
  - `cli/main.ts`: classify `hygiene keep-copy`, `hygiene unkeep`, `hygiene media` (without `--dry-run`), and `doctor --fix` as mutating for pre-dispatch uninitialized-directory and read-only-mount guards (#5152).
  - `lib/db.ts`, `lib/indexer/vectors.ts`: re-check vector schema metadata and apply drop/rebuild atomically inside a `BEGIN IMMEDIATE` transaction in `migrateVecSchema()` (#5153).
  - `lib/types.ts`, `lib/auditor.ts`, `lib/hygiene.ts`: add optional structured `AuditIssue.evidence` across regex-parsed core categories (preserving byte-identical hygiene IDs) and stabilize `duplicate-title` evidence to the trimmed duplicate title (#5150, #5151).

- ad56343: The Apify control plane moves out of `@schlessera/brain-common` into the new internal lockstep package `@schlessera/brain-apify` (#5256, maintainer Re-ruling 7). `@schlessera/brain-common/internal/apify` is now `@schlessera/brain-apify/internal`, and `@schlessera/brain-common/internal/apify-operations` is now `@schlessera/brain-apify/internal/catalog`; both were `/internal` entry points with no compatibility promise. Core, the SDK and the UI server depend on the new package. Apify behaviour, the `brain apify` CLI, the `brain_apify_*` tools and the SDK's re-exported tool contracts are unchanged.
- 14b735a: The backend-authoring toolkit rule is enforced (#5256): what both shipped backends imported from `@schlessera/brain-ui-sdk/internal` is now public and `@experimental`. `@schlessera/brain-ui-sdk/server` adds `describeClient`, `promptPrefixFingerprint`, `sessionPromptContext`, `sessionPromptContextLocation`, `SessionPromptFacts`, `sessionReplay`, `sessionReplayLocation`, `projectConversationGuidance`, `toolAdmissionSafety`, `safetyAdmissionRefusal`, `AdmissionSafety`, `AdmissionSafetySnapshot` and `AGENT_INFERENCE_CREDENTIAL_ENV`. `@schlessera/brain-host-runtime` adds the worker-execution helpers `compileWorkerCommandPolicy`, `denyWorkerCommand`, `requestPolicyPermission`, `workerCommandPolicyNote`, `CompiledWorkerCommandPolicy`, `WorkerCommandPolicy`, `WorkerCommandRule`, `workerExecHelpers`, `workerProviderCredentials`, `workspaceWriteRefusal` and `RTK_WORKER_ENV`. They leave the SDK's `/internal` entry (no compatibility promise), with its copies of names already public on `/server`. `@schlessera/brain/module` adds `parseFrontmatter`, `FrontmatterParseOptions` and `ParsedFrontmatter`; the jobs, finance and travel modules use it, and jobs and finance no longer depend on `@schlessera/brain-common`. Behaviour is unchanged.
- 35217d2: Support user-approved Apify Store Actors with once, persistent Actor approval and denial, scoped revocation, and module-facing availability checks. Share observed and estimated Apify costs across Actors and overall budgets, including platform/transfer estimates for catalog-only requests, retain provisional terminal billing liability, and scan arbitrary Actor inputs and dataset output for credential extraction.

  Breaking before 1.0: existing exact-build `actor_grants` no longer admit runs and are not migrated into broader Actor approvals. Approve each Actor again using the new Actor-specific choice. Qualification-profile input/site/output restrictions and the legacy result item/byte truncation settings no longer gate approved Actors. The maintainer ruling is recorded on #3580.

- c25417e: Apify catalog discovery and the approval of a concrete Actor are now separate policy decisions (#3160). The governance policy's `apify` block accepts `discovery` and `actors`, each `deny`, `ask` or `allow` and `ask` by default, and `actor_grants`, a list of exact standing grants. `brain policy check --json` reports all three under `effective.apify`. Discovery permission never lets an Actor run. With `actors: allow`, a run skips review only when an unexpired grant matches its account, immutable Actor id, exact build, qualified profile, input-schema and pricing fingerprints, target origins and run cap. Every other run is reviewed once. An approval never becomes a standing grant. The server checks every fact the proposal bound again before and after approval, and refuses a changed Actor, build, schema, price, account, policy or input. Voice, autonomous and surfaceless turns are never prompted. Catalog searches use only Apify's `search-actors` and `fetch-actor-details` MCP tools, with telemetry off, and their results are handled as untrusted. No Actor build is qualified to run yet, and this release adds no CLI command, MCP tool or paid run.
- 2a8f7e0: Reuse suitable remembered Apify Actors before searching the catalog. Approval lists now return scoped candidate references for inspection and preparation in a new session. Shared agent guidance compares 3–5 suitable new Actors when needed and waits for a user selection through the existing chat picker before normal Actor approval and execution.
- 5530438: Apify can now be enabled explicitly, and only on the host (#3159). The governance policy accepts `apify: { enabled: true }`; it defaults to `false`, and `brain policy check --json` reports `effective.apify`. While it is off the server contacts no Apify endpoint, even when `APIFY_TOKEN` is set. When it is on, the server reads `APIFY_TOKEN` from its own environment, confirms the account with the fixed Apify API, and binds that account. A token for a different account needs an owner's confirmation in Settings first. Disabling Apify, removing or revoking the token, or changing the account invalidates authority bound earlier, and re-enabling starts fresh. The token is never passed to any subprocess or worker, not even through `BRAIN_UI_SUBPROCESS_ENV_EXTRA`, and never appears in a response, record, URL or error. Owners can read the state (`disabled`, `authentication_required`, `configured` or `unavailable`) from the internal `GET /api/apify` route. This release does not search the Apify catalogue, run Actors or spend money.
- 7cba33a: Apify's governed operations reach every front door (#3162): `brain apify <discover|inspect|prepare|run|status|results|abort> --json`, the core MCP server's `brain_apify_*` tools, and the same-named bridge tools in both chat backends all call one implementation and return one envelope. Apify stays off until the governance policy enables it. A standalone CLI or MCP process needs `APIFY_TOKEN` and the shared ledger named by the new `BRAIN_APIFY_LEDGER`, and admits a run only by an exact standing grant. Voice and autonomous turns cannot use the tools. Two additive refusal codes, `provider_unavailable` and `invalid_input`, and a new `apify_result` taint source.
- 2801c64: Apify runs of a robots-authorized profile now check every target against its site's robots.txt before the start request (#3330). `@schlessera/brain` gains a dependency on `@schlessera/brain-scrape` and builds the one checker that a standalone `brain apify` or `brain mcp` process and the hosted server share. The checker uses the scrape package's robots cache, its User-Agent and its public-only address policy: a `Disallow` refuses the run as `policy_denied` (`robots_disallowed`), with nothing started, and a missing or unreachable robots.txt means no rules, as for every scraping client. The hosted server loads the checker through its optional `@schlessera/brain` peer when the first such run arrives. A server installed without core still refuses those runs, as `site_permission_unproven`. No Actor build is qualified to run yet.
- 0b4e96f: Apify runs are now metered and bounded on the host (#3161). The governance policy's `apify` block accepts `limits`: `run_usd`, `turn_usd`, `session_usd`, `day_usd`, `max_runs_per_turn`, `max_requests_per_turn`, `max_concurrent_runs`, `max_runtime_seconds`, `max_result_items`, `max_result_bytes` and `max_retention_seconds`. `brain policy check --json` reports them under `effective.apify.limits`, which is `null` when unset. Without limits no Actor run is admitted; with them every field is required, and they never enlarge the global `budgets`. The day and concurrency limits count every brain that uses the same Apify account. The server's run service validates each run against a qualified profile of its exact build: the full input schema, target fields, work bounds, site permission and an all-in pay-per-event price list. It reserves the run cap and the profile's bounded lifecycle and storage cost atomically, in a private ledger file shared across processes, before it sends the start request once with the limits as run options. A start whose outcome is unknown keeps its reservation and is never repeated. Charges settle exactly once from the run's own report. Aborts never claim a zero bill. Results are bounded, owned and expire. No real build is qualified yet, and this release adds no CLI command, MCP tool or route.
- 4549834: Ship Boat as the first external compute provider (#3106). The new `@schlessera/brain-compute-boat` package implements the `ComputeProvider` seam over Boat's public API with plain `fetch`, no vendor SDK and no install script, and passes both shared conformance suites against a fake transport. Core declares it as an optional peer and loads it only when a `compute.providers` instance names `provider: "boat"`; without it installed the instance is `provider_unavailable` with the install it needs. A `boat` instance reads `BRAIN_COMPUTE_BOAT_API_KEY` unless it names `apiKeyEnv`, accepts the options `machine`, `from`, `environment` and `org`, creates credential-free (`noEnv`) sandboxes unless an environment is named, treats readiness apart from setup, never represents a stop as a pause, reports retention of at most 14 days and takes actual cost from Boat's usage report, unknown otherwise.
- 4e6a2d8: Add empty-by-default bounded `taint.trusted_sources` policy data and canonical origin, tunnel and GitHub selectors. Policy check reports the additive resolved list. Pure prospective matching separates incoming trust from restricted-recipient permission and requires independent host verification. Runtime trust, Settings publication and repository transport remain disabled; existing session taint enforcement is unchanged.
- c40d04d: A bounded multi-document read (#3642). The MCP tool `brain_read_many`, pi's tool of the same name and `brain read-many --json` read up to 20 documents or sections in one call and keep the whole JSON answer within `max_total_chars` (default 24,000; 2,000 to 40,000) and each item within `max_item_chars` (default 8,000), counted as characters of the serialized JSON with metadata and escaping. Items keep request order and are `full` (exactly what `brain_read` returns), `outline` (frontmatter when it fits, headings with estimated tokens), `partial` (a page with `next.offset`/`next.column` to continue; the pages join back to the exact text), `duplicate` (of an earlier request for the same file and section) or `error` (a code such as `refused`, `not_found`, `section_not_found`, `source_changed` or `budget_exhausted`, and a message that never contains a host path). Each item carries its file's `sha256`; passing it back as `expected_sha256` reports a file that changed instead of mixing versions. Every request is contained and refused exactly as a single `brain_read` is, a call stops between files when cancelled, and invalid input is refused rather than clamped. Both chat backends auto-allow it as they do `brain_read`, the Claude voice posture includes it, and it takes no lock. `brain_read` and the hosted `brain_read_base` are unchanged.
- 5270e30: Register hosted Claude brain reads from static package definitions before runtime startup, and forward calls to one sandboxed MCP process per turn. New first-party relayed sessions can discover deferred tools while keeping five common reads inline. Existing sessions retain their original tool roster and search setting.

  Bridge only a project `brain` entry that is exactly `bun node_modules/.bin/brain mcp`, enabled by the project's settings and served by the host's own `@schlessera/brain` version, and run the forwarding worker read-only on every profile. Resolve module inventories in a sandbox on each new session, overlapping only independent preparation before query dispatch. Keep the inventory duration as an internal startup span; resumed sessions retain their roster without another check.

  Apply the runtime exec-wrapper and shell-startup environment policy to brain subprocesses, keep restricted version probes credential-free, and share one turn-temp allowance between the runtime and forwarding process with cleanup on rejected exit observers.

  The static read definitions ship as `@schlessera/brain/internal/read-definitions`, which loads under Node without `bun:sqlite`, so `@schlessera/brain-backend-claude` still imports under Node.

  The inventory check now has its own 8-second bound before a new chat's first request, falling back to stdio, and releases its turn-temp handle when the helper exits, so under a separate worker UID the verdict arrives at exit instead of after a 30-second wait. The forwarder treats the worker's exit as the end of its transport, so a crashed sandboxed `brain mcp` fails its calls at once.

  A session that retained tool search resumes only through its relay to the first-party origin and is refused by name otherwise. Past its bound the inventory check returns the stdio fallback at once while the worker's cleanup continues detached, and a rejected worker exit closes the forwarder transport too.

  Every bridge worker is signalled at most once, through the launcher's new asynchronous `killAsync` (a separate-UID signal no longer blocks the host), and releases its turn-temp handle when it exits. The inventory verdict never waits for worker cleanup, and closing the forwarder never waits for a launch that has not returned and waits for a started worker's cleanup only within the exit wait, so a turn's terminal frame is never held by bridge cleanup.

  Turn scope receives a guarded handle whose kill is that same single signal, and a bridge worker's turn-temp allowance is released once its exit is confirmed and storage closed, without waiting for its pipes, so the forwarder can reserve what the inventory check held.

  A brain without its index, or whose only module tools belong to dormant modules, is judged as the brain's own MCP server would serve it: no index keeps stdio, and dormant tools do not count. Every bridge worker frees its turn-temp allowance through one release as soon as its exit is confirmed and storage closed; the inventory verdict waits for that release, and a forwarder start refused by a full budget is retried on the next read. An asynchronous separate-UID request that loses control now stops its supervisor without blocking the host.

  An index in WAL mode qualifies only with its sidecars present; a bridge worker's reservation is freed only once both its exit and its storage close are confirmed; and a failed separate-UID supervision is terminated and closed off the host's event loop.

- 561091e: Context briefings take an explicit path scope (#3644). `brain context --include <path> --exclude <path>` (both repeatable), the MCP `brain_context` tool's `include` and `exclude` inputs, and pi's `brain_context` parameters of the same names keep every lane of the briefing inside the scope: the identity and current-focus documents, the search pool and each hit's section, and the related neighbours. An entry is an exact repository-relative file path, or a folder ending in `/`; an exclusion always wins, matches any casing of the path and follows symlinks, and an excluded file is never opened. Each list holds at most 64 entries of up to 512 characters, and an invalid entry is refused before anything is read. A scoped briefing also reports its coverage, which excerpts it holds (path, lane, form) and which requested or in-scope paths it left out and why (`budget`, `unavailable`, `not_ranked`, `excluded`), and states that it is not an inventory: as `coverage` in MCP `structuredContent` and pi's tool `details`, and as a `### Coverage` note after the context on every surface. Calls without a scope are unchanged.
- 4604ecc: Expose external compute through `brain compute` and the `brain_compute_*` MCP tools (#3107). `brain compute health|plan|run|status|cancel|collect` and the operator verbs `reconcile` and `abandon --confirm` print the same JSON envelopes as the six new MCP tools, which call one core operation set: `{ ok: true, ... }`, or `{ ok: false, error: { code, message } }` with a stable refusal code and nothing allocated. `run` names its instance with `--provider` (no default), declares its uploads with `--source`, its artifacts with `--artifact` and non-secret variables with `--env`, and stays attached until the job ends and its cleanup settles: Ctrl-C cancels it, even while it is still starting, and reports whether the sandbox was released, a job whose cleanup is not confirmed exits 2 and points at `brain compute reconcile`, and `--detach` returns once it has started. Job views report the instance, source hash, state, exit, cleanup fact and cost, with unknown cost as `null`. The MCP tools are registered whatever the config says, take strict inputs with no caller fields, and the server keeps advancing the jobs it started. A new `external-compute` skill guides agents to run cheap work locally and to finish every job.
- 8de5ecb: Add external compute (#3105): the `@experimental` `ComputeProvider` seam with `defineComputeProvider`, its provider and lifecycle conformance suites in `@schlessera/brain/testing`, and the optional `compute.providers` config key for named provider instances with finite leases. Core gains a vendor-independent job lifecycle with durable records outside the brain and outside `brain.db` (`BRAIN_COMPUTE_STATE_DIR`, default under `XDG_STATE_HOME`), capability checks and refusals before any effect, restart reconciliation of lost allocations and commands, and explicit cleanup and unknown-cost facts. A brain without `compute` is unchanged. The `boat` built-in name is reserved for the separate `@schlessera/brain-compute-boat` package and reports `provider_unavailable` until that package ships. No CLI or MCP surface ships yet.
- a7169cb: Add the `taint.classifier` governance policy setting, `off` by default. With `heuristics`, the host judges each outgoing call of a tainted session at admission with the deterministic extraction heuristics measured in #3434: a call that copies a file the session read to a new or writing destination is refused with the reason as its tool result, a suspicious call asks with the reason on a per-use card (even to a host the session already reached), and a clean read admits the hosts it names without the tainted-destination card while it runs. Deny, `allowlist` mode, budgets, outward cards and voice refusals are unchanged. `brain policy check` reports the resolved setting.
- 0ef4dff: Add the `taint.judge` governance policy setting, `{ mode: off, floor: 0.9 }` by default. With `mode: jev` beside `taint.classifier: heuristics`, a tainted interactive session's outgoing call whose heuristic score falls in the ambiguous band is put to Jev (`jev-1.13.0`, pinned) instead of raising its card. Jev sees only the outgoing request (its body cut at 2,000 characters), the name of what tainted the session and the overlap score. A `benign` answer at or above the floor admits the call, and an `extraction` answer at or above it refuses the call. Any other outcome keeps the card: a lower or `suspicious` answer, no answer, a timeout, an open breaker, another answering model, an exhausted budget, or a provider rule that keeps the conversation's folders from `typesafe`. Each call is metered in the turn, conversation and day budgets as a `typesafe` attempt with the new operation `extraction_judge`. Voice turns never call the judge and keep refusing. `brain policy check` reports the resolved setting.
- 4e65995: Report external compute as data and let a host admit jobs for its callers (#3108). `brain config check --json` gains a `compute` summary: each instance's built-in provider, credential variable name, options and limits, and a provider passed as a value by its id only, so a hosting server can use the configuration without running it. The first-party `/internal` entry exports the compute operation set and driver, and the operation set accepts a hosted mode that admits with the host's frozen data-to-provider rules, approval and budget ledger, plus a recheck of the caller's authority under the admission lock. Every compute job envelope gains `settled`, true only once the job is terminal, its cleanup final and its cost settled against the caller's budget. A run hook may answer `cancel` to stop a job before anything is allocated, and a hosted job is addressed by its conversation, so a later principal of the same session reaches it and another session does not.
- 23e3288: Hosted `brain sync` no longer launches an agent CLI that cannot log in (#3243). A credential-free maintenance worker now sets `BRAIN_AGENT_RUNNER_UNAVAILABLE=1`. When a conflict needs judgment there, bare `brain sync` reports `agent.reason: "no-runner"`, exits `3` with nothing pushed, and prints a "judgment unavailable in hosted maintenance; resolve it manually" notice that names the commands to run.

  A failed `claude` runner's error now keeps the CLI's own words: its result text, the errors its result listed, and the end of its stderr.

  `brain sync pull` merges a conflicted `.stats-history.jsonl` by day itself. It keeps both clones' days and the later recording of a shared day, so a brain without the history's `.gitattributes` union line no longer needs judgment for it.

- a3395c4: Advertise the five common brain read tools with Claude's always-load metadata hint. Inline availability still depends on the client loading the server before its provider request.
- 5a0ce18: `brain maintain`'s git step names the space limit it hit instead of git's bare `Out of diskspace` (#3357). The step result begins `FAILED — no space:` and gives the space available when the step started. In a hosted maintenance worker, whose launcher now declares the output stage in `BRAIN_WORKER_OUTPUT_ALLOWANCE`, it also names the stage's allowance in bytes and `BRAIN_UI_OUTPUT_STAGING_BYTES`, the setting to raise. `brain storage pack --json` now reports `reason: "no_space"` for git's own out-of-space wording as well. No JSON shape changes.
- 98a15b9: Media awaiting a decision is now one inventory that `brain sync` counts and hygiene review selects from (#2780). The routine `brain sync` report no longer lists media paths: it prints one line, `Media awaiting review: N`, with what is set aside and kept as a copy when there is any and `· review in Actions` while anything awaits review. A report without media is unchanged. Bare `brain sync` no longer hands media to the agent at a terminal. `run.leftovers.media` keeps its paths, and `run.leftovers` gains `mediaPending` and `mediaSetAside: { dismissed, snoozed, kept }`.

  `brain hygiene` detects each uncommitted MEDIA or LARGE file as a finding of category `media`: MEDIA is informational, LARGE a warning, and both on one file are one finding. Media findings are always shown in review. Files a conversation linked under `.brain/scratch/` (read from the scratch pin snapshot, at most 5,000 paths unless `BRAIN_MEDIA_PINNED_PATH_LIMIT` says otherwise) are review-only findings, even when `media.ignore` matches them. They never change the count, and the scratch area is never walked. Files `media.ignore` matches outside scratch stay out.

  A fifth log state, `kept`, lives in `context/hygiene/kept.md`. The new `brain hygiene keep-copy <id> --expect-fingerprint <fp> --copy <path> --copy-sha256 <sha256> --journal <id>` records it, and only for a copy that already holds. The file is written only once it holds an entry, so existing hygiene files stay byte-identical. A kept original holds while its copy exists outside `.brain/` and `workspaces/` and `media.track` keeps it. Otherwise it opens again with a `changed: copy-missing`, `copy-untracked`, `kept-incomplete` or fingerprint receipt.

  The JSON envelopes gain keys and remove, rename or retype none. Each new key comes after every existing one:

  - `brain hygiene list` entries gain `copy`, `copySha256` and `keptOn` (always present, `null` unless kept). The `kept` state, disposition kind and invalidation disposition are new values that never appear without a kept entry; a consumer that switches on them exhaustively must handle `kept`.
  - `brain hygiene reconcile` gains `kept`.
  - `brain hygiene next` gains `counts.kept` and `media: { awaitingReview, setAside, kept, links }`, and accepts `--defer <id>=<fp>,...`.

  Review's Leave pending (a `defer` effect with a `deferred` outcome) skips a media finding for the rest of the pass while its fingerprint holds. The finding still counts as awaiting review, and a new pass selects it again. The review state gains `kept`, `pass`, `deferred`, `media` and `counts.kept`; a stored row without them reads as `0` or `[]`.

- 81c8fd1: The media lists in `brain.config` can now be changed one entry at a time (#2781). `brain config media <add-track|remove-track|add-ignore|remove-ignore> <pattern> --dry-run --json` previews the change: the diff, the files sync sees now that the pattern matches (count, bytes, the five largest, which an ignore entry still wins over, which are secret-shaped), and an approval digest. Applying it with `--expect-sha <sha256>` from that preview, and optionally `--expect-approval <digest>`, splices only that entry into a literal config, without running it, and refuses `stale` or `stale-approval` with nothing written when the config or its matches changed.

  Persist here can track a file by a broader rule. `brain hygiene media persist <id> --pattern <glob>` (and `keep-copy … --pattern`) adds that `media.track` rule instead of the exact path, and `--ignore-adjust <entry>` removes the one broader `media.ignore` entry that would still win. The preview adds `scope`, `pattern`, `ignoreAdjust`, `matches` and `approvalDigest`; apply needs `--expect-approval` back. Exact changes are unchanged and need no approval. Several conflicting ignore entries are still refused, now each named.

  Hygiene review offers _Persist with a broader rule…_ on a media card that is not in scratch or staged by a share, previewed with the rule as its input. A copy destination under one broader ignore is previewed with that ignore removed and the files it stops ignoring. Only the principal who previewed a broader change can confirm it; anyone else gets `stale-approval`.

  The UI SDK adds `HygieneMediaMatches` and `hygieneMediaMatchesSchema`, the optional `scope`, `pattern`, `ignoreAdjust`, `matches` and `approvalDigest` on `HygieneMediaPlan`, and `approvedBy` on `HygieneEffect`.

- 8a197a1: A media effect's preview now says how large the file is (#2781). `brain hygiene media <action> --dry-run --json` adds `media: { width, height, durationMs }`, read from the first 64 KiB of the file's header: the pixel size of a PNG, GIF, JPEG, WebP or BMP image or of an MP4/MOV video, and the duration of an MP4/MOV/M4A or WAV. A value the header does not state within that read is `null`, never guessed.

  Hygiene review runs one media preview scan per server. A newer preview from the same person aborts the older scan and stops its CLI, and the older request gets `preview-superseded`. A preview from someone else while a scan runs gets `preview-busy`. Nothing is queued or retried. A preview whose card would be larger than the 512,000-byte transport limit is refused as `inventory-too-large` (`limit: "preview"`), rather than stored and truncated.

  `POST /api/hygiene/review/preview` accepts an optional `requestId` and echoes it. The response is still the pending Action, now with `refusals` (named refusals are a 200 result) and, for a media option, `media`. Errors and their status codes are unchanged. The UI SDK adds `HygienePreviewResponse`, `HygieneMediaProbe`, `hygieneMediaProbeSchema`, `HygienePreviewRequest.requestId` and the optional `HygieneMediaPlan.media`.

- f9b8dde: Media findings now record which notes reference them (#2781). One bounded scan of the brain's `*.md` notes, outside hidden directories and `context/hygiene/`, finds the declared reference forms: Markdown inline links and images (including `<…>` destinations), reference definitions, and wiki links and embeds, which a later Move can rewrite; and frontmatter values and HTML `src`, `href` and `poster`, which are only detected. Code blocks and inline code are never references.

  The `refs` field of every media fingerprint, which recorded `unscanned`, is now `none`, a digest of each reference's note, form and destination as written (line numbers left out, so an unrelated edit reopens nothing), or `too-large`/`unscannable` when the scan was refused. **This reopens every media disposition (dismissed, snoozed or kept) once**, which is the safe direction: no decision stays bound to a reference set nobody checked. Adding or removing a reference to a dismissed file reopens it from then on. `brain sync`'s count and hygiene review compute it the same way.

  The scan is bounded by `BRAIN_MEDIA_REFERENCE_LIMITS`, a trusted host setting of `<limit>=<n>` pairs over the defaults `notes=50000`, `noteBytes=268435456`, `perNote=4194304`, `scanTime=20000` (ms) and `refsPerFinding=500`. Each limit is checked before the work it bounds; past one, the whole scan is refused and never reports "no references". An invalid value stops `brain hygiene`'s media detection rather than being guessed. The server passes the variable through to the brain CLI.

- 14d6986: Media findings can now be acted on from hygiene review (#2781): Delete, Move to a final location, Persist here, and Keep a permanent copy of a conversation-linked scratch file.

  `brain hygiene media <delete|move|persist|keep-copy> <id> --expect-fingerprint <fp> [--to <path>] --dry-run` plans an effect and writes nothing: every file it would write with its expected SHA-256 before and after, the note references a Move rewrites (each in its own style; code untouched), the frontmatter and HTML references that block a Move, the `media.track` change, the bytes Undo must retain, and named refusals such as `pinned-scratch`, `exists`, `name-collision`, `not-final-location`, `not-expressible` or `config-not-literal`. Applying with `--expect-premise <digest> --journal <id>` recomputes the plan and writes only if nothing changed; it never overwrites a file and never compensates by itself. `persist` and `keep-copy` add the exact `media.track` entry to a literal `brain.config`, parsed as syntax only. `BRAIN_MEDIA_REFERENCE_LIMITS` gains `rewrittenNotes` (200) and `preview` (1 MiB).

  The UI server captures every pre-image in the bounded change journal before the CLI writes, and refuses as `capture-capacity` when it cannot. A failed or interrupted effect is put back file by file, only where a file still holds what the effect wrote; anything edited since is left alone and reported, so the outcome is honestly `partial`. Undo checks the retained data and every file first, and refuses without writing when either changed. A restart compensates an interrupted effect and never re-applies it. Keep a permanent copy records its `kept` entry only after the copy is verified, and removes the copy if that record is refused; the original's bytes, path and pins are never touched.

  The UI SDK adds the `media-delete`, `media-move`, `media-persist` and `media-keep-copy` effect operations, `InboxOption.media` (the plan), the `kept` outcome status and `HygieneAction.outcome.media` (the receipt). A server and CLI ship together: an older server reading a `kept` result fails closed as `check_failed`.

- dd50bf0: A confirmed media effect can now be undone from hygiene review (#2781). `POST /api/hygiene/review` accepts `{ "operation": "undo-media", "journalId" }`, the journal ID on the resolved card's media receipt. It runs the same checks as Undo elsewhere, so it refuses without writing anything when the saved bytes were evicted or a file changed since. The response carries the Undo's receipt as `mediaUndo`. The card keeps its resolved status and gets the Undo's receipt. The review's `fixed` or `kept` counter drops, and the finding is pending again, on a new card.

  Undoing Keep a permanent copy now also removes its `kept` entry, after the copy and config are restored, so the original is pending again instead of reopening as `copy-missing`. The new `brain hygiene unkeep <id> --journal <id>` removes exactly the kept entry that journal recorded, or refuses `not-kept` and writes nothing.

  The UI SDK adds `HygieneReviewMediaUndoCommand` and `HygieneReviewRequest` (either command), with `hygieneReviewMediaUndoCommandSchema` and `hygieneReviewRequestSchema`; `HygieneReviewCommand` and its schema are unchanged. `HygieneReviewRead` gains the optional `mediaUndo` receipt.

- e1ce188: A module's cron job can now read another repository, including a private one (#3380). The module's config block lists the repositories it needs with the new core-owned `repositories` key, and `brain module list --json` reports them. The host fetches a listed repository only when the operator's new `BRAIN_UI_MODULE_REPOSITORIES` allow-list names it too, so an edit to `brain.config.ts` alone cannot widen access. The host fetches with the sync transport's credential into a private mirror. The job's worker reads that mirror through a Git URL rewrite, so a plain `git clone <url>` works there, and the worker never holds the credential. A job whose module asks for a repository the operator has not allowed fails before it starts, with an error that names the repository and the setting.
- 6f1d7d9: A module now has a durable state area, `<brain>/.brain-ui/modules/<module-name>/` (#3380). Module commands get it as `ctx.stateDir()`, which creates the directory and its own `.gitignore`. `@schlessera/brain/module` exports `MODULE_STATE_DIR`, `moduleStatePath`, `moduleStateDir` and `ModuleStateError`. A scheduled module job running in a maintenance worker writes its state through the worker's data root, and the run publishes it back, so the next run reads it. A module command or cron job that writes a read-only host path now fails with a message that names the host execution boundary and the state area, instead of a bare `EROFS`.
- 3624e5c: Add opted-in diff-assisted propagation acknowledgements, configurable confidence/cross-check policies defaulting to balanced (0.7 with both checks), dry-run inspection and a separate scheduled prepass without changing document dates.
- 2b101ab: Paged document discovery with an overview projection (#3643). `brain list --path-prefix <path> --overview --cursor <cursor>`, `brain_list`'s new `path_prefix`, `overview` and `cursor` inputs (MCP and pi) and the new `pageIndexDocuments` query in `@schlessera/brain/queries` return one bounded page, `{ documents, next_cursor, total, truncated?, warnings }`. Rows come newest `updated` first and then by path, and `next_cursor` enumerates a scope of any size without duplicates while the index is unchanged. A cursor carried across an index change continues, with a warning. Each page fits 30,000 UTF-8 bytes of compact JSON, and only whole rows go in. A row too large to fit has its summary shortened and lists the shortened fields in `clipped`. `path_prefix` matches whole path segments. `overview` adds `summary`, `updated` (the frontmatter date, not file or project activity), `deadline`, `indexed_at` and `indexed_body_bytes` (the UTF-8 size of the indexed body without frontmatter, not the file size). It also warns when a listed source changed after indexing or is missing. Pi's `brain_search` gains `overview`, which shows each result's status, dates and summary within its output budget. Calls without the new inputs return exactly what they returned before.
- a3395c4: Discard failed Git packing outputs, preflight conservative headroom, and report existing garbage in maintenance and storage packing JSON. Storage packing accepts a dry run and adds garbage accounting and a conservative packing requirement without changing existing headroom fields. Named skips use optional metadata while preserving the existing CLI reason enum.

  Hosted maintenance publishes Git only after a zero exit and a complete successful JSON Git result; uncertain reports discard Git while other validated outputs publish. Successful publication uses the existing publisher.

  Nonzero-exit Git discard applies only to routine maintain and explicitly tagged Git maintenance. Other commands publish Git and worktree output together, preserving the metadata needed to continue or abort a conflicted merge.

  Routine maintenance explicitly requests JSON and drains its bounded report independently of the caller before selecting Git output. Explicit human output keeps its CLI rendering. Cron Activity records publication and named discard reasons, including incomplete reports, so scheduled packing cannot silently discard a successful pack.

- 7e69bfd: `brain video watch` works in a governed or strict worker that holds no Gemini key: the host's provider relay now carries the Gemini Files lifecycle a local video needs. The relay hands the worker a token URL in place of the provider's upload URL, accepts a provider upload URL only on the authorized origin's `/upload/` path, and polls, deletes or names in a generation only the files its own uploads created. A blocked budget refuses the upload before any byte is sent; polling and deletion never wait on a budget, and files a cancelled or killed worker leaves behind are deleted when the turn's relay stops. Each step is a relay attempt with operation `files`, priced at zero because the Files API is free. A relayed worker no longer reports `capability=video`.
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

### Patch Changes

- 92f1120: The CLI's two write guards now read one write classification, taken from the arguments the way the command parses them. Forms that used to slip past the refusal to modify a directory with no brain.config are refused: flags before the subcommand (`brain hygiene --json reconcile`, `dismiss` and `snooze`, `brain geo --json map`, `brain config --json media`) and a subcommand after a bare `--` (`brain hygiene --json -- reconcile`). On a read-only brain mount, a `--dry-run` the command ignores no longer skips the structured `read_only_brain` refusal: `brain index --dry-run`, `brain process --all --dry-run` and the other writers without a dry run now refuse exactly as they do without the flag. Genuine previews still run (`brain archive --dry-run`, `brain tags --apply --dry-run`, the `hygiene` previews including `hygiene next --dry-run`, the `config media` previews, `brain storage pack --dry-run`, `brain sync stash --dry-run`); `storage pack --dry-run` and `sync stash --dry-run` now also run in a directory with no brain.config, since they write nothing.
- df1e105: `brain render --allow-host` and the renderer's `allowHosts` now refuse any value that is not a plain host name or IP address. Before, `--allow-host '*'` exempted every host from the renderer's DNS blackhole, and a value with a comma could inject another resolver rule. A wildcard, comma, space, scheme, port or path is now a usage error that names the value, before anything renders. An allowed host also admits only its `http:` and `https:` requests.
- 8f43b9a: Context briefings now widen a search hit whose best chunk merged a short section into its neighbour, when the match cannot be placed in one of its sections. Before, such a hit kept only its one-line snippet even with budget to spare, so a scoped briefing over the project status files left out the raft's next action and pointed at a targeted read instead. Now, when the hit's share of the budget and the budget left both fit, the hit is every section the chunker merged into that chunk, in source order, each under its own `####` heading, and coverage reports it as a `section`. A span that does not fit is never cut: the hit keeps its snippet, and coverage still marks it partial. A chunk made of whole sections widens; a piece of a section the indexer split over several chunks keeps its snippet. A match that one section holds still expands to that section alone, and unfolded chunks are unchanged.
- 23d6af8: `brain apify inspect`, `prepare`, `run`, `status`, `results` and `abort` now accept an Apify reference or run handle that starts with `--` in the documented positional form (#3689). These are random base64url values, and about one in 4,096 began with `--`. Until now the CLI refused those as `Unknown flag`. References keep their shape and entropy, stored values need no migration, and the `--` separator form still works.
- c5b1e88: `@schlessera/brain/internal` no longer exports `getContext` (#4690). `initContext` returns the context and no longer also stores it in module-level state; nothing read that state, and a host that initialises several brains now has no getter that answers with whichever was initialised last. The internal entry carries no compatibility promise; pass the context `initContext` returns instead.
- c5b1e88: `@schlessera/brain/internal` drops 24 re-exports that no first-party package imports from it (#4691): `COMPUTE_JOB_ID`, `ComputeStateError`, `GEMINI_FLASH_MODEL`, `GovernancePolicySchema`, `WriteRefusedError`, `assertScratchWritable`, `collectModuleRenderers`, `collectStats`, `computeBrainKey`, `computeJobView`, `createComputeDriver`, `geminiCompletions`, `inertGeneratedText`, `isInScratch`, `isWriteRefusal`, `jobOutput`, `jobSettled`, `loadComputePackage`, `resolveComputeStateDir`, `resolveWritable`, `rewriteGeneratedRegion`, `runRegistry`, `scratchName` and `splitFrontmatterBlock`. The internal entry carries no compatibility promise. Modules keep taking the helpers they use from `@schlessera/brain/module`; the declarations themselves are unchanged.
- c5b1e88: The legacy "Skills index" writer (`renderIndexBlock`, `readManagedNames`, `upsertIndexBlock`) leaves the package source (#4692). No entry point exported it and `brain skills sync` never called it; the Codex and Gemini emitters keep migrating an existing legacy block exactly as before, using the unchanged marker strings.
- c5b1e88: `brain --help` now describes `brain module` as "List, lint, enable or disable brain-kit modules and edit their settings", covering every subcommand its help block documents; it said only "List and lint" (#4693). The unused `ensureScratch` guard leaves the source: writes into scratch go through `assertScratchWritable` and `writeScratchFile`, which make the same checks. No `--json` shape or exported name changes.
- c5b1e88: The sync-judge scorer (`lib/sync/judge-score.ts`) leaves the published package (#4694). No entry point reached it; it moves next to its only consumer, the measurement script, as `scripts/sync-judge-score.ts`. The tarball loses that source file and its built output; no export or runtime behaviour changes.
- 6dc22ae: Internal (#4708): the default embedding model and width, and the other default model identifiers, are declared once, in `llm-defaults.ts`; the duplicate `models.ts` is gone, so the index schema and the embedder can no longer read different values. No identifier, width or export changes.
- cf10c5a: `brain init --check` no longer ends with an internal error (exit 2) on a machine without git (#4709). It reports `git.repo: false` and `hooksPath.set: false` and exits 0, the same report it prints when git is present and the directory is not a repository. Core now has one guarded copy of its "is this a git repository" and "read one git config value" probes.
- cf10c5a: A failed index step in `brain doctor --fix` and `brain sync` now closes the database handle before the error reaches the command (#4710). `sync` used to carry on, committing and pushing the derived caches, with a writable handle still open. `maintain`, `doctor --fix` and `sync` share one index step; what each prints and returns is unchanged.
- cf10c5a: `brain add --tags` no longer writes empty tags (#4711). It splits the list the way `brain_add` does: trimmed, with empty entries dropped, so `--tags "a,,b"` writes `[a, b]`, and a list with nothing left (`--tags ","`) means no tags were given, so the classifier's tags apply instead of two empty strings. `brain add` and `brain archive` now call the same operations as `brain_add` and `brain_archive`, and the read tools' stale-index warning is written once. No `--json` shape or MCP result changes.
- 6dc22ae: `brain skills sync` and `brain setup` no longer stop with an internal error for Codex when the installed `CONTRACT.md` cannot be read (#4713): `AGENTS.md` is left unchanged and the sync reports a warning, as it already did for `GEMINI.md`. The Gemini malformed-marker warning now names the block, as the Codex one does ("… for the contract block"). The four built-in emitters share one symlink loop and one managed-block edit; what they write is unchanged.
- 6dc22ae: Internal (#4714): the wiki-link walk behind `brain_graph` and the query API's `readLinkWalk` is one function. `brain_graph` keeps its own read transaction around it and now compiles the walk's statements once per connection instead of once per visited document and direction. Both results are unchanged.
- 6dc22ae: Internal (#4715): search reads which later tables and columns an index has from one per-connection answer cached under SQLite's schema cookie, so a repeated search no longer compiles a `sqlite_master` probe per table and a long-lived reader still sees a migration another process ran. The tokenizer of `documents_fts` is read in one place: a table built without a `tokenize` clause counts as `unicode61`, SQLite's default, and `porter unicode61` applies only when the table does not exist yet. Search results and index contents are unchanged.
- 4fdbaa2: An index run after an edit that changes no link, title or tag no longer recomputes the graph (#4775). The graph tables are rebuilt only when what they are computed from changes: the markdown documents' ids, paths and titles, the link rows, the tags, the graph root and the anchor policy. When a document was indexed after the graph was computed but none of those inputs changed, the run keeps every `graph_*` row and moves `graph_computed_at` forward, so `brain graph` still reports the graph as current. Such a run reports `graphNodes: 0` and `graphMs: 0` in its stats, and layout positions no longer move on a body-only edit. The first index run after upgrading rebuilds the graph once.
- 1f2e466: `brain hygiene resolve` and `brain hygiene check` (the repair and check buttons of the hygiene review) build their in-memory projection of the brain once per operation instead of three times, and without the graph precompute that nothing on this path reads (#4776). After a repair writes the document and its receipt, the projection is brought up to date by a targeted index run of those two files, and the detection that passed the post-check is the one the hygiene log is reconciled against; `brain.db` is copied once per operation to read the accepted-edit baselines. Repair outcomes, receipts, tokens and JSON are unchanged. One narrow difference: an edit that another process makes to some other note while the operation runs, from its first index build to the log write, is no longer seen by that operation's post-check; the next detection sees it.
- 1f2e466: Listing a broken link's repair handlers (`brain hygiene next`, `check` and `resolve`) walks the brain once instead of twice and tests membership against a set instead of scanning the file list once per file (#4777); `resolveHygiene` shares that one walk between its handler lookup, its containment check and its plan, while the write-time guards keep their own. `brain audit --fix` walks the tree at most once per run for its index-stale suggestions. Handlers, suggestions and JSON are unchanged.
- cf10c5a: `brain_update`, `brain_archive`, `brain_add`, `brain add` and `brain archive` now index only the files they changed instead of re-reading the whole brain (#4778): the document written, and both its old and new paths when an archive moves it. The rest of the brain is taken from the index, so a write costs one file's parse rather than one full read of every note. **Behaviour change:** a write no longer picks up markdown files edited outside the tool since the last complete index run. Those files stay unindexed until the next complete run (`brain index`, `brain sync` or a git hook), and the read tools keep reporting them in their stale-index warning. A targeted run also no longer prunes `.brain-cache/contexts.jsonl`, so a cached context for a note the index does not hold yet survives until a complete run can tell whether it is still reachable. Tool names, schemas and results, and the `--json` output of `brain add` and `brain archive`, are unchanged.
- 4fdbaa2: A targeted index run (`paths`) no longer scans `documents` three times or runs one query per unnamed document (#4779). The rows the run loads once now carry each document's kind, so the targeted plan and the deletion sweep decide from them, and the titles and aliases of the documents a targeted run does not read come from one statement. The index a run leaves and the stats it reports are unchanged.
- 4fdbaa2: An index run no longer deletes and rewrites the whole `links` table, with one lookup per link (#4780). Every run still re-resolves every link against the whole corpus, but it now writes only the rows that changed: a link that left a document, a new one, or one that resolves to another document. A run in which no link changed, including a body edit that keeps its links, writes no `links` row, and the `supersedes` pass updates only rows whose resolved target changed. Document bodies are streamed instead of loaded at once. The contents of `links` and `supersedes` after a run are unchanged.
- 4fdbaa2: A complete index run no longer parses the frontmatter of every markdown file to learn that nothing changed (#4781). Every file is still read and hashed, so any changed byte is still seen; a file whose hash and chunker version match its row, in a run that is not `--force` and rebuilds no full-text table, is no longer parsed. The titles and aliases of those unchanged files are read from the index instead, as targeted runs already do, so a change to how frontmatter is parsed reaches them through `brain index --force` or a schema step that clears `content_hash`. One difference follows from how aliases are stored, one per line: an alias that itself contains a line break is read back as two aliases, as it already was on targeted runs.
- 4fdbaa2: An index run no longer loads and hashes every chunk to prune a chunk-context cache that does not exist (#4782). Pruning now reads `.brain-cache/contexts.jsonl` first: when the file is missing or holds no entry, no chunk is read; otherwise chunks are streamed and only the cache's own keys are held in memory. Which lines a run removes is unchanged, and the legacy cache migration and the refusal of a linked `.brain-cache` still run first.
- 6dc22ae: `brain index --force --embeddings` no longer holds every stored markdown vector in memory while it rebuilds (#4783). The vectors it reuses for unchanged text are copied, one row at a time, into a temp table keyed by a hash of that text, read back only for the chunks being written, and the table is dropped when the run ends, also when it fails. Which vectors are reused and how many provider calls a forced run makes are unchanged.
- 6dc22ae: The asset step of `brain index --embeddings` no longer holds the database write lock while it reads and hashes changed images and PDFs, and no longer keeps every changed asset's bytes in memory until it is described (#4784). Assets are read and hashed before the write transaction opens, and each is read again when its description batch starts, so at most one batch of files is in memory. An asset rewritten during the run is not described under its old hash: it keeps its placeholder and is described on the next embeddings run. Rows, descriptions and cache lines are otherwise unchanged.
- 788b9f0: `brain validate`, and every hygiene detection, `brain audit --fix` and hygiene repair post-check that runs it, reads and parses each markdown file once instead of twice (#4785). Link and `supersedes` checks still run once every file's aliases are known, and the issues, their order and `brain validate --json` are unchanged. A file that cannot be read still stops the run with its error. The aliases, `supersedes` values and link targets kept until the end of the run are copies, so they no longer keep each file's whole text in memory.
- 1f2e466: `brain hygiene`, `brain audit` and `brain briefing` load the indexed corpus once per command instead of three or four times (#4786). The audit and the diagrams check share the rows the caller loaded, a hygiene detection plans the index registry once and hands its rows to the reconcile and the repair path, and `brain briefing` hands its rows to the audit it counts. The repeated-text check keys its candidates by a hash of each paragraph instead of holding a second copy of the corpus text. The diagrams check still reads every note from disk. Findings, their order and fingerprints, and the briefing text are unchanged.
- 1f2e466: A page of the paged document listing (`brain_list`, `brain list --cursor`) no longer reads the whole scope twice (#4788). The continuation predicate now lets SQLite search the `updated` index for the page instead of collecting and sorting every older row, and the scope's `total` and newest index run are read by two statements that each use an index instead of one that read every document body. Rows, order, `total`, cursors and the stale-cursor warning are unchanged; a cursor issued before this change is still accepted.
- 1f2e466: The local graph (`readGraphNeighborhood`, the hosted Local-graph panel) and graph meta no longer load every edge in the brain per request (#4789). A neighborhood expands each node through the `links` primary key and the `links(target_id)` index and selects its scene's edges by lookup from the nodes it kept; the whole-graph edge query and graph meta's edge count build each set of graph nodes once instead of reading two `documents` rows per edge. Counts, caps, result shapes and every result below the 1,500-node neighborhood budget are unchanged. One observable difference: a neighborhood walk now visits out-neighbours in ascending id, then in-neighbours in ascending id, so when a supported-API neighborhood stops at its 1,500-node budget, the nodes kept are the first ones in that order rather than in the SQLite engine's edge order.
- cf10c5a: The MCP server's stale-index probe now uses a bounded share of the server's time on a large brain (#4790). One probe's answer lasts the larger of 10 seconds and 20 times the probe's own duration, so a probe that walks the tree in 2 seconds is repeated at most every 40 seconds instead of every 10. On a brain where the probe takes under half a second nothing changes. `brain_add`, `brain_update` and `brain_archive` reset the cache after their index run, so the next read never serves a warning from before the agent's own write. **Behaviour change:** on a large brain, the warning can appear later after an edit made outside the tools than before. The warning text and tool schemas are unchanged.
- cf10c5a: Every `brain` invocation now loads only the core command it runs (#4793). The core command table holds each command's one-line summary and a loader, so `brain --version` and `brain --help` load no command module and `brain read` loads `read` alone, where before all 39 core commands loaded before the arguments were read. Help text, exit codes, unknown-command errors and every `--json` envelope are unchanged. With `NODE_DEBUG=brain-mcp-startup`, `brain mcp` also logs a `static` phase: the time from process start to the first statement of the bin's `main`.
- cf10c5a: `brain doctor --fix` no longer runs the whole check battery twice (#4794). After applying fixes it re-runs only the checks an attempted fix can change, and keeps the first result of the rest: `runtime`, `version`, `privacy`, `git-storage`, `tracked-leftovers` and `tracked-media` run once, so `gh repo view` is called once per run, and `mcp` runs again only after the `mcp` or `deps` fix. When no fix was attempted, no check runs twice. The `doctor --fix --json` output, each check's verdict and `fixesApplied` are unchanged.
- 6dc22ae: Internal (#4823): core's library code no longer imports the CLI layer. `resolveEmitters` moves to `lib/skills/resolve-emitters.ts` and the `brain module enable|disable` body to `cli/module-toggle.ts`, and `bun run lint` now refuses any import of `cli/` from `lib/`, `providers/`, `queries/` or `config/`. No command, flag, output or export changes.
- 6dc22ae: Internal (#4844): the `brain` CLI entry is split in two with no behaviour change. `cli/main.ts` exports `runBrainCli(argv)`, which runs one invocation and resolves to its exit code (a usage error is 1, any other failure 2, with the message on stderr); the `brain` bin calls it once and keeps the stream-backed console, stdio completion and the exit. Output, exit codes, `--json` shapes and flags are unchanged.
- 3edfc91: A file written just before its index run is no longer counted stale after that run (#4870). Before, `indexed_at` was the run's start cut down to the millisecond, so a file whose mtime fell in that same millisecond (common for `brain_add`, `brain_update` and `brain_archive`, which write a note and index it at once) was newer than its own row. The MCP read tools then warned `index is stale (1 file(s) newer than index)` until the file changed again. The stamp is now the run's start rounded up to the next millisecond, and the run reads no file until the clock has passed it, at most one millisecond later. A file changed after the run read it is still counted stale.
- 3edfc91: An index run no longer marks the graph tables current after another connection changed what they are computed from (#4873). When a run reuses the tables, it now hashes their inputs again under the write lock before it moves `graph_computed_at`. If a title, tag or link was committed between the first hash and that write, the run rebuilds the tables. Before, the old tables were stamped as current and `readGraphMeta` reported `stale: false` until the next graph-enabled run.
- 3edfc91: Pruning `.brain-cache/contexts.jsonl` no longer drops lines that another run published while the prune scanned the chunks (#4874). The prune now reads the file again after the scan and filters that content. A line whose key the first read did not hold is kept, and a line removed in the meantime (by `--forget-cache`, say) is not written back. Before, a plain `brain index` could undo an embeddings run's new context lines, and a rebuild that followed paid to generate them again.
- 3edfc91: A hygiene repair preview, a repair and `brain hygiene check` no longer prune `.brain-cache/contexts.jsonl` and `.brain-cache/assets.jsonl` (#4875). The repair path builds a private in-memory index of the brain, and that index run used to prune the tracked caches like `brain index` does. A preview could therefore rewrite a tracked file, although it promises to change no source file or sidecar. The projection's index runs now pass the new internal `IndexOptions.pruneCaches: false`. `brain index` still prunes the same entries.
- 3edfc91: A targeted index run, and a complete run that finds a note unchanged, now resolve links through an alias that contains a line break as a fresh build does (#4876). Both take an unchanged note's aliases from the index, which stores them one per line, so such an alias came back as several keys, and a link to one of its lines resolved where a fresh build leaves it broken. This also affected the hygiene repair's post-check. When a note's stored name keys show that one of its aliases may span lines, the run now reads that note's aliases from its file. The stored format is unchanged.
- e878e42: A supported-API graph scene over its 20,000-edge cap (`readGraphClusters`, `readGraphDiscovery`, `readGraphNeighborhood`) now breaks ties between edges whose weaker ends rank alike by (source, target) id, so which edges survive no longer depends on the order the engine returned them in (#4877). It matters most on an index without graph metrics, where every rank is 0. Over the cap, a scene's edges are ordered by the weaker end's pagerank, highest first, then by (source, target); this holds for neighborhoods too, so a neighborhood under its 1,500-node budget with more than 20,000 internal edges keeps the first 20,000 edges in that order. Scenes under the cap, and the CLI, which has no cap, are unchanged.
- e878e42: A supported-API local graph (`readGraphNeighborhood`) on a read-only index from before schema 9, which has no `links(target_id)` index, no longer scans `links` once per frontier node (#4878). A walk that follows in-links on such an index loads the link structure once and visits neighbours in the same ascending-id order as the indexed lookups, so it returns the same nodes and edges as on a current index. Schema 9 and later, and outbound-only walks, are unchanged.
- e878e42: A paged document listing filtered by type, status, relevance or tag (`brain list --overview/--path-prefix/--cursor`, `brain_list`'s paged inputs, `pageIndexDocuments`) no longer reads the stored body of every matching document to find the scope's newest index run (#4879). The filter's own index now selects the matching ids, and the newest `indexed_at` comes from `idx_documents_indexed_at` alone. An index from before schema 16, which has no such index, keeps the earlier statement. `total`, the cursor fingerprint and the stale-cursor warning are unchanged for every scope, and no index is added.
- e878e42: `brain doctor --fix` re-runs two more checks after the fixes that can change them (#4885). The `mcp` check runs again after the `symlinks` fix, which can restore the skill or bin link a `.mcp.json` registration's script is reached through. The `git-storage`, `tracked-leftovers` and `tracked-media` checks run again after the `deps` fix, whose `bun install` runs the brain's own lifecycle scripts, which can write git objects or stage files. In both cases `doctor --fix` printed a first-pass result that a plain `brain doctor` straight afterwards contradicted. Verdicts, texts, the order of `checks` and the `--json` shape are unchanged.
- 3edfc91: `brain_update` and `brain_archive` now give the indexer `/`-separated paths on every platform (#4887). They built the paths of the files they changed with `path.relative`, which uses backslashes on Windows, while index keys and the markdown scan use `/`. A nested note's row could then stay stale, and a second spelling of its path could be inserted, until the next complete run.
- e878e42: The MCP server's staleness cache now times its probe on a monotonic clock, so a step of the system clock during a probe no longer stretches how long its answer is reused (#4888). Its write tools reset the cache only when they wrote a file: a `brain_add`, `brain_update` or `brain_archive` refused before any file changed (a missing path, nothing to change) keeps the cached answer, so a client alternating refused writes with reads no longer forces a full probe on every read. A write whose index run fails after the file was written still resets it. The warning text and the lifetime rule are unchanged; the lifetime gets no ceiling, since a ceiling below a probe's own cost would let probes run back to back.
- 3edfc91: A targeted index run (`IndexOptions.paths`, used by `brain_add`, `brain_update` and `brain_archive`) now reads the index's document rows again inside its write transaction (#4899, #4873). If another connection committed a document in between, the run writes nothing and runs as a complete index instead. Three failures are gone: the run failed with `SQLITE_CONSTRAINT_PRIMARYKEY` when another connection indexed a named path first; a link to a note indexed by another connection was stored unresolved; and a row another connection wrote for a deleted named path stayed searchable.
- dc54aa6: Context briefings widen two more folded chunks to their whole span. An oversized section the indexer repacks into a single chunk now records its source lines, and a folded lead whose first line holds only a nonbreaking space is placed where the indexer starts it. The chunker version is bumped, so the next index run re-chunks every markdown document once.
- f940c26: `brain list --help` now names `--include-archived`, `brain module --help` names the settings verb's `--stdin` and `--action`, and `brain queue --help` and `brain schedule --help` say that `--root` is accepted and ignored (#4929). Help text only: no flag changes what it does, and no `--json` shape changes.
- e878e42: `@schlessera/brain/internal` no longer re-exports `resolveCompletionProvider` (#4930). No package imported it from that entry: the video module takes it from `@schlessera/brain/module`, which keeps it. The internal entry is not a supported API.
- 92f1120: `brain add --dry-run` is now a usage error (exit 1) that writes nothing. `add` has no preview, but the flag was accepted and ignored, so the command wrote the document while the caller believed it was a dry run.
- 92f1120: A corrupt, busy or unreadable index no longer passes for a missing one. Reading the schema version or an index metadata value falls back to its default only when the `index_metadata` table does not exist. Any other failure propagates instead of replaying every migration or dropping `vec_chunks` (and with it every stored vector). The v2 vector-schema copy likewise treats only a missing old table as nothing to copy.
- 92f1120: `brain mcp` now closes its `brain.db` handle when the client disconnects. It used to stop only the compute driver and leave the writable handle open. The driver still stops first, and a repeated close is a no-op.
- 92f1120: `brain stats` no longer hides a damaged index or an unreadable file behind smaller numbers. A table count that fails with corruption, a busy database or an I/O error now fails the command instead of leaving that table out; only a table or virtual-table module the connection lacks is still left out. A corpus file that cannot be stat'd (`EACCES`, `EIO`) makes `size.corpus` null, as an unreadable directory already did, and a write-ahead log that cannot be stat'd makes `size.db.bytes` null; a file that vanished between listing and stat is still skipped.
- d6da8bf: The Claude subscription billing guard now has one implementation, in the new internal entry `@schlessera/brain-common/internal/claude-subscription` (#2493). It holds the cleared credential variables, the neutralised flag settings, the settings refusal and the account check. core's Claude CLI runner and the chat backend both import it instead of carrying their own copies, so a credential or routing variable found later is added once and protects both. Which variables are cleared, which settings are refused and how subscription login works are unchanged. The entry is internal and carries no compatibility promise.
- 0035761: Internal refactor (#1353): the `accept-mtime`, `briefing`, `doctor`, `eval` and `tags` commands no longer run SQL themselves; they call named index functions in core's library, and `brain briefing`'s Silently Modified section and `brain hygiene`'s silent-edit check now share one query. No command's output changes.
- 65bb1e4: Apply mechanical formatting to workspace source files.
- dbcab64: Where a document's frontmatter block starts and ends now has one implementation, `frontmatterBlock` in the new internal entry `@schlessera/brain-common/internal/frontmatter-block` (#2507). It follows the rule `parseFrontmatter` reads by. `frontmatterLength` moved there too, and core re-exports it. Five fixes follow. `brain validate` accepts a document whose frontmatter follows a byte order mark, and reports a `----` first line as missing frontmatter. `brain import --stamp` skips a file whose frontmatter follows a byte order mark instead of stamping a second block over it. The OKF bundle check sees frontmatter after a byte order mark. `brain hygiene` reads and keeps such a log file's frontmatter instead of rewriting it as body. `brain tags --apply` and the frontmatter key editor share one bounds and scalar reader. One rule is stricter than before: hygiene now refuses a log file whose closing fence has text after the dashes (`----`, `---x`). The public `splitFrontmatter` from `@schlessera/brain-ui-react` now reads a block that follows a byte order mark, has trailing whitespace after its opening fence, or is closed by a fence at the end of the file. It still returns an unclosed block as body. `bun run lint` refuses a frontmatter fence detected by hand in package source. The new entry, and its re-export from the ui-sdk's `internal/client`, are internal and carry no compatibility promise.
- c2b42d7: The governance policy file is read through one descriptor-anchored reader (#2508). `brain policy`, the indexer, `brain stats`, the hosted server's policy reader and its policy writer now share `openGovernancePolicyAnchored` and `verifyGovernancePolicyAnchored` in `@schlessera/brain-common/internal/governance-policy`, so a hardening fix reaches all of them. Each keeps the stricter rule of the two former copies. The writer no longer loads a file that grows past the 1 MiB bound after its size check, and it refuses a short read as a change. `checkGovernancePolicy` now refuses an ancestor directory replaced during the read on Linux as well, and reports an ancestor removed during the read as invalid rather than missing. The writer's review states and messages are unchanged.
- 44be369: Core's two graph readers, behind `brain graph` and the supported `./queries` graph reads, now share one internal reader with an explicit CLI profile and UI profile (#1354). Both keep their former results, defaults, caps, ordering and errors. No `--json` shape, query result or export changes.
- 2bd9041: Path-containment checks that were written inline (`path.startsWith(`${root}/`)`, `root + sep`) or as local `within`/`under`/`inside` helpers now all go through the shared `isWithin` helper (#3423). Every check keeps its previous answer, including for `/`, a root ending in a separator, sibling prefixes such as `/a/b` and `/a/bc`, and unnormalised paths. `bun run lint` now refuses a new inline check in package source.
- 8e9855e: A plain `brain index` no longer deletes committed asset descriptions from `.brain-cache/assets.jsonl` when the index does not yet know every asset on disk (#3242). Asset lines are keyed by content hash, and only an embeddings run hashes assets, so the first plain run after the 0.44.0 index rebuild, a targeted update, or a plain run that finds a new or edited image used to treat every unknown asset's paid description as unreachable and remove it. Asset lines are now pruned only while the index holds a current hash for every asset on disk; a targeted run never prunes them. Contexts are pruned as before. After upgrading an existing brain to 0.44, run `brain index --embeddings` once (ui-server's boot run is a plain one) so assets return to search; it reuses every cached description without a provider call. A brain that already lost its lines on 0.44.0 can restore `.asset-cache.jsonl` or `.brain-cache/assets.jsonl` from a pre-upgrade commit before that run.
- 6887b8c: A failed `brain maintain` now ends stderr with one line that names each failed step and the start of its result, for example `brain maintain: FAILED step(s): git (fatal: …)`. The line holds at most about 1,000 characters. A scheduler that keeps only the end of stderr, such as the hosted cron record with its 2,000-character tail, now shows which step failed even after the steps' own diagnostics have filled that tail. Stdout, the `--json` report and exit codes are unchanged, and a successful run writes no such line.
- 3fc052f: `brain maintain`'s git step and `brain storage pack` no longer fail on a repository that has no pack file yet, such as a newly created brain whose objects are all still loose, or one with no commits. Git's `incremental-repack` task refuses such a repository ("no pack files to index"), and older git releases such as 2.43 refuse even after the same run's `loose-objects` task has written the first pack. The step now leaves `incremental-repack` out while the repository has no pack. The `loose-objects` task still writes the first pack, so the step reports how many loose objects it packed. A repository that already has a pack runs the same tasks as before.
- a3395c4: Prune excluded directories before discovering index and media-reference files, preserving the existing corpus and ordering.

  Skip filename byte sequences that cannot round-trip through UTF-8 during Markdown and asset indexing. Media-reference inventories refuse an unrepresentable note or directory rather than claiming a complete inventory. Valid UTF-8 names remain visible.

- e40cd41: Symlink-safe path containment now has one implementation, in the new internal entry `@schlessera/brain-common/internal/safe-path` (#2506). It holds `isWithin`, the containment primitive whose equality, separator, trailing-separator and normalisation answers are explicit parameters, and one canonicalisation algorithm with a synchronous and an asynchronous variant. core's `safeResolve`, the SDK's `resolveInRepo` and the server's `safeResolve` are thin wrappers over it, and the scratch-directory copies read the shared `BRAIN_SCRATCH_DIR`. Each caller keeps its own answers, with two exceptions: the server's `safeResolve` now refuses a path through a symlink cycle, as core and the SDK already did, instead of answering a path that resolves nowhere; and the server's check that core's query entry lies inside its package no longer refuses a directory whose name starts with `..`. `safeResolve` and `SCRATCH_DIR` stay exported from `@schlessera/brain/module` with their signatures and answers unchanged. The new entry is internal and carries no compatibility promise.
- c147ba4: Fix hosted shares that retain a file never completing. `complete_share` now accepts a retained file's Markdown link when it resolves to the retained path from the filed note's own folder — document-relative (`../../assets/x.pdf`), brain-root-absolute (`/assets/x.pdf`) or root-relative from a root-level note, including percent-encoded spaces — and its refusal names the expected target with an example link. Links inside code and wiki-links still do not count. When a note was rewritten, the receipt matching its current content proves it, and a stale receipt is refused by name. A filing turn that ends without completing no longer spends the share's retry attempts, so a share can still complete once its filing is fixed; a share earlier turns left `failed` is recovered by its filing session. The `complete_share` description and the share skill state the accepted link forms.
- 69e4519: The `/sync` skill no longer asks about media files or lists them. It leaves media untouched, repeats the report's `Media awaiting review: N` line, and points to hygiene review's five actions.
- Updated dependencies [82b4117]
- Updated dependencies [df1e105]
- Updated dependencies [86003b2]
- Updated dependencies [ee55de1]
- Updated dependencies [141c243]
- Updated dependencies [8688349]
- Updated dependencies [8f56a3e]
- Updated dependencies [c5b1e88]
- Updated dependencies [b26ba78]
- Updated dependencies [e802981]
- Updated dependencies [8f56a3e]
- Updated dependencies [8f56a3e]
- Updated dependencies [8f56a3e]
- Updated dependencies [788bee7]
- Updated dependencies [2770d2f]
- Updated dependencies [82b4117]
- Updated dependencies [82b4117]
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
- Updated dependencies [abd5fd6]
- Updated dependencies [70970e4]
  - @schlessera/brain-scrape@0.45.0
  - @schlessera/brain-render-template@0.45.0
  - @schlessera/brain-common@0.45.0
  - @schlessera/brain-geo@0.45.0
  - @schlessera/brain-apify@0.45.0

## 0.44.0

### Minor Changes

- 603a754: Complete interactive share filing through session-bound authoritative receipts and verified original-file dispositions, with durable replay and recoverable cleanup.
- d2bb3b3: A hosted application (`brain_add`, `brain_update`, `brain_archive`, `write_file`, `edit_file`, `apply_staged_changes`) returns as soon as its Markdown is committed, instead of re-indexing the brain first (#2835). On a 2,000-note brain that wait was about 4 s per write. Breaking before 1.0, ruled on #2835: a successful result now reports `indexed: false` with the new `indexStatus: "pending"` while its index update is queued, and `indexed: true` only after an update completed. The Markdown write, its durability and its refusals are unchanged.

  The changed paths are batched and indexed in one targeted update, in the same isolated maintenance worker, at the next read that needs the index or at the end of the turn. Every such read waits for it: the brain's MCP tools, pi's `brain_search`, `brain_context`, `brain_read`, `brain_list` and `brain_graph`, the shell, `brain_add` planning, and the server's `/api/brain/search`, `/list`, `/stats`, `/briefing` and `/api/graph/*` routes. When the update fails, the read is refused with the committed paths and the error instead of returning stale results, `brain_add` refuses with `index_stale`, `/api/*` answers `503` with `code: "index_stale"`, and the paths stay queued for the next try. Activity records each outcome as a `brain_application_index` event after the application it follows.

  `BackendBridge` gains optional `awaitIndex(toolName)`, which the Claude and pi backends await before admitting every tool. `indexAll` in `@schlessera/brain/internal` accepts `paths` for a targeted run that leaves the index as a fresh build would. The standalone `brain add --json` keeps its synchronous `indexed`.

- 61c73e2: Add diagram SVG/PNG/PDF export, owned light/dark Markdown build pairs and fresh-source hygiene. Expose concrete GFM fence extraction and offline HTML artifact rendering helpers through the module API.
- 800d965: Keep the committed generated-text caches in their own `.brain-cache/` directory: `.context-cache.jsonl` becomes `.brain-cache/contexts.jsonl` and `.asset-cache.jsonl` becomes `.brain-cache/assets.jsonl`. Breaking before 1.0, ruled in #2692 (option B, delivered in #2725): the location of committed files changes. The line format and every CLI, MCP and HTTP shape are unchanged. An existing clone keeps every cached context and asset description: reads count the old root-level files, and the next index run (or `brain doctor --fix`, new check `legacy-caches`) moves every line into the new file and deletes the old one. The move is idempotent and keeps union-merged lines, and `brain sync` treats the old names as derived caches, so a merge with a clone that still writes them keeps both sides. The template ships the empty caches in `.brain-cache/` with `merge=union` for the new paths, and `brain doctor --fix` adds those lines to an existing brain. While a governance policy names provider folders, every governed writer retains `.brain-cache/` beside `.brain-index/`, a hosted or autonomous turn that masks any provider folder sees it as an empty read-only folder, and a turn allowed every provider folder sees the real caches. A root-level cache from an earlier release keeps its file mask on every turn under a provider rule. ui-server starts one index run at boot when such a file is present.
- bde209b: Keep the disposable search index in its own `.brain-index/` directory: `brain.db`, its SQLite sidecars and the embedding lock move from the brain root to `.brain-index/brain.db`. Breaking before 1.0, ruled in #1668 (option B): a direct SQL reader opens the new path. The schema and every CLI, MCP and HTTP shape are unchanged. An existing brain migrates by rebuilding, never by moving: the first writable command creates the directory and `brain index` fills it. The old root-level files are ignored; `brain doctor` reports them as `legacy-index` and `--fix` deletes them. ui-server now requires a content CLI of at least 0.44.0, deletes the old root-level index at boot and starts one index run. While a governance policy names provider folders, every governed writer retains `.brain-index/` like a provider folder, and publication refuses to remove or replace it.
- ff70ec1: Apply governance provider selectors to core embedding eligibility, reconcile forbidden vectors while keeping keyword content, and distinguish proven built-in Google transport identity from model and cost labels. Treat linked or unreadable source paths as unproven rather than allowing an unrestricted alias to authorize a request. Keep matching content local when an enrichment route is unknown and warn about affected turns losing Git history. This does not enable inference-worker routing or history isolation.
- 69151ca: The `brain` CLI's paid providers work again in governed and strict turn workers, through a metered host relay, and the worker still holds no provider key (#1673). On a host with managed native storage, each such turn gets a relay beside its egress proxy. Gemini embeddings, Gemini completions without video, Anthropic completions, and OpenAI and Gemini images send their native requests to it. The server adds the key, records each request's usage on the turn, counts it toward the turn, conversation and day budgets, and refuses the next request with `budget_exceeded` once a budget is blocked. Nothing is reserved, so requests already in flight can take a budget slightly past its stop. `brain search` uses its vectors again instead of falling back to keyword results. The relay refuses streamed requests, caps how many requests and request bytes it holds at once, and replaces any copy of the key in a response with `[redacted]`. `brain video watch` and the `jev` reranker are not relayed and still report `provider_unavailable`.

  A relayed Claude API-key turn no longer breaks `anthropic-haiku`. The CLI used to send the turn's inference placeholder and fail authentication; it now reaches the host's `ANTHROPIC_API_KEY` through the relay.

  Credentialed maintenance (search from the UI, cron jobs, module actions) on those hosts also runs without `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or the brain's `.env*`, and uses its own relay. A run started from a turn's tool is charged to that turn; any other run counts toward the UTC day. Keys the relay does not carry, such as `TYPESAFE_API_KEY`, stay as before. Hosts without managed native storage are unchanged, and worker-host status says so.

  The budget receipt's `coverage` now reads "Built-in inference and relayed brain CLI providers; other provider and tool spend is not metered". Receipts stored earlier keep the old text, and the schema accepts both. Gemini embeddings are priced at Google's list price per input modality. Image requests stay unpriced, and their reported tokens count toward the unpriced-token stops.

  **Migration:** the relay sends a key only to its own first-party origin. If you point a built-in provider at a custom endpoint (`GOOGLE_GEMINI_BASE_URL`, `GEMINI_BASE_URL`, `OPENAI_BASE_URL`), or use a custom `apiKeyEnv`, list that key and exact origin in the new `BRAIN_UI_CLI_PROVIDER_ORIGINS`, for example `GEMINI_API_KEY=https://gateway.ithaca.invalid`. Until you do, the relay refuses those requests. Keys must be in the server's environment; a key kept only in the brain's `.env` no longer reaches relayed maintenance. A governed turn with an `allowlist` egress policy needs the provider's host on that allowlist.

- 4931275: Add `brain storage inventory --json` for bounded, metadata-only content and approved local Git storage observations, with object deduplication, hierarchy pages, qualified filesystem capacity and explicit partial coverage. Existing corpus statistics retain their meaning.
- caae12d: Add the supported metadata-only `@schlessera/brain/storage` host reader, which never executes Git or repository configuration, and human-only bounded Storage inventory and reference inspection, with explicit store ownership, deduplicated object and capacity observations, partial coverage, configured backup roots, and backend-owned transcript metadata. This foundation does not register a Storage pane or execute cleanup.

  Provide bounded cached subtree projections and server-side search/sorting for
  Storage charts and equivalent lists, with separate object-union area and subtotal
  evidence so aliases do not inflate a chart.

- 918b34a: Enforce governance policy provider folders in hosted interactive and voice turns (#1668). No turn has a proven inference recipient yet, so a provider rule denies every turn: each `folder/**` root reads as an empty read-only directory, `.git` is hidden, and `.brain-index/` is a private, writable index the brain's own CLI builds before the turn from the masked view, so it never holds the masked documents. A provider rule that names a document type, a non-literal glob or a single path refuses turn admission by name instead of staying unenforced. `brain index` without `--embeddings` now runs where only `.brain-index/` is writable.
- caae12d: Add human-owner attachment review, journal-backed removal and version-checked Undo with durable per-item receipts. Originals are verified and retained before effects; changed, protected, ignored and uncovered files are refused. Interrupted requests never replay, replacements are never overwritten, and retention expiry removes the Undo offer. Add the bounded core primitives and protocol contracts used by this application boundary.

  Read-only attachment inspection exposes the same bounded current facts without consuming a durable operation identity; confirmation still requires a fresh review.

- c5d2755: Declare module content renderers with strict validation, collision detection, export linting and versioned metadata for render consumers.
- 8476426: Render configured module fences through trusted static entries using the print theme in CLI and API exports. Failed or unsafe entries retain their code with diagnostics. CLI markdown embeds contained local SVG images for offline PDF/PNG rendering.
- caae12d: Expose explicit owner-only Storage housekeeping with durable operation receipts,
  qualified before/after observations and bounded credential-free workers. Add
  non-destructive `brain storage pack --json`; retain scratch pins, inbox settlement,
  recovery evidence and existing retention policy across failures and cancellation.
- 79bab30: A strict, voice or autonomous turn now sees its own applications in the same turn (#2848). Its worker reads a turn data tree at `/tmp/brain-worker-data`: the documents as the turn started plus every change the turn's host applications committed, with a search index the server brings up to date before the next search. `brain` commands in either shell, Claude's `brain` MCP server and pi's brain tools, `read_file`, `grep`, `brain_read` and shell use it as their data root, while `brain.config.ts`, modules and module settings still load from the frozen view at the brain path. A peer's change made during the turn does not enter it. Admission copies the startup documents into the tree and seeds its index (about 0.1-0.4 s on 2,000 notes).

  Claude's `Read`, `Grep` and `Glob`, and shell commands that name the brain path, still see the turn-start bytes. A Claude `Read` of a file the turn changed is refused and names `mcp__brain__brain_read`, which reads the current version.

  A provider-restricted turn's own applications now reach its private search index too (#2846), and no masked document does: a change enters only if its path is outside the masked folders, neither its result nor its base declares a type the recipient may not see, and its base is what the turn could already see, never a peer's. Such a turn's `brain_add` plans on its own data tree and index, in a masked worker. The private index is now read-only to the agent: `brain index` and `brain` CLI captures inside a masked turn fail, and the server keeps it current instead.

  Core maps a worker's `BRAIN_WORKER_CONFIG_ROOT` back to its `BRAIN_WORKER_DATA_ROOT` during root discovery, and readers there retry `SQLITE_READONLY_RECOVERY` and `SQLITE_BUSY_RECOVERY` a bounded number of times. `@schlessera/brain/module` exports `configurationRoot(root)`; jobs scoring reads `settings/jobs.json` and its criteria document through it. `BackendBridge.awaitIndex` takes the tool's input as an optional second argument.

- d5692af: Validate render input containment and existence before refusing writes to a read-only brain. Help now states the input boundary and stdin option; read-only scratch diagnostics point to the sandbox note for the reason rather than guessing it. Existing refusal codes, envelopes, tools and exit codes remain unchanged.
- 1faf79c: Governed and strict turn workers no longer receive the `brain` CLI's provider keys (#1666). A worker keeps only its own inference credential where the host does not relay it, plus any name an operator admits through `BRAIN_UI_SUBPROCESS_ENV_EXTRA`. `GEMINI_API_KEY`, `OPENAI_API_KEY`, `TYPESAFE_API_KEY` and the other provider credentials stay on the host. The brain's `.env*` files were already unreadable in these workers, and now there is a test for that.

  A `brain` command that needs a withheld key names the provider and the key, and falls back where it can. `brain search` returns keyword results, `brain index --embeddings` builds a keyword index, and an enabled `jev` reranker keeps lifecycle order. `brain process`, `brain image` and `brain video watch` refuse, because the built-in providers' own missing-key errors name a withheld key too. Each notice ends in a `[provider_unavailable …]` token. The worker learns which keys it lacks from the new `BRAIN_WITHHELD_KEYS` variable, which holds names only. The server records each token in a tool's result as a `provider_unavailable` governance event, at most 20 per turn. The capabilities note now says that secrets are hidden and names the keys a worker keeps.

  To keep the old behaviour for a key until the metered relays land (#1673), admit it explicitly with `BRAIN_UI_SUBPROCESS_ENV_EXTRA`. Outside a worker, a brain without keys behaves as before.

### Patch Changes

- c69d04e: Refuse excessive Markdown container prefixes before sync merge tokenization, preserving the existing unresolved nesting reason and avoiding quadratic work on deeply nested blockquotes.
- 04a6595: Refuse unsupported frontmatter languages before parser engine dispatch in data-only governance, skills, schedules and content workflows. Preserve supported YAML, jobs' legacy JSON scoring input, policy last-valid fallback, approval checks, cache independence and travel's custom YAML date parser.
- dc5d3c7: Review and clean up managed reference worktrees. Release and expiry remove a worktree only when a fresh assessment shows no holder and no work. Retained unfinished work, worktrees whose holder or work cannot be established, and failed removals become host-only hygiene findings: they reuse core's finding IDs and fingerprints and join the human-started review, but never enter `context/hygiene/` or `brain hygiene list`. A private worktree's card names no repository, commit or path. The owner reviews a delegated agent's worktrees; dismissing or snoozing never removes one. A confirmed `delete-worktree` repair is revalidated immediately before it deletes, so a renewal, edit, worker start, replaced root or revoked reviewer refuses it, and capacity is credited only when the pool reports the worktree reclaimed.
- Updated dependencies [04a6595]
- Updated dependencies [800d965]
- Updated dependencies [3fb5199]
- Updated dependencies [bde209b]
- Updated dependencies [ff70ec1]
- Updated dependencies [69151ca]
- Updated dependencies [066107c]
- Updated dependencies [8476426]
- Updated dependencies [1faf79c]
  - @schlessera/brain-common@0.44.0
  - @schlessera/brain-geo@0.44.0
  - @schlessera/brain-render-template@0.44.0

## 0.43.1

### Patch Changes

- @schlessera/brain-render-template@0.43.1
- @schlessera/brain-geo@0.43.1
- @schlessera/brain-common@0.43.1

## 0.43.0

### Patch Changes

- @schlessera/brain-render-template@0.43.0
- @schlessera/brain-geo@0.43.0
- @schlessera/brain-common@0.43.0

## 0.42.1

### Patch Changes

- @schlessera/brain-render-template@0.42.1
- @schlessera/brain-geo@0.42.1
- @schlessera/brain-common@0.42.1

## 0.42.0

### Minor Changes

- 5876df6: Restore direct writes for ordinary hosted turns with the governed profile while keeping policy and runtime configuration protected. Strict remains opt-in and autonomous workers retain their restricted permissions. Snapshot consumers run configuration from immutable startup views, with validated maintenance output publication and separate persistent write areas. Report the profile, protected paths and shared-uid limits in host status and the agent context; reconcile and incrementally index governed turns on completion.

  Bound immutable inputs and publication copies in a separate admitted 256 MiB output-staging tmpfs by default, with validated host overrides, Retry on busy admission and ENOSPC on overflow. Capture file-browser ignore bytes without copying unrelated repository data.

  Require the operational database and private server state outside the brain for every hosted profile. Refuse invalid layouts at boot with named migration guidance and matching status diagnostics, preserving the worker masks. Hosts must install util-linux nsenter and allow setns in the namespace seccomp profile for bounded staging.

  Revalidate complete startup inputs, retain native-write path locks through staged publication, preserve peer-created output names, and handle publication refusals without unhandled worker lifecycle rejections.

  Refuse database, WAL/SHM and private-state aliases exposed inside the brain by hardlinks or bind mounts, including new database paths beneath mounted state parents. Preserve valid outside-only aliases and mask resolved database, token and quarantine targets.

  Release staging and writer-gate admission even when private output modes prevent publication. Finalize directory permissions after children, rechecking held/visible identity and temporary mode while retaining peer updates and processing remaining directories after an error. Keep host Git transport free of brain mounts; local sync uses frozen inputs and validated output publication.

  Preserve private turn-temp capacity for in-memory hosts, reject private-state descendant inode aliases, and retain publication parent handles so peer permission changes do not strand unaffected child modes.

- 185803c: Read a strict, versioned governance policy as host data, with a read-only
  `brain policy check --json` command, content-index exclusion, last-valid
  fallback, immutable per-turn identity and interactive/voice profile and
  protected-path selection. Autonomous authority and sibling enforcement remain
  unchanged. Approved budget and scope defaults resolve without enforcing them.
  Authoritative agent Markdown and submitted PNG applications share admitted
  protection, including planned destinations and protected scratch retention.

  The CLI and server share the data-only policy reader through the internal common
  package, preserving server imports and declarations without the optional core peer.

- 703a922: Preserve scratch files linked from retained conversations across age and size pruning, backfill session pins, and report pinned overage or unavailable pin data. The server requires CLI 0.42.0 for the additive scratch pin input.
- b8862b3: Give hosted agent turns verified persistent scratch and workspace areas (#1626), now integrated with the 0.42.0 profiles. Governed is the interactive/voice default: ordinary brain files are writable except protected paths, and scratch/workspaces use their canonical destinations. Strict keeps an immutable read-only execution view and writes private copies at `/tmp/brain-worker-areas/scratch` and `/tmp/brain-worker-areas/workspaces`, with validated publication after exit; links use the canonical brain destinations. Scratch is created when missing and refused when redirected by a symlink or not gitignored; an existing workspace remains unavailable when its boundary cannot be verified.

  There is no agent HOME overlay. Host home is read-only and may be masked by the resolved profile; fresh XDG directories live in size-limited turn temp. The generated note states the actual profile, writable paths and output-link rules. CLI read-only refusals name the scratch route, and scratch serving/pruning uses descriptor-safe operations on Linux. Autonomous turns retain their restricted envelope.

### Patch Changes

- 3b408f8: Require brain CLI 0.42.0 or newer before startup. Hygiene review introduced the 0.41.0 prerequisite; this release's additive scratch pin input raises the effective floor to 0.42.0 so every server-invoked command and flag is available. Update the content repository's `@schlessera/brain` pin and lockfile with the server before deploying.
- 999dbe6: Use the target repository's installed core skills during sync and diagnose foreign core skill links.
- 46056f6: Count and remove scratch files with invalid UTF-8 names during age, size and explicit cleanup. Preserve raw filename bytes through safe directory-descriptor operations and keep existing lossy string paths in reports.
- 1283ca4: The note a hosted agent reads before its turn is shorter and states its rules directly (#1654). It opens with the turn's profile (`strict`: the brain is read-only, change it through `write_file`, `edit_file` and the curated tools), lists turn temp, the persistent areas and the brain, and ends with the link rule: anything the reader should open goes in `.brain/scratch/` and is linked from there. Each area is named by the path the worker was actually given. Both backends inject the same text. When a `brain` CLI write hits the read-only brain, the refusal now repeats the note's rule word for word; the `read_only_brain` code and its `tool` field are unchanged.
- 7a10cdf: Read Linux mount parent topology when checking whether the brain is read-only, so a writable mount over a read-only mount can run CLI writes and hidden descendant mounts cannot override the visible boundary.
- 4914236: A write into the scratch area no longer deletes its own output when files linked from retained conversations already exceed the 1 GB cap. `brain render`, `brain geo map`, `brain okf export`, `brain image` and the chat UI's scratch mask now protect the files they just wrote during the prune that follows, so a successful report always names files that exist. Later prunes treat that output like any other unlinked file; the seven-day and 1 GB defaults are unchanged and pinned overage is still reported.
- Updated dependencies [52cbd1d]
- Updated dependencies [8b4fbdc]
- Updated dependencies [f5433b3]
- Updated dependencies [185803c]
- Updated dependencies [1283ca4]
  - @schlessera/brain-common@0.42.0
  - @schlessera/brain-render-template@0.42.0
  - @schlessera/brain-geo@0.42.0

## 0.41.0

### Minor Changes

- 8e5c9e8: `brain hygiene reconcile` now also runs `brain validate`'s corpus checks and joins reports of the same problem into one finding: a broken wiki-link that validation and audit both report is one entry, listing both sources. Each finding carries its sources, severity and an evidence fingerprint that covers only the fields relevant to its category, so an unrelated edit does not change it. New `brain hygiene dismiss <id> --expect-fingerprint <fp>` and `brain hygiene snooze <id> --until <date|date-time> --expect-fingerprint <fp>` record durable dispositions in `context/hygiene/` (a new `dismissed.md`). A disposition holds until the finding's evidence changes, or for a snooze until it comes due; a stale fingerprint is refused and nothing is written. `reconcile` and `list` JSON gain the new fields additively, and `brain validate`'s output and exit status are unchanged. The first reconcile after upgrading adds `Sources` and `Fingerprint` lines to open entries, a `Dismissed` count to `_index.md`, and creates `dismissed.md`.
- b0815ec: **Breaking (pre-1.0, ruled on #1053):** narrow the public surfaces that were public only because a public declaration reached them, and move the names whose classification was uncertain.

  - `@schlessera/brain-ui-server`: `WsHost` keeps its configuration fields, `registry` and `close()`. Its connection, client-set, catalog, turn, activity, inbox, draft, label and classification members are `@internal`, as are the matching `WsHostOptions` fields. `SessionCatalog` and `createSessionCatalog` move to `@schlessera/brain-ui-server/internal`; a custom session catalog is no longer supported, so build the host with `createApp`.
  - `@schlessera/brain-ui-react`: `useChatStore`, `useFileStore`, `useShareStore`, `useUIStore` and `useVoiceStore` are typed as `ShellStoreHook<View>` over the new `ChatShellState`, `FileShellState`, `ShareShellState`, `UIShellState` and `VoiceShellState`, which hold the fields a shell reads and calls. The selector form and the `getState()`/`subscribe()` statics remain; `setState` is no longer typed. `activeChat`, `anyStreaming` and `hasPendingShare` take the views. `ShareIntakeState` is no longer exported, the full store state types leave the public surface, and `BrainUiRoot.stores` is `@internal`.
  - Moved to `/internal`, with no compatibility promise: `collectStats` and `CollectStatsOptions` (`@schlessera/brain/internal`); `MAX_ROUTE_BYTES` (the new `@schlessera/brain-geo/internal`); `applyExportLinkPolicy` and `protectExportLinkDestinations` (`@schlessera/brain-render-template/internal`); `TOKENS`, `LIGHT_TOKENS`, `canvas` and `TokenName` (`@schlessera/brain-ui-kit/internal`); the SDK's bridge-tool handlers (`handleAskUser`, `handleAskUserForm`, `handleAskUserList`, `handleAskUserRank`, `handleGetCurrentLocation`, `handleQueryActivity`, `handleRequestImageMask`, `handleShowBlock`, with `ImageMaskHandlerOptions` and `LocationHandlerOptions`), `wrapCommand` and `execWrapperSpawnOptions` (`@schlessera/brain-ui-sdk/internal`); `describeRetry`, `canonicalModelId` and `resolveThinkingLevel`, from every SDK entry (`/internal` and `/internal/client`); `createToolRendererRegistry`, `pruneStoredShares`, `ShareTargetError`, `isShareTargetRequest` and `handleShareTargetRequest` (`@schlessera/brain-ui-sdk/internal/client`). `registerShareTarget` and `readShareLaunchParams` stay on `/share-target`.
  - Kept and documented: `repoRelativePathSchema` (module config schemas), `MEASURED_RUNTIME` and `runScrape`.

  The migration list is in `docs/decisions/public-export-boundary.md`.

- 6cb61cb: **Breaking (#1351):** `brain list --limit` and `brain_list`'s `limit` now share one rule: a whole number from 1 to 100, defaulting to 20. A value outside it is refused, never clamped or partially read.

  - **CLI, before:** `--limit` went through `parseInt`, so `10abc` listed 10, `1.5` listed 1, `abc` passed `NaN` to the query, and any value above 100 was honoured. **After:** the whole argument must be an integer literal in 1–100. `abc`, `10abc`, `1.5`, `0`, `-1`, `101` and a `--limit` with no value are usage errors (exit 1, message on stderr, nothing on stdout) in human and JSON modes, and no query runs. Omitting `--limit` still lists 20.
  - **MCP, before:** `limit` was a plain `number` that the server clamped into 1–100, so `0` listed 1 and `500` listed 100. **After:** the input schema is `{ "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }`, and a fraction, `0`, a negative or a value over 100 is rejected as invalid input (a tool result with `isError: true`, as for any schema violation).

  Successful results keep their shapes. A caller that asked for more than 100 now gets an error instead of the larger list; pass at most 100 and narrow with filters.

- a4120ed: Add `@schlessera/brain/module`, the supported entry for module authors (`@experimental` until 1.0). It carries the path-containment and atomic-write helpers (`safeResolve`, `resolveWritable`, `writeFileSafely`, `WriteRefusedError`), the scratch helpers, frontmatter splitting and generated regions, `buildTaxonomy`, `getMarkdownFiles`, `runRegistry`, and completion-provider resolution (`resolveCompletionProvider`, `geminiCompletions`, `GEMINI_FLASH_MODEL`). `CommandContext` gains an optional `completions`, the brain's `completions` config block, so a module command honours the configured provider. The first-party modules now use this entry instead of `@schlessera/brain/internal`, so a module published outside this repository can do everything they do. `GEMINI_FLASH_MODEL` is now typed `string` rather than its literal value.
- 08663e0: Make `brain audit --fix` deterministic with no completion-provider call. Repairability comes only from the available registry capability, with additive optional `repair` metadata in the JSON results. The command applies nothing and never emits replacement `fix` text.
- 825cd04: Breaking (pre-1.0, ruled on #343 question 1): package entry points now export only the supported API. Names that only brain-kit's own packages used moved to `/internal` entry points, which have no compatibility guarantee and need the same lockstep version: `@schlessera/brain/internal` (path-safety, scratch, generated-region, taxonomy, context and write helpers, in addition to the existing native-handle helpers), and the new `@schlessera/brain-scrape/internal`, `@schlessera/brain-render-template/internal`, `@schlessera/brain-ui-kit/internal`, `@schlessera/brain-ui-server/internal` and `@schlessera/brain-ui-sdk/internal/client`; `@schlessera/brain-ui-sdk/internal` and `@schlessera/brain-backend-pi/internal` gain entries. Other incidental exports were removed: core's database, indexing, ingestion, search, archive, audit, validation, skills-discovery and config-loading functions (use `@schlessera/brain/queries` for content-index reads), the modules' ledger, scoring, routing and database helpers, pi's runtime building blocks, Claude's model-discovery helpers, ui-sdk's per-kind block schemas, tone tables, classification and web-search internals, ui-server's route, cron, staging and keyterm helpers, ui-react's URL helpers and default-root singletons, and the link-policy duplicates on the ui-kit root (use `@schlessera/brain-ui-kit/links`). Every removed or moved name, with its migration path, is listed in `docs/decisions/public-export-boundary.md`. The supported surface includes every type reachable through a public signature; from 1.0, breaking it needs a major version.
- e12287d: Breaking: module hygiene checks no longer receive a raw `ctx.db` connection to `brain.db`. `HygieneContext` is now `{ queries, root, config }`, where `queries` is a frozen `ContentIndexQueries` object core binds to the brain root: the nine `@schlessera/brain/queries` operations, called with the same options minus `brainPath`. A check that read SQL must call the matching query and throw on `ok: false`; the audit reports that as a failed `module-hygiene` check. The jobs `jobs-stage` check now uses `findIndexDocuments`, with the same selection, and fails visibly when the index is missing or incompatible instead of reading SQL.
- 651718a: Expose every available repair handler and its typed input schema on the selected `hygiene next --json` finding.
- d57dc62: Add `brain hygiene next --json` to select one eligible canonical finding by published severity, explicit urgency, age and identity mappings, with a priority reason and deferred counts. Invalid configuration returns a structured blocker before indexing or hygiene writes.
- e632b50: Add explicit human-started hygiene finding refresh. Refresh replaces an obsolete
  Action with current CLI evidence and previews, retains a superseded receipt,
  and refuses old confirmations without changing Markdown or review position.
  The CLI supports read-only targeted `hygiene next --finding <id> --dry-run`.
- ae61e82: BREAKING: correct public `SearchResult.tags` to `string | null` and optional
  `RerankCandidate.tags` to `string | null`, matching existing untagged results.
  TypeScript clients and external rerankers must handle null (for local text,
  use `tags ?? ""`). CLI/MCP/HTTP values, reranker inputs, built-in provider
  requests and rankings stay unchanged. Correct the server's private list mirror
  to the existing nullable/string fields, without an invented created field.
- d4eff9f: Add bounded hygiene repair previews, confirmed broken-link and required-field fixes, explicit Undo, manual recheck and configuration-blocker recheck.
- a26209c: Store and inspect scheduled tasks on a UI host without running them. The new
  `brain schedule add|list|cancel|due` commands talk only to the authenticated
  host, and six protected `/api/schedules` routes back them: a proposal, a
  verified operator approval, then publication of a Markdown definition under
  `context/scheduled-tasks/` with its approved snapshot kept in the operational
  ledger. Edited, missing or symlinked definitions quarantine the task; cancel is
  idempotent and retires the file; `due` is read-only. Every task reports
  `dispatch_disabled` until the Queue runtime ships. Proposals need the new
  `BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS` setting, `context/scheduled-tasks` is
  excluded from indexing by default, and restore pauses restored schedules.
- 7719bca: Reopen scheduled tasks that a restore or an unknown effect paused. The new
  `brain schedule reconcile <id> --key KEY` command and the protected
  `POST /api/schedules/:id/reconcile` route record a verified operator decision,
  checked against the approved definition bytes, the approved execution policy
  and a usable creator. Reopening never replays an unknown occurrence, and a
  restore now also ends lost attempts as `unknown` and drops their Queue work.
  The UI server also gains the private occurrence admission boundary the Queue
  runtime will drive (one admission per due instant, three operations and a
  ten-minute deadline per attempt, crash recovery). Nothing wires it into the
  running app yet, so tasks still report `dispatch_disabled`.
- 83585eb: Route hosted capture, update, archive and permitted Markdown edits through a bounded server-owned application boundary with current authority, policy/alias denial and exact base hashes. Add hosted structured tools, preserve voice capabilities and archive confirmation, and explain CLI refusals in read-only workers.
- d641a7d: Add an opt-in Gemini video module with timestamped watch answers, clip windows,
  privacy disclosure and bounded upload/use/delete cleanup. Extend completion
  parts with video, optional video capability and request cancellation; existing
  custom providers without video capability remain valid and refuse video.

  Raise the optional Gemini SDK minimum to 2.24.0 so every supported installation
  has the client-level fetch option needed to cancel binary uploads.

### Patch Changes

- 62cf4d6: `brain doctor` now decides whether the index is stale with the same check the MCP read tools use for their staleness warning, so both always report the same count. The core MCP tools run on shared operations under the hood; their names, inputs, descriptions and results do not change.
- a8f884f: The CLI, the MCP server and `brain doctor` now decide whether an embedding or
  completion provider is usable in one place, from the key variable each built-in
  declares. `brain doctor` no longer asks for `GEMINI_API_KEY` when the embedding
  provider is a custom value, and an unknown built-in embedding name is reported
  whether or not `GEMINI_API_KEY` is set.
- 20557bf: Document writes no longer truncate a document when they fail. `brain_update`, capture (append and create), archive, `brain import --stamp`, `brain sync`'s merges and `updated` bumps, `brain tags --apply` and hygiene reconcile now all write through one writer: the new bytes go to a temporary sibling and are renamed over the document only when complete, so a full disk or a crash leaves the old document whole and no partial temporary file behind. A replaced document keeps its exact mode, and an archived project moved to `projects/archive/` keeps its source's mode without the umask narrowing it. These writes no longer follow a symlink at the document's own name: `brain import --stamp` and `brain tags --apply` report such a file as failed, and a sync merge reports it unresolved.
- b81ff20: Internal: a browser-safe `@schlessera/brain/internal/graph` entry shares core's
  graph metrics, layout and community labels with the project website's demo. It
  is first-party and lockstep, with no compatibility guarantee.
- 1caadca: Add `@schlessera/brain-common`, an internal-only package with no compatibility promise. Its `./internal/env` entry holds the environment descriptor core and `./internal/frontmatter` holds the cache-free `parseFrontmatter`. The packages that carried byte-identical copies of these files now depend on it instead. Environment and frontmatter parsing behave exactly as before, and every public export is unchanged. module-finance, module-jobs, module-travel and ui-server no longer depend on `gray-matter` directly.
- 2edf82b: Return no canonical path for unset inherited names instead of throwing. Preserve explicitly configured keys, disabled entries and normalized paths.
- 2907722: Explicitly select default permissions for the core Claude CLI runner while retaining its tool allowlist and subscription/settings restrictions.
- 1a943d8: Document completion fallback credential names and existing inherited/filtered
  environment transport families in package metadata and generated READMEs.
  Descriptor types, public exports, runtime reads and forwarding policies are unchanged.
- 1de5e19: Report distinct high-precision keyed fact values without rounding, while preserving supported numeric spelling equivalence.
- dbea4f5: Resolve hygiene index-table wiki links with the indexer's targets, including frontmatter aliases and configured directory anchors. Preserve ambiguous and unresolved links instead of selecting an unrelated first basename.
- a95a924: Validate taxonomy membership, classifier hints and module ownership against configured own entries.
- 8cb13a6: Group root GEMINI.md as configuration and leave conflicts in exact GEMINI.md instruction filenames at every depth for judgment, preserving their text and Git index stages. Nested content membership, ordinary notes and clean Git line merges are unchanged.
- 2a7de32: Preserve leading dots in bare and inline-code chat links to scratch files and
  directories, and document preview/download through direct links while scratch
  remains hidden from normal file-tree browsing.
- 9072d22: Correct the add skill's smart-mode guidance to describe delegation to the configured agent runner and its authentication, and clarify that smart mode does not forward explicit type, title or tag flags. Explain ordinary capture's content-title matching for appends. Command behavior is unchanged.
- b300bb3: Repair packaged documentation links to the integration contract's authoritative surface files. Runtime behavior is unchanged.
- Updated dependencies [b0815ec]
- Updated dependencies [1caadca]
- Updated dependencies [825cd04]
  - @schlessera/brain-geo@0.41.0
  - @schlessera/brain-render-template@0.41.0
  - @schlessera/brain-common@0.41.0

## 0.40.0

### Minor Changes

- b1b83cd: Report deterministic recorded coverage, broken-link and orphan trend verdicts
  through stats, maintain, briefing and the PWA, with comparison evidence and
  explicit insufficient, stale and incomparable states.
- e977423: **Breaking (pre-1.0, ruled on #394):** `brain audit` reports TODO and VERIFY markers as one finding per document and kind instead of one per marker, and a `verify` finding is `info` instead of `warning`. Each carries `count` (the markers of that kind in the document) and `examples` (the first three, in source order). A document with both kinds has two findings. A consumer that counted `todo` or `verify` issues to count markers should sum `count`; one that treated `verify` as must-fix should read it as informational. `brain hygiene` keys `todo` and `verify` entries on the document, so an existing log resolves its per-marker entries once and opens one entry per document and kind.

  Additive:

  - The optional frontmatter `verification: unverified` declares a whole document unverified: exactly one `verify` finding, inline markers or not. There is no `verified` value, and a document without the field is not thereby verified. `brain validate` warns on any other value.
  - A `broken-link` warning for each wiki-link that resolves to nothing, resolved exactly as `brain validate` resolves it (paths, basenames, directory anchors, `#heading`, `|label`, aliases) and worded the same, with the target in `target`.
  - `brain audit --json` gains `mustFix` (errors plus warnings) and `informational` (infos). `brain maintain`'s audit step appends `; <n> must-fix, <n> informational` to its counts.

  **Schema 15.** `brain.db` gains the nullable `documents.verification` column; the next `brain index` fills it.

- fe5c751: Add the supported `@schlessera/brain/queries` entry for graph modes, link walks,
  voice vocabulary, bounded listing and complete hygiene metadata selection. Each
  operation reads a validated read-only snapshot and returns detached results or
  safe typed errors. Existing CLI/MCP behavior and SQL guarantees remain unchanged.
- c926d42: Skip dormant modules when registering MCP tools at server startup, without importing their tool definitions. Keep declared tools visible in module listings and preserve the registered tool set until the running server restarts.
- f19da8b: Add authenticated `brain queue add` intake with explicit replay keys and scoped
  principal-cookie transport. Shares now create durable untrusted triage work,
  deduplicate normalized content, preserve server-owned provenance, and reconcile
  failed staging/database writes. Queueing does not file content or enable
  autonomous execution.
- 22ed27c: Breaking: configuration loading now rejects `exclude.files` entries ending in `/`; replace `files: ["drafts/"]` with `dirs: ["drafts"]` to exclude the directory. Directory checks ignore exact-file rules, keeping stats consistent with indexing and preventing OKF output from remaining indexable.
- c8e81ad: Add module dormancy, context estimates and source-preserving CLI toggles with explicit instruction ownership and legacy migration checks.
- a39b7bc: Let modules contribute namespaced MCP tools with typed contexts, strict input
  and output schemas, and startup validation that isolates a module's definition
  failures while keeping core and other modules available.
- 4503591: Add schema-driven module Settings with per-module JSON overrides, validated revision-guarded saves, explicit source-preserving migrations and separate lifecycle/actions. Jobs exposes its complete scoring format, adapter choices and execution settings, preserving legacy scoring representation during migration and edits.
- fb992c8: List declared canonical module MCP tool names in `brain module list --json`,
  validate tool definitions and author documentation in `brain module lint`,
  and guide module authors through shared CLI/MCP operations.
- 2898ef1: BREAKING: `Enrichment.describeAsset` now returns `Promise<string | null>`.
  No vision capability or empty/whitespace completion output returns `null`
  instead of an asset title; callers must handle `null`, and custom enrichment
  implementations should return it when no description was produced. The shipped
  completion contract suite now asserts these results and zero calls for no vision.

  Undescribed images and PDFs keep searchable placeholders, stay out of description
  caches and embeddings, and retry on later indexing runs without file changes.
  Real non-empty descriptions may equal the title. Historical cache strings remain
  untouched; regenerate a known bad entry with `brain index --forget-cache <path>`
  followed by `brain index --embeddings` to reset both sidecar and database state.

- 2480efe: Move pi graph and listing reads to supported core query results with safe index errors, and route remaining native-handle helpers through the unsupported core internal entry.
- d981938: BREAKING: model search reranking now requires `reranker.enabled: true` in canonical brain config. Omitted or false keeps judgment off even with credentials, a custom provider, `--rerank jev` or `BRAIN_RERANK_MODE=jev`. Add the boolean to retain former credential-triggered ordering; turning it off preserves provider settings. Direct `hybridSearch` injection also requires `rerankerEnabled: true`. Explicit disabled model requests warn and use local heuristic results, while eval refuses to score flag/environment fallback. Dry-run previews remain available while disabled or keyless and send nothing.
- ac34a83: Sync pulls rebase unpublished local commits by default, falling back to merge after aborting any stopped attempt; set `sync.pull: "merge"` for merge-only history.
- 67c7403: Add the shared geo library with explicit GPX recovery and unit-bearing track summaries, normalized-track recovery and directional proximity measurements while retaining strict travel parsing and measurements.

  Add configured Nominatim geocoding with qualified candidates, explicit service failures, disk cache/source age and shared operator admission across CLI/server processes.

  Add configured prepared-dataset routing and explicit eligible FOSSGIS fallback, with honest source/transfer/cache metadata and nullable provider estimates.

  Add bounded Overpass POI queries near points or along retained track sections, mapped opening-hours unknowns, ordered fallback and persistent admission refusal handling.

  Share the existing SDK coastline/land/road geometry through geo, keeping compatibility exports/result-or-empty behavior while adding canonical configuration, cached layer sources and shared admission.

  Route SDK reverse geocoding through the shared client while retaining its nullable address result. Public Nominatim now requires explicit informed eligibility; the location tool keeps raw coordinates when eligibility is absent. Both first-party backends expose the opt-in setting.

  Add canonical geo configuration to brain config and the UI server adapter, preserving legacy endpoint/privacy switches and keeping disposable response caches separate from permanent geometry caches and global operator admission.

  Add deterministic vector static PNG maps with bundled fonts, preserved track gaps, numbered stops, complete legends and source/attribution evidence. Wide or unavailable backgrounds yield plain maps; unsupported projection, glyphs or image budgets retain complete text without changing source geometry.

  Add brain geo geocode, route, poi, track and map with one-document JSON contracts and qualified human output. Commands share canonical service configuration and cache/admission, retain original track evidence and protect local map writes through brain/scratch containment.

- 878e6cf: Record `brain stats` over time (#581). `brain maintain` gains a `stats` step, run after the index and audit, that keeps the day's figures as one line of `.stats-history.jsonl` at the brain root: the counts, the health figures and the size totals, one snapshot per UTC day (a second run the same day replaces it), every day for 90 days and then one per week. The file is committed with the brain, so `brain index --force` and a fresh clone keep it; nothing indexes, validates or audits it. `brain stats --record` records on demand, and `brain stats --history [--since YYYY-MM-DD] [--json]` reads the snapshots back oldest first, one array per field, with `null` where a snapshot has no figure. `brain stats --json` is unchanged.

  `GET /api/brain/stats/history` passes the history through, and the PWA's /stats answer draws trend charts for documents, orphans, stale documents, embedding coverage and the broken-link rate once two snapshots exist, and nothing with fewer.

- e977423: **Breaking:** `brain sync` with no verb now prints one JSON result in machine mode (`--json`, or stdout not a TTY), where it used to print its text report whatever the output mode (#290). The result is `{ run, agent }`: `run` is the envelope `brain sync run --json` prints, report included, and `agent` says whether the `/sync` agent was invoked — `{ invoked: false, reason: "not-needed" | "no-runner" }`, or `{ invoked: true, runner, outcome, runtime, text, error? }`, where `runtime` is what that run reported about itself (`{ name, version }`, `version` null when it gave none) and null when it reported nothing. The built-in `claude` runner reports the Claude Code version from the session's `init` event; nothing is ever probed. Human mode (`--human`, or a terminal) is unchanged, and so are the exit codes and when the agent is called. A machine-mode agent failure prints the result as well as its error, and still exits `2`. Migration: a caller that read bare `brain sync` stdout as text passes `--human`, or reads `run.report` and `agent.text` from the result.

  `AgentRunner.run` and `runStreaming` accept an optional `onRuntime` callback, which a runner calls with what executed the run (experimental seam; runners that do not call it keep working).

  The server's sync paths ask for the result and record it on their own run's root span with the attributes chat's `runtime_observed` writes (`brain.runtime.name`/`version`), plus `brain.sync.agent`: the in-process scheduler now writes a root span for each of its runs, and the container cron wrapper reads the result of the base `sync` job only — the crontab line becomes `sh -c 'brain sync --json && brain index >&2'`, and the log still gets the readable report. `/api/status` adds `runtime.sync`: the latest sync run's own invocation state and runtime, and the last run that observed a version, with its run id and times. The UI's manual sync passes `--human`.

- 502d6d9: Add standalone travel with canonical journey, day-trip and place formats and a lossless configuration migration.

  Pre-1.0 break: speaking stops contributing travel taxonomy and plan-travel. Install and enable the matching travel module, migrate travelParty with `brain travel migrate`, then restart and sync skills; existing document paths, types and links are preserved.

- fa6a62c: Add optional `embed: false` type policies that retain keyword search, links and
  audit while skipping chunk contexts and Markdown/image/PDF vectors. Ordinary
  indexing removes existing vectors after a type opts out, even for unchanged
  files; opting back in takes effect on the next embedding-enabled index.

  Change nullable `health.embedding_coverage` to count only eligible chunks and
  their vectors. Total chunk/vector inventory fields keep their meaning, and
  zero eligible chunks remain unmeasured. This is an approved pre-1.0 semantic
  contract change: consumers should use the supplied ratio rather than divide
  the total counters. CLI and chat stats wording now names eligible chunks.

### Patch Changes

- 113fa0a: Show the current audit must-fix count in briefing, including module findings and excluding informational markers, even without hygiene logs.
- 6b311b2: Finish CLI stdout and stderr writes before exiting so large piped responses remain complete, while unrelated provider sockets and timers cannot delay a finished command.
- eac3e7a: Correct the brain_context tool description to explain existing source-section expansion, per-hit limits and snippet fallback within the estimated token budget.
- 5df68f6: Resolve same-document heading wiki-links so index, validate, stats and audit no longer report them as broken.
- 9c830e4: Frontmatter parsing no longer goes through gray-matter's process-wide cache. Two byte-identical documents parsed in one process now get independent data, so changing one can no longer change what is read for the other. Broken frontmatter is reported as invalid on every parse, not only the first; before, a second parse of the same bytes in a long-lived process read as an empty success. The cache also kept every distinct document string in memory for the life of the process, and that is gone. Frontmatter semantics and formatting are unchanged.
- 36ad7da: Give Gemini the installed brain agent contract in GEMINI.md during skills sync,
  replacing the redundant legacy Skills index. Preserve all text outside managed
  blocks, refuse ambiguous markers, and refresh the contract after package upgrades
  without rewriting unchanged files.
- 523ffa8: Exclude root GEMINI.md instructions from content indexing and validation by default.
- 619ee2b: Use the Odysseus world consistently in fixture corpora, package guidance and examples.
- a4cc575: Preserve concurrently created destinations when file replacement is disabled.
- 56a9005: Preserve arriving scratch destinations when replacement is disabled.
- a5e1ecf: Reject unknown and retired job boards before execution or settings writes; honor explicit empty selections and retain settings diagnostics during CLI dispatch.
- 17146c4: Keep heading text visible when exporting bare same-document wiki-links to OKF, while preserving explicit labels and heading fragments.
- Updated dependencies [67c7403]
- Updated dependencies [3f0870d]
- Updated dependencies [4c1a424]
  - @schlessera/brain-geo@0.40.0
  - @schlessera/brain-render-template@0.40.0

## 0.39.0

### Minor Changes

- 0c19962: `brain sync` runs without an agent. The new `brain sync run` does the whole sync the `/sync` skill used to walk an agent through: it reconciles stash entries, ignores artifacts and unmistakable secrets (`.env`, `.env.*`, `*.key`, `*.pem`) in one `.gitignore` commit, bumps `updated` on edited notes, commits tracked changes grouped by domain with templated messages, pulls, merges conflicted notes by rule, pushes (re-pulling up to three times when the push is rejected), and reindexes. It reports `complete` (exit 0), `failed` (exit 1) or `needs-judgment` (exit 3: a conflict no rule merges, left in progress with nothing pushed, or a file holding conflict markers, never committed), with a terse report. Files it cannot classify, names that only look like secrets, and media are listed as leftovers, never committed. Bare `brain sync` now runs `run`, prints its report, and hands over to the coding agent only for what needs one: a conflict, a file it could not classify, or media to approve when a terminal is attached.

  New verbs, each usable on its own: `assess --fix`, `commit` (with `--plan` to print the plan and `--plan-file` to apply an edited one), `stash [--dry-run]`, `resolve` and `conclude`. `pull` now finishes a merge, squash or conflicted stash pop an earlier sync left pending before it pulls, and `synced`, `fast-forwarded` and `merged` now guarantee that HEAD contains `origin/main` (#328). A rebase, cherry-pick, revert or am in progress is reported as `merge-failed` with a `reason`, never finished.

  Conflicted notes are merged by a strategy chosen from the file: `synthesize`, `table-union`, `timeline-append`, `keep-both`, `latest-wins-additive`, with code left to the agent. The merged text is always made of blocks one side wrote. A type can choose its strategy with the new `taxonomy.types.<name>.mergeStrategy`; the core types `identity`, `note` and `index` set `latest-wins-additive`, `keep-both` and `table-union`.

  With `TYPESAFE_API_KEY` set, TypeSafe AI's Jev classifier answers two judgments: whether an unclassified file is an artifact, and how two edits of one passage relate. An answer is used only above a fixed confidence line, and a passage pair only when Jev gives the same answer with the sides in either order. Otherwise, and without the key, a timeout or an error, the conservative default applies: the file stays unclassified, and both passages are kept, newer first. The new `sync.judge: "off"` turns the calls off.

  **Breaking (contract):** bare `brain sync` changes. It used to run the `/sync` agent unconditionally, print only the agent's final text, and exit `1` when no agent runner was configured. It now prints `run`'s report first, followed by the agent's text only when it hands over, and without an agent runner it runs the sync and exits with `run`'s code (`0`, `1` or `3`). The maintainer approved this on #328; `docs/integration-contract.md` records it. `ui-server`'s `sync()` keeps calling bare `brain sync` and reading its stdout as text, so it needs no change: most syncs now finish without an agent session. The new config keys (`sync.judge`, `taxonomy.types.<name>.mergeStrategy`) and the shapes of the `brain sync` verbs are not part of the contract.

- ba23fcc: Search can order results by relevance judgment. A new `Reranker` seam (`defineReranker`, `RerankCandidate`, `Ranked`, and `runRerankerContract` in `@schlessera/brain/testing`) has one built-in, `jev`: one TypeSafe System One Choice over the candidates per search, with each candidate's title, type, tags, summary, matched excerpt and lifecycle fields (status, relevance, updated) as evidence. It is the default rerank mode when `TYPESAFE_API_KEY` is set; without the key, search keeps the `heuristic` ordering. Measured with `brain eval` on a 1,133-document brain, hybrid hit@1 went from 0.407 (heuristic) and 0.556 (none) to 0.741 on 27 hand-written queries.

  `rerank` accepts `none | heuristic | jev` on `brain search`, `brain eval`, the MCP `brain_search` tool and `BRAIN_RERANK_MODE`. `heuristic` and `none` keep their meaning. The MCP input's default of `heuristic` is gone: an omitted `rerank` now follows the brain's `reranker.provider`. `jev` does not apply the lifecycle multipliers after its order. Applied there, they undid most of its gain.

  A new `reranker` config block sets `provider`, `model` (pinned to `jev-1.13.0`), `apiKeyEnv`, `exclude` (paths never sent, which keep their retrieval rank), `timeoutMs`, `depth` and an opt-in `skipMargin`. A reranker that fails, times out, or returns anything but a permutation leaves the retrieval order and says so in `warnings`. `brain search --rerank-dry-run` prints the outbound request and sends nothing. `brain eval` records `meta.reranker` and refuses a `--rerank jev` it cannot run. `brain doctor` gains a `reranker` check. `TYPESAFE_API_KEY` is forwarded to brain subprocesses and cron jobs.

  The helpers a search fanning out over several sources needs to rerank the union are exported: `partitionForRerank`, `mergeWithheld`, `assertPermutation`, `buildPathMatcher`, `candidateKey`, `selectReranker` and `rerankSetup`.

### Patch Changes

- @schlessera/brain-render-template@0.39.0

## 0.38.0

### Minor Changes

- ee55f82: An alias counts as a name. A document's `aliases` now have their own full-text column, weighted like its title, instead of riding in the tags column at a tag's weight. A query that is exactly a document's title or one of its aliases, ignoring case and spacing, puts that document first in `fts` and `hybrid` search, whatever the lanes scored. When several documents match exactly, they keep their order among themselves. `brain audit` gains a `duplicate-title` finding (`info`) on each current document whose exact title another current document shares, naming the others.

  **Schema 14.** `brain.db` recreates `documents_fts` with the new column, filled from the documents table at once, and the next `brain index` rewrites every markdown row with its aliases. Tag search and `--tag` filtering are unchanged.

- 6757475: `brain archive` and the `brain_archive` tool now set `relevance: historical` when the document's relevance is `primary` or missing. An explicit `secondary` or `historical` is left alone. Before, archiving a primary document left it claiming `primary`, so it still took the primary search boost whenever archived documents were included. `brain validate` now warns on any document with `status: archived` and `relevance: primary`, and the message names the fix. It does not rewrite existing files.
- e2325b2: `brain audit` checks the canonical documents every session reads first, against a new optional `brain.config` key, `taxonomy.canonicalPolicy`. It is set per canonical key with `maxTokens` and `reviewDays`, and the only default is `currentFocus: { maxTokens: 1000 }`. Three new warning categories come with it:

  - `budget`: a canonical document over its token budget.
  - `review-overdue`: any non-archived document whose `next_review` has passed, or a canonical document past its `reviewDays` cadence.
  - `past-date`: a line in a canonical document with a policy that names a day before today, reported with its line number.

  `brain maintain`'s audit counts include them. `/brain-init` now writes a policy for the focus document.

- 3c2b20e: New `brain eval` command: scores a retrieval query set against the brain it runs in, using the installed package. Write the queries you actually ask, and the paths that answer them, to `evals/retrieval.jsonl`. `brain eval --mode fts` then reports hit@1/3/10, MRR@10 and an oracle column, overall and per query class. The oracle column separates a document ranked too low from a document never retrieved. A run that cannot be measured refuses to score and exits 2: the set is missing, an expected path does not exist, the index is older than the markdown, or a requested vector lane degraded. `--json` prints a new contract envelope, and `--out <file>` saves it. See `docs/evaluating-search.md`.
- 3bcb130: New `brain hygiene` commands own the content-hygiene log, which the skill's prose used to carry:

  - `brain hygiene reconcile [--extra <file.json>] [--fixed <file.json>] [--dry-run]` refreshes the index and detects issues: `brain audit`'s checks, every silent edit (without briefing's 10-row cap) and index table rows older than their detail files. It gives each issue its stable `{category}-{shortpath}-{hash4}` ID, applies the open/snoozed/resolved state machine to `context/hygiene/` and writes only the files that change, so a run that changes nothing leaves no diff. It keeps the parts of the log it does not own, replaces each file atomically, never drops an entry when a write fails part-way, and resolves nothing it did not see again while a check cannot run (a module's check throws, or fact-drift cannot read a canonical file). `--fixed` records the skill's auto-fixes in `last-run.md`.
  - `brain hygiene list [--state …]` reads the log.

  The `content-hygiene` skill now calls these instead of computing IDs with `sha1sum` and parsing `brain briefing` text. `brain audit` gains `exclude` and `onCheckFailed` options in the library; reconcile uses them to keep the log out of its own detection (its links and module findings included) and to learn which module checks failed.

- 9ce7d84: New `brain tags` command: a read-only report of tag hygiene, read from frontmatter. It lists variant groups such as `trail`/`trails` or `wood-working`/`woodworking`, each with a proposed canonical tag. It also lists tags that repeat a document's type or directory, documents still carrying an aliased tag, and tags outside your vocabulary. A new optional `taxonomy.tags` config block (`vocabulary`, `aliases`, `redundant`, `inflection`) steers the report, and `brain validate` now warns on an aliased or out-of-vocabulary tag when the block is set. `brain maintain` gains a `tags` step that prints the counts only and never fails the run.
- 61d2869: `brain briefing` now opens with a warning line when the focus document is overdue for review (with the days overdue), over its `taxonomy.canonicalPolicy` token budget (with both numbers), or has lines naming a past date (with the count). The warnings come from the same checks as `brain audit`, so a stale focus document no longer reads as current. A current, in-budget focus document opens the briefing exactly as before.

  The warning lines show paths and dates as literal code, on one line, so a malformed `next_review` or a path with markup cannot break the briefing. A canonical path written as `./context/current-focus.md` now means the same document as `context/current-focus.md` everywhere canonical documents are looked up, including `brain audit` and `brain context`.

- 8c97273: `brain briefing` gains an **Upkeep** section when the brain keeps a content-hygiene log (`context/hygiene/last-run.md` or `open.md`). It shows when content-hygiene last ran, how many days ago (marked `(overdue)` past 10 days), and how many entries are open. Overdue Reviews now lists the 5 oldest, then `… and N more (brain audit)`, and `--limit-reviews <n>` changes that cap. A brain without a hygiene log and with 5 or fewer overdue reviews gets the same briefing as before.

  Overdue Reviews now lists reviews due before today, as `brain audit` counts them, so the audit it points to shows every review it leaves out. A review due today is no longer listed as overdue.

- 0268bf1: Full-text search now finds a long document by the section that matches. A new chunk-level full-text index covers each chunk's heading and text. The full-text lane ranks a document by the better of two scores: its title, summary and tags, and its best-matching chunk. Its snippet comes from that chunk. Before, a 30-page document competed on whole-document BM25, whose length normalisation buried it behind a short note that mentioned the same words once. A document that matches only across its sections, such as a stopword-only query whose words sit in different chunks, is still found, and ranks after the rest.

  **Schema 13.** `brain.db` gains the `chunks_fts` table and three triggers that keep it in step with `chunks`. The first writable open builds it from the chunks already indexed, so no reindex is needed. A read-only open of an older index searches whole documents, as before. On the fixture corpus's keyless retrieval set, two multi-hop queries move up (rank 2 → 1, and 5 → 2), and nothing moves down.

- 7668c7c: The `codex` skill emitter now gives Codex the brain's agent contract, and stops writing files Codex never read. `brain skills sync` with `skills: { emitters: ["codex"] }` copies the body of the installed `CONTRACT.md` into `AGENTS.md` between `<!-- brain-kit:contract:start -->` and `<!-- brain-kit:contract:end -->`, and it no longer writes `.codex/prompts/`. Codex already finds skills in `.agents/skills/`. The first sync after upgrading deletes the `.codex/prompts/<name>.md` files the old "Skills index" block proves it generated, then swaps that block for the contract block in place and removes `.codex/` if it is left empty. A prompt it cannot prove it wrote stays, with a warning. If a prompt or directory cannot be inspected, deleted or removed, the index block stays so the next sync retries. With a missing, repeated or misordered marker, `AGENTS.md` is left untouched and the sync warns. With the emitter on, `/brain-init` writes `CLAUDE.md` as `@AGENTS.md` plus your overlay, so the contract loads only once.

  Manual-only skills are now manual-only for Codex too. The shipped `sync` and `new-submission` skills carry `agents/openai.yaml` with `policy.allow_implicit_invocation: false`, and `brain skills lint` warns when a skill's `disable-model-invocation` and that policy disagree. `runSkillEmitterContract` takes `readsCanonicalHome: true` for an emitter whose agent reads `.agents/skills/` itself. A `SkillEmitter` may now return an optional `warnings` list, and `brain skills sync` reports each entry prefixed with the emitter's agent.

- 00391fd: `brain context` and the `brain_context` tool spend budget left over after the search hits on the top three hits' neighbours. First comes the nearest `_index.md` in each hit's directory or an ancestor. Then come the documents one link away from the hits in either direction, the ones more hits link to first. Each is one summary line under a `### Related` heading, never a body, and they are added only while they fit the budget. A document already in the output, or an archived one, is never added.
- c7aed00: `brain context` now gives each search hit as the section its best-matching chunk comes from, not a one-line snippet of the document's opening. The section is read from the file: the whole `##` section (or the text before the first one) as the markdown parses, the one holding the query's match when the chunker folded a short section into a long one, with its headings, setext included, moved below the section's own, and a fence or HTML block left open at its end closed. Every hit is placed as its snippet first and grows into its section only with the budget left after all of them, so a larger budget never holds fewer hits (#518). A hit, section or snippet, takes at most 40% of the budget; a longer section is cut at a block boundary, and one that cannot keep a block falls back to the snippet. `hybridSearch` gains a `chunks` option that fills `SearchResult.chunks` with each result's chunks that match the query through the chunk full-text index, and `brain search --chunks` returns them (an empty list on a filter-only search). A chunk match that fails leaves the results in place with empty lists and a warning, as a failed search lane does. Without the flag, the output is unchanged.
- 2ed2d21: New `@schlessera/brain/testing` export: a contract suite for each of the four core seams — `runEmbeddingProviderContract`, `runCompletionProviderContract`, `runAgentRunnerContract` and `runSkillEmitterContract`. A provider outside this repository can now run the same keyless checks every built-in runs: vectors as wide as `dimensions`, cancellation that never hangs, an honest `vision` flag, `timeoutMs` honoured, emitted skill layouts that prune what was dropped. Pass `{ describe, expect, test }` from your test runner; the module depends on none.
- a554aa7: `brain doctor` has a new `instructions-weight` check. It estimates the tokens every session loads before any work starts, as characters ÷ 4 (the same estimate `brain context` uses). That total covers `CLAUDE.md` with its in-brain `@` imports resolved one level, `AGENTS.md`, and the description of every skill without `disable-model-invocation: true`. The check reports every counted file and skill with its estimate. Only files whose real path is inside the brain count, and an import that cannot be read makes the check warn, because the total is then incomplete. Above the new optional `brain.config` key `instructions.maxTokens` (default 8000), it warns and names the three largest contributors. A brain fresh from the template measures about 2,000 tokens.
- e499c82: `brain doctor` has a new `shadowed-commands` check. It warns when a `.claude/commands/<name>.md` file has the same name as a skill. Claude Code runs the skill in that case, so the command file is dead but still looks like the one in charge. The check names each file and suggests deleting or renaming it. It passes when there is no `.claude/commands` directory or nothing clashes. A command in a subdirectory is invoked as `/<dir>:<name>`, so a skill shadows it only when the skill has that full name.
- 1c30db2: Rendered documents get a designed default style and a component system (#530). Every `brain render` and shared PDF now uses a new stylesheet: system sans display type, an accent bar over each `h2`, hairline tables, and a full-bleed A4 page whose footer shows the title and page numbers from page 2. Designed documents are composed from `doc-*` component classes (hero, letterhead, callout, card, badge, buttons, columns, timeline, steps, checklist, stats, bars, compare, line items and more) under per-document switches (`data-accent`, `doc--editorial`, `doc--compact`), never from hand-written CSS.

  `@schlessera/brain-render-template` exports the component list and snippets (`DOCUMENT_CLASSES`, `DOCUMENT_BLOCKS`), `lintDocument`, and eight document kinds with a skeleton each under `@schlessera/brain-render-template/kinds`. A complete HTML document is no longer nested inside the shell: the stylesheet is injected into its `<head>` under the author's own rules, and `<meta name="brain-render" content="bare">` opts out. The package now depends on `parse5`, which reads documents and fragments the way the browser does. `@schlessera/brain-render-puppeteer` takes page size and margins from the document's `@page` rule. Pointing `PUPPETEER_EXECUTABLE_PATH` at `chrome-headless-shell` renders in about half the time of full Chrome.

  `brain render` adds `--kind list`, `--kind <kind> --scaffold`, `--blocks [name…]` and `--no-running-title`, and its JSON envelope adds `pages` and `warnings`. The `generate-pdf` skill is rewritten around picking a kind, scaffolding, filling and rendering until there are no warnings; `plan-travel` renders its day plans as the `itinerary` kind.

- 995ed30: A brain can opt in to embedding each commit's changes in the background. With the new config key `hooks.embedOnCommit: true` and an embedding provider configured, the post-commit hook's background index run also embeds the chunks the commit changed. Vector and hybrid search then see an edit without waiting for `brain maintain` or `brain sync`. The option is off by default, so a commit never makes a paid call unless the brain asks for it. When the option is turned on, the first commit's run embeds every chunk that has no vector yet, not only the changed ones, and includes chunk contexts and asset descriptions when completions are configured. Run `brain index --embeddings` once beforehand to pay for that backlog at a time you choose. A commit that lands while an earlier commit's run is still embedding is still indexed by keyword, and its embeddings follow on the next run. The hook now runs `brain index --incremental --quiet --on-commit`, and the new `--on-commit` flag makes the decision in the CLI. The sidecar cache lines such a run adds are committed by `brain sync`, not by the hook. Run `brain setup` to install the updated hook in an existing brain.
- d176c64: `brain eval --baseline <file>` compares a run against a stored one (written with `--out`), query by query. It lists which queries were lost, gained and unchanged at each k and per class, with the exact sign-test p for information. It fails (exit 1) on a net loss of `--max-net-loss` (default 2) queries on hit@1, or on any lost query in a `--must-pass` class. Runs that measured different things (set, mode, embedding model, k) are not comparable and exit 3; `--allow-set-change` compares the queries both runs share. `--redact` leaves query text and paths out of the output. `brain doctor` reminds you to rerun the comparison when `evals/baseline.json` was recorded with another version. It never fails, and nothing runs on install.
- 5bef3b7: `brain eval --context [--budgets 1000,4000,8000]` measures what `brain context` hands an agent. Every query runs through the same assembler at each budget. It reports whether the answer is there (an expected path heads a result section, or an optional `answer` string appears in the text) and how much of the budget the output uses (median, p10, p90), in a new `context` block of the `--json` envelope. The assembler's search now takes the run's pinned `now`, so a date-pinned set gives the same context on any day.
- ff9ebc2: `brain eval` can now measure answers that change over time. A query may give `expect.select` instead of `expected`: a selector over a frontmatter date field (`deadline`, `next_review`, …) that picks the right documents at the run's `now`. `now` comes from the set's `{"now": …}` header, then `--now`, then the wall clock, and it is also what search measures recency from. A query may list superseded paths as `stale`. Rows and `per_query` then report `current_first`: whether search ranks the current document above them. A selector that selects nothing refuses the run.
- 6b30469: `brain eval --lint` validates a query set and reports title leakage without scoring and without the index. For each `paraphrase` query it names every content word (stopwords dropped, case ignored) that the query shares with the title of one of its expected documents. Findings are `warnings` and exit `0`. A malformed set exits `2` and names the line. A new `brain-eval` skill grows `evals/retrieval.jsonl` from questions that were actually asked, taken from the current session and an interview. It pairs each question with its answer through `brain search` (or a date selector when the answer depends on the date), and appends the queries only after `--lint` passes.
- 55fe04c: A top-level `evals/` directory is no longer indexed. It holds a retrieval query set and its results, and search must not see them: a note that quotes the queries answers them and makes the eval grade itself. Every `isExcludedPath` caller (index, stats, MCP listing, OKF export) agrees on the exclusion. `brain eval` now also checks indexed documents before scoring. A document containing one of the set's queries of four or more words, or three of its queries of any length, is named in `warnings`, and `--strict` makes that a refusal (exit 2).
- a59b3b1: `brain audit` catches a restated fact that drifted from its canonical value. The config key `taxonomy.facts` names, for each fact, the document that holds the value in a `facts:` frontmatter map (`facts: { ranger_since: 2019 }`), and the case-insensitive patterns, each with one capture group, that find the fact restated in prose. Every other non-archived markdown document that states another value gets a `fact-drift` warning, `"<key>: found <x>, canonical <y>"`, once per fact. Numbers compare as numbers, and text inside code is skipped. A document can list the keys it restates on purpose as they once were under `facts_ignore:`. A pattern without exactly one capture group fails config load. The content-hygiene skill now takes these issues from `brain audit --json` and keeps its own judgment pass only for canonical files without a `facts:` map.
- 548561f: Archiving a document and `brain_update` (over MCP and in the pi backend) now change only the frontmatter keys they set. Every other byte is kept: YAML comments, quoting, key order, flow or block sequences, blank lines, and the body. Before, the whole frontmatter block was re-serialized, so a one-field change dropped comments and restyled lists. A value in a form the new editor does not rewrite (a multi-line flow sequence, a multi-line plain scalar, a flow map, keys indented under the fence), or an edit that would not read back exactly as asked, types included, falls back to the old serializer. Block scalars (`summary: |`) and quoted keys are edited in place, comment and blank lines inside a value are kept, line endings are kept, and a date-like list entry is quoted so it stays a string. A quoted key spelled with escapes (`"sta\u0074us"`) also falls back. `@schlessera/brain` exports the editor as `editFrontmatter` and `updateDocument`.
- 48377ab: Documents can declare where they come from with an optional `generated_from` frontmatter field. It holds a repo-relative path to the source, or a tool name when there is no file. `brain validate` reports any value that is not a non-empty string. `brain audit` reports a `propagation` issue when `generated_from` names a markdown document updated after this one. The heuristic reranker weights a generated document ×0.85, the same as `historical` relevance. Search results carry the value as `generatedFrom`. The index gains a `generated_from` column (`schema_version` 11). The first index run after the upgrade re-reads every markdown file to fill it, and unchanged chunks keep their vectors. The shipped `CONTRACT.md` tells agents to change a generated document's source rather than editing it by hand.
- 6f9ab3b: Images and PDFs that git ignores are no longer indexed. An ignored asset exists on one clone only, so indexing it there paid for a vision description and an embedding that no other clone would see, and made search results differ between clones. The asset scan now asks git once per work tree, the brain and each initialised submodule (`git ls-files --others --ignored --exclude-standard --directory`), and skips what it lists, and an asset that becomes ignored is removed on the next run, like a deleted file. Gitignored markdown is still indexed, so local-only notes stay searchable. Outside a git work tree, or without git, nothing is left out. `brain stats` `size.corpus` follows the same rule.
- 82f6b55: `brain_graph` now also returns `nodes`, with the `path`, `title`, `type`, `summary` and `updated` of every document its edges touch. An agent no longer needs one read per neighbour to learn what it is linked to. Unresolved link targets stay in `edges` only. Outgoing targets are resolved in the edge query itself instead of one lookup per edge, and `edges` is unchanged.
- 54b21fe: Search's recency boost now follows your own document types. A type spec takes an optional `halfLifeDays`; without it, a type decays over its `staleDays`, else 365 days. The built-in half-life table named types from one particular taxonomy, so in most brains every type fell through to 365 days. It is gone: only the four core types carry a default half-life (`context` 30, `note` 60, `index` 365, `identity` 1095). A brain whose types matched the old table, such as `project` (180 days) or `expertise` (730), sets `halfLifeDays` on them to keep that decay. `SearchDeps` and `RerankerConfig` take an optional `taxonomy`, and `brain search`, the MCP server, `brain context`, `brain process` and the pi backend pass the brain's.
- 5b9daa4: `brain context` reads the identity and current-focus documents lead first when they do not fit whole. The lead is the document's `summary` plus its text before the first top-level `##` heading. The summary also leads when the whole document fits. After the lead come its `##` sections whole, in order, while they fit, followed by the `(truncated — brain read <path>)` pointer. Only a lead that does not fit on its own is cut, after its last whole block (paragraph, list, fence) that fits. `/brain-init` asks for a short facts card (roles, location, languages, how to reach you; each optional) and for current priorities and dated items. It seeds them as the leads of `me/identity.md` and the current-focus document. The shipped `CONTRACT.md` states the convention, so agents keep the leads current.
- 8e5229a: The job pipeline now lives in frontmatter. An opportunity's `status.md` records `stage` (`researching` to `offer`, or `closed`), `fit`, `applied`, `next_step` (with its date in `deadline`) and `closed_reason`.
  - `brain jobs scaffold` writes `stage: researching`, `tags: [job-search]` and the research-opportunity section set.
  - The `research-opportunity` and `interview-scheduled` skills set these fields instead of editing prose and the index table.
  - New `brain jobs pipeline` gives the opportunities' `_index.md` a registry spec, with an Active and a Closed table by `stage`, and regenerates it. From then on `brain registry` and `brain maintain` keep it current. It refuses, with the file untouched, an index whose frontmatter it cannot extend safely, and a path outside the brain root.
  - Two `jobs-stage` audit checks flag an opportunity without a stage and one still researching after 60 days.
  - A registry `split` can now be `{ key, tables: { Label: [values] } }`, one table per label.
  - `runRegistry` and `registrySpecSchema` are exported from `@schlessera/brain`.
- dd5e87f: The heuristic reranker keeps only lifecycle factors (relevance, draft status and recency) and now also applies in `vector` mode, to every non-empty result set, one result included. The title-match boost and the image-asset boost for "visual" queries are gone: fusion now covers term matching. In vector mode the factors multiply a rank-derived score, `1/(60 + rank)`, instead of the raw similarity, so they move a document a few places without re-sorting the list. With `rerank: "none"`, every mode keeps its retrieval order. `rerank`'s signature is unchanged.
- d1ad02b: `brain skills lint` has a new warning, `manual-only-without-flag`. It fires when a clause of a skill's description states that the skill is manual-only ("Manual invocation only", "Manual-only", "Use only when the user explicitly…", "Never invoke automatically") but its frontmatter lacks `disable-model-invocation: true`. Quoted text, negations ("not manual-only") and limits on a single operation ("delete files only when the user explicitly asks") do not count. Without the flag, Claude Code loads the description into every session. The message gives the description's estimated token cost and the fix.
- 97baef6: `brain maintain` now packs the brain's git repository. When the brain is a git work tree, a new `git` step runs git's non-destructive `loose-objects`, `incremental-repack` and `pack-refs` maintenance tasks. Git's automatic gc counts loose objects rather than bytes, so a content repository's large images and PDFs could stay loose forever. `--no-git` skips the step, and a git failure fails the run like any other step. `brain doctor` gains a read-only `git-storage` check. It warns when loose objects exceed 100 MB, and when a `refs/original/` backup left by `git filter-branch` is keeping rewritten history alive. The removal command is shown as text and is never run, not even by `--fix`.
- f82fc83: The MCP server now sends `instructions` at `initialize`. They say the brain is the source of truth for facts about its owner, named from `profile.name` when the config sets one (as quoted data, flattened to one line and capped at 80 characters). They also say which tool to use for searching, briefing, reading and following links, and to write through `brain_add` and `brain_update`. Tool descriptions now state their limits: `brain_search` returns at most 50 results, `brain_list` at most 100, and `brain_graph` goes at most 5 hops. `brain_context` says how it fits its budget, and `brain_add` says classification is rule-based, with no model call.
- 9c53741: `brain_search` results now carry `status`, `summary`, `updated` and `deadline`, so an agent can tell whether a hit is current without reading the file. `brain search --json` results and `brain list --json` documents gain `deadline` too. The JSON text copy of every MCP result is now compact instead of pretty-printed, which saves tokens on each call; it still parses to the same object as `structuredContent`.
- 8e84ba8: Media gets a decision before it is committed.

  - `brain sync assess` has two new classes: `MEDIA` for an image, PDF, audio, video or office file, and `LARGE` for any file over `media.maxTrackedBytes` (default 5 MiB). Both carry their size in `bytes`. Before, these files came back `UNKNOWN`. `*.pptx` is no longer an automatic `ARTIFACT`; a presentation is media.
  - A new `media` block in `brain.config.ts` sets the limit, plus `track` and `ignore` globs that settle a file once and for all (`ignore` wins).
  - The `/sync` skill asks before tracking a `MEDIA` or `LARGE` file and offers an ignore glob or Git LFS. An unattended sync leaves such files untouched and reports them.
  - A new `brain doctor` check, `tracked-media`, lists the five largest tracked binaries and warns when a tracked file is over the limit. It measures the blobs in git's index, counts Git LFS pointers and symlinks as what git stores, and warns when it cannot inspect an object.
  - The template `.gitignore` gains a commented media section, and `docs/media.md` explains what belongs in git.

- d4b62d3: A table inside a list item or a blockquote that is over the chunk size limit now splits the way a top-level table does. Every piece that opens inside the table starts with its header and separator rows, carrying the container's prefix (`> `, the list indentation, never the list marker), and a cut never falls between the header row and the separator, even in a table with no data rows. The size exceptions are the top level's too: a row too wide to share a piece with the header goes out alone and the next rows get the header again, and a header whose separator would tip it over the limit is cut at lines. Before, continuation pieces started on a bare data row. This holds at any nesting depth.

  **One-time cost.** The chunker version moves to 3, so the first index run on this version re-chunks every document once. Chunks whose text comes out the same keep their vectors. The changed ones get new chunk contexts and vectors on the next `brain index --embeddings`, which are paid calls.

- acd47da: The pi backend's `brain_context` tool now assembles its hits with core's assembler, the same one `brain context` uses. The pool of hits is sized from the budget, a hit that does not fit is skipped instead of ending the block, and each hit gets core's one-line header. Snippets no longer carry `>>>`/`<<<` highlight markers or open sections of their own. Identity and current focus stay out, since the pi session already loads them. Search warnings still lead the block, but only in whatever budget the block leaves. `@schlessera/brain` now exports `assembleContext`, `estimateTokens` and the `AssembleOptions` type. `AssembleOptions` takes a `warnings` array that collects the search's warnings.
- faba978: The pi backend's `brain_read` takes the same optional `section` and `max_tokens` as the MCP tool and `brain read`, so a pi agent can read one section of a long document, or get its outline, instead of the whole file. Called with only a path, it returns what it did before. `@schlessera/brain` now exports the shared reader, `readDocumentPart`, together with `SectionNotFoundError` and `ReadPartOptions`.
- 3b71a3a: The pi backend's `brain_search` tool takes the same date inputs as the MCP tool: `updated_since`, `updated_before`, `deadline_from` and `deadline_to` (inclusive `YYYY-MM-DD`), `sort` (`score`, `updated` or `deadline`) and `upcoming` (deadline from today, sorted by deadline). An invalid date or sort is a tool error. `@schlessera/brain` now exports `isIsoDate` and `SEARCH_SORTS`.
- b5bf884: `brain_read` takes optional `section` and `max_tokens`, and `brain read` takes `--section <heading>` and `--max-tokens <n>`. A section runs from its heading to the next heading of the same or higher level. When the result would be over the token limit, you get the frontmatter and an outline of headings with estimated token counts, plus a note on how to ask for one section. Without either option, the whole file comes back exactly as before.

  Sections are found by parsing the body as GFM, so a heading inside code, HTML, a table, a list or a blockquote never opens or ends one. A heading is matched on its visible text under Unicode full case folding. `@schlessera/brain` now depends on `remark-parse`, `remark-gfm`, `unified` and `mdast-util-to-string`, the same versions `@schlessera/brain-ui-sdk` already uses.

- ff023f6: `_index.md` registry tables can be generated from the children's frontmatter. An index opts in with a `registry:` frontmatter block: `columns` (frontmatter keys, plus `title`, `path` and `link`), and optionally `where`, `sort` and `split`. The new `brain registry` command then writes the table between `<!-- brain:generated:registry -->` markers and keeps every byte of the prose around it. It bumps `updated` only on a file whose table changed. An index that was edited while the command ran is left for the next run. An index or child that cannot be read or parsed, and a file with stray or doubled markers, are reported under `invalid` and left as they are. An index or child whose frontmatter never closes is reported the same way. Markers count only on a line of their own, and generated values, module-finance's included, render a line break, a `|` and a `<!--` so they cannot break a table or pass for a marker (`inertGeneratedText`, exported). `brain registry --check` writes nothing and exits 1 when a table is out of date; it is the only form that runs in a directory without a `brain.config`. `brain maintain` runs the same step first, as `registry`. `brain audit` checks an opted-in index for the new `index-stale` warning instead of `index-lag`.

  Core exports the one generated-region mechanism the project uses (`readGeneratedRegion`, `replaceGeneratedRegion`, `rewriteGeneratedRegion`, `splitFrontmatterBlock`). **module-finance changes a written file format:** its ledgers and dashboard now carry `<!-- brain:generated:finance -->` markers instead of `BEGIN GENERATED` / `END GENERATED`. A file with the old markers is still read, and the next `brain finance sync` rewrites it to the new syntax with the same tables. The ledger template ships the new markers.

- 18c4495: `brain audit` reports a paragraph copied into many documents. A generated set tends to repeat the same boilerplate (a disclaimer, a method note) in every file, and each copy is chunked, contextualised and embedded on its own, so near-identical vectors crowd the results of any query they match. The new corpus-wide `repeated-text` check reports, as one `info` issue with `path: "(corpus)"`, each paragraph of at least 200 characters that at least 5 documents carry. It names the document count, the first three paths and the paragraph's opening. Only top-level paragraphs count, compared with whitespace collapsed: code, a list, a quote or a heading is never reported. The check only reports; it never edits.
- d350daa: Transient output now has a place inside the brain: the scratch area, `.brain/scratch/`. `brain render --scratch` and `brain image --scratch` write there, under a name unique to each run, and so does `brain render -` without `--out`. The chat UI can open anything written there, it is never committed, indexed or exported, and it is pruned after 7 days or past 1 GB (after each of these writes, by `brain maintain`, hourly by the chat server, and by the new `brain scratch clean|prune`). Nothing writes there until git excludes the directory itself (`brain doctor --fix` adds the line, new brains have it from the template, and outside a git repository the line is required all the same, read by git), nothing is written to or pruned from a `.brain` or `.brain/scratch` that is a symlink, and every write goes to a temporary sibling renamed onto its name, so it never writes through a planted link. That covers every one of brain's own transient writers, wherever it is pointed: `brain render --out`, `brain image --out`, `brain okf export --out`, and a mask requested beside a draft in scratch, which now prunes like the others.

  Behaviour change: `brain render --out`, `brain image --out` and `brain okf export` never write through a symlink any more: a target whose entry is a link is refused, and every write goes to a temporary sibling renamed onto the name. `brain render` and `brain image` no longer accept paths under the system temp directory. A file there could not be opened from the UI. Use `--scratch` instead. `resolveWritable` now returns the path or `null`.

  `brain scratch clean|prune --json` reports `failed: [{ path, reason }]` (additive) for files the OS would not remove, and exits 2 when there are any; `brain maintain` reports its scratch step as failed the same way. A replaced output file keeps its mode. `BrainUiApp.close()` now returns a promise that resolves once the scratch prune pass in flight, if any, has been killed and has exited; await it before tearing down.

- 51ad062: `brain search` and the `brain_search` tool can filter and sort by date. The new filters are `--updated-since`, `--updated-before`, `--deadline-from` and `--deadline-to` (`updated_since`, `updated_before`, `deadline_from` and `deadline_to` in `brain_search`). Each takes a `YYYY-MM-DD` date and includes that day. `--sort updated` puts the newest documents first. `--sort deadline` puts the earliest deadline first and documents without a deadline last. `--upcoming` is short for `--deadline-from <today> --sort deadline`. An agent that is asked "what is due next" turns the date into one of these filters itself: core does not parse date phrases. Stored dates are compared as their UTC day, and date sorts keep full timestamp precision. A stored date that is not a valid ISO date or datetime (for example `2026-02-30` or `now`) counts as missing: it matches no filter and sorts last. With a query, a date sort picks its results by date from the full-text lane's best `max(limit × 20, 500)` documents and the documents behind the vector lane's 500 nearest chunks, not only from the best-scored few. An invalid date is a usage error in the CLI and a tool error in `brain_search`. The filters apply in the full-text lane, in the vector lane and in filter-only search.
- 7e5e363: A brain written in another language can turn off English-only full-text processing. The new config key `search.language` sets the full-text tokenizer and the query's stopwords together. `"english"` (the default) keeps today's `porter unicode61` stemming and English stopwords. `"none"` uses `unicode61 remove_diacritics 2`, with no stemming and no stopwords. Changing it rebuilds the full-text index on the next `brain index`, which says so, and re-embeds nothing. The rebuild commits with the rest of that run or not at all, so a failed run leaves the old full-text index whole and the next one finishes the switch. The index records the tokenizer it was built with in `index_metadata` as `fts_tokenizer`. `brain doctor` has a new `search-language` check that reports the configured language and whether the index matches it.
- bc10acc: `hybridSearch` accepts a `now` option (`SearchOptions.now`), and `rerank` accepts one in its config (`RerankerConfig.now`). The heuristic reranker measures recency from that moment instead of the wall clock, so a ranking assertion or an eval run can be pinned to a date. Omitting it keeps today's behaviour. An invalid `Date` throws instead of scoring every result as `NaN`. The CLI and MCP shapes do not change.
- 2025590: The committed sidecar caches (`.context-cache.jsonl`, `.asset-cache.jsonl`) stop churning between clones. An embeddings run now appends only the keys a file lacks and keeps every value already committed, so two clones that generated different text for the same key no longer overwrite each other on every sync, and a run with nothing new leaves both files untouched. A duplicated key resolves to its first line in sorted order on every clone, and `brain sync pull` now applies that rule instead of keeping this clone's value, so two clones settle on one line. A run that refused to embed no longer drops entries. An asset description is reused for the same bytes under another title instead of calling the vision model again, byte-identical assets in one run are described once, and pruning keeps a description while any indexed asset has its bytes. To discard a bad entry, `brain index --forget-cache <path>` removes that document's or asset's lines and resets it in the index so the next `--embeddings` run generates it again; `--json` reports `{ path, forgotten }`.
- 5b8e614: Editing a document no longer pays to re-embed the parts that did not change. An incremental index now matches a changed document's new chunks to its old ones by the text they are embedded from. A matched chunk keeps its row, context and vector, only chunks without a vector are embedded, and a kept vector's archive flag and type follow the document. The document row is updated in place, so its id stays stable. `brain index --force --embeddings` holds the markdown vectors in memory before it wipes the index, and reuses any whose embedding text is unchanged, as long as the configured provider and dimensions are the ones that produced them. With a different provider it still re-embeds everything. `embeddings` in `brain index --json` still counts the vectors written, including reused ones written back after `--force`.
- cc5b868: Chunks follow document structure. The chunker now reads a document through the GFM markdown parser `brain read` already uses, so a fence of any length or marker, a fence inside a list item, and a table without outer pipes are what CommonMark says they are. A section over the size limit splits at its `###` headings first, with each piece headed `Section › Subsection`. After that it splits between blocks, then inside a table at row boundaries with the header and separator rows repeated at the top of every piece, then inside other blocks at line boundaries. Nothing is ever split inside a code block. A short last section, such as a link list or a sign-off, folds into the chunk before it instead of standing alone, as long as the result stays within the limit. No chunk passes the limit unless it is a single line, a single code block, or a table row too wide to fit even with its header, which then stands alone. A table's header and separator rows pass the limit together only when the header line alone does. HTML blocks are split at lines like other text; only code is never split.

  **One-time cost.** Each document records the chunker version that chunked it, in a new `documents.chunker_version` column (schema 10). The first index run on this version re-chunks every document once, even when its file did not change, and so does one stamped by another version, such as a newer one after a rollback. A document that run cannot read keeps its old version and is re-chunked on a later run. Chunks whose text comes out the same keep their vectors. The changed ones get new chunk contexts and vectors on the next `brain index --embeddings`, which are paid calls. Until every clone runs this version, clones on different versions chunk the same documents differently, so each prunes the other's cached contexts and regenerates its own on every sync.

- cb19184: A newer document can say which one it replaces. The new `supersedes:` frontmatter field takes a wiki-link target or a list of them (`supersedes: "[[bookshelf-plan]]"`), resolved like a wiki-link in the body, aliases included. Search then ranks the replaced document lower: its score is multiplied by 0.85 after fusion and reranking, in every mode, `rerank: none` included. It stays in the results, and each of its results carries `supersededBy`, the path of the document that replaced it, in `brain search --json` and `brain_search`. A filter-only search marks it too, without reordering. `brain validate` reports as errors a malformed, empty or blank value, a target that does not resolve, and every document on a cycle.

  **Schema 12.** `brain.db` gains a `supersedes` table, rebuilt on every index run like `links`. The migration has the next `brain index` re-read every markdown file once, so an existing brain picks the field up without `--force`.

- 02b3d13: `brain tags --apply` migrates frontmatter tags to their canonical forms. It applies every `taxonomy.tags.aliases` entry and every variant group whose canonical tag is in the vocabulary. `--groups` applies all groups, `--redundant` also drops tags that repeat the document's type or directory, and `--only <old>` limits the run to one tag. `--dry-run` reports without writing. It edits only the `tags:` entries on the raw text, so comments, quoting, key order and the rest of the file stay byte for byte, and `updated` is not bumped. The touched files are reindexed and their mtimes accepted, so briefing does not list them as silently modified. Files whose frontmatter does not parse, files edited while the command runs, and tags on an alias cycle are skipped and reported. A file whose index entry no longer matches the rewritten bytes is not accepted and is named under `warnings`.
- 4cdb0c3: One list of tool leftovers now drives three places. It covers OS metadata (`.DS_Store`, `Thumbs.db`, `Desktop.ini`, `*:Zone.Identifier`), editor swap and backup files (`*.swp`, `*.swo`, `*~`) and LaTeX byproducts (`*.aux`, `*.out`, `*.toc`, `*.synctex.gz`, `*.fls`, `*.fdb_latexmk`):

  - `brain sync assess` classifies them as `ARTIFACT`. Before, `*:Zone.Identifier` and the LaTeX files came back `UNKNOWN`.
  - A new `brain doctor` check, `tracked-leftovers`, warns about any that are already committed and shows the `git rm --cached` command to untrack them. It never runs the command.
  - The brain template's `.gitignore` ignores all of them.

- 806d061: Archiving through `brain_update` (MCP and the pi backend) now applies the same relevance rule as `brain archive`: setting `status: "archived"` turns a `primary` or missing relevance into `historical`, and the result's `changes` lists `"relevance"`. The rule reads the effective relevance, so a `primary` passed in the same call is demoted too, and an explicit `secondary` or `historical` (in the document or in the call) stays. Before, a status edit left the document claiming `primary`, and `brain validate` then warned about a state the product had written. The rule is exported from `@schlessera/brain` as `relevanceOnArchive`. The conference-aftermath skill now archives with `brain archive` instead of setting `status: archived` by hand.
- 532347f: The vector table can now give back the space deleted vectors leave behind. sqlite-vec 0.1.9 never reuses the slot of a deleted vector, and `VACUUM` cannot reclaim it, so a brain that is re-indexed incrementally keeps growing. `brain index --compact` rebuilds `vec_chunks` from its live rows and then runs `VACUUM`. It makes no provider call, and `--json` reports `{ compacted, before, after }`. `brain maintain` runs the same step as a new `vectors` step, but only when fewer than half the slots are live and at least one internal chunk would be freed. `brain stats --json` reports `size.db.vectorSlots: { live, allocated }`, and `allocated` is `null` when sqlite-vec cannot be loaded.

### Patch Changes

- 1751c05: When `brain add` appends to an existing document, it now changes only `updated` in the frontmatter and adds the dated `## <date> Update` section. Every other frontmatter byte stays as written. Before, the append re-serialized the whole frontmatter: YAML comments were dropped, optional quotes stripped and lists restyled. It now goes through the same raw-text editor that archiving and `brain_update` use.
- 8c6a3f5: `/brain-init` no longer registers the MCP server a second time. Its validation ladder now reads the `mcp` check of `brain doctor --json` first, and runs `claude mcp add` only when that check does not pass. A brain made from the template already declares the server in its `.mcp.json`, so the interview leaves it alone and goes straight to checking that the `brain_*` tools answer. That check now reads `me/identity.md` through the tools and compares it with the file on disk, and when the server that answers serves another brain or does not start, the interview registers one for this project.
- 93e12bd: `brain briefing` now lists stale documents by your taxonomy's staleness thresholds (`staleDays`, else `defaultStaleness`), the same rule `brain audit` and `brain stats` use, most overdue first. Before, it listed only `context` documents older than a fixed 30 days: a type with its own `staleDays` never showed up, and a brain with a different `context` threshold got a briefing that disagreed with its audit. The section is now headed `## Stale Documents` instead of `## Stale Context`, and each line keeps its form.
- 60e9fbd: The sidecar caches now merge in any git merge, not only in `brain sync pull`. The template ships a `.gitattributes` that gives `.context-cache.jsonl` and `.asset-cache.jsonl` git's built-in `merge=union` driver, so a plain `git pull`, a rebase or a hosting container's merge keeps both sides' lines instead of conflicting. The order that leaves does not matter to a reader, and the file is sorted again the next time an index run adds or prunes a line. `brain doctor` has a new `cache-merge` check that warns when either file lacks the attribute, and `brain doctor --fix` appends the lines to the brain's `.gitattributes`.
- bad7650: Chunk contexts for long documents are now written with the chunk's own surroundings in view. For a document over 8,000 characters, the chunk-context prompt used to carry only the first 8,000 characters, so a chunk further in was situated without seeing any text around it. The document part of the prompt now carries the frontmatter summary, the outline of every `##` and `###` heading, and a window of text centred on the chunk, all within the same 8,000-character budget. The outline is sent whole when it fits in half the budget. An outline too long for that drops its `###` headings first, then keeps the first and last `##` headings with a line counting the ones left out. The chunk is located by its full text, and a repeated opening or heading never places it in another section. No clip point splits a surrogate pair. A document within the budget gets exactly the same prompt as before. `Enrichment.generateChunkContext` gains an optional fifth argument, the document summary. Existing contexts are keyed by chunk text, not by prompt, so none is regenerated.
- 3c1310c: `brain eval`'s contamination check no longer flags a document for quoting the queries it answers. Exact-title and alias queries quote their own target by construction, so a set of them warned about the very documents it expects, and `--strict` refused it. A query now counts against every indexed document except those in its own `expected` list.
- a57da97: `brain context` and the `brain_context` MCP tool now use the budget they are given. The number of search hits grows with `--max-tokens` / `max_tokens`, instead of staying at a fixed 10. A hit that does not fit is skipped and the next one is tried, where before assembly stopped at the first hit that did not fit. Identity and current focus are included whole when they fit. When they do not, they are cut at a paragraph boundary with a `(truncated — brain read <path>)` pointer, instead of at a fixed 500 or 800 characters in the middle of a sentence. The identity and focus documents are no longer repeated as search hits. Each hit's header line carries its path, `updated` date, status and summary. Full-text highlight markers (`>>>`, `<<<`) no longer leak into the output, and a hit can no longer open a block of its own: each hit body is one line of contained text, with a leading Markdown marker and every `<` escaped, and every header field is flattened to one line. When identity or focus is cut, the cut falls on a blank line (including a whitespace-only or CRLF one) or before a heading, never inside a fenced block.
- 25e4911: `brain context` no longer holds fewer search hits at a larger budget. Identity and current focus used to take as much of the budget as fitted before any hit was placed, so the budget at which the focus document first fit whole could leave no room for a hit that a smaller budget had held. On the fixture corpus, `ranger` got one hit at 500 tokens, none at 550 or 600, and one again at 700. Both documents now go in first as their summary and lead, the hits are placed against the rest, and only the budget the hits leave grows the documents towards their whole body. A budget too small for both summaries and leads gives them all of it and places no hit, since a hit placed there would be pushed out again as the cut lead grows. The output order (identity, focus, hits, related) is unchanged.
- e89de6e: `brain doctor`'s `git-hooks` check now compares each installed hook in `core.hooksPath` with the one the package ships. It warns when a hook differs or is missing, and names it. Hooks are copies, and an upgrade never updated them, so a brain could keep running an old `post-commit`. After upgrading, run `brain doctor --fix` or `brain setup` to reinstall the packaged hooks. Edits you made to a hook are replaced.
- 968d151: `brain doctor` no longer crashes with no report when git is not installed. The `git-hooks`, `privacy` and `scratch` checks now report `warn` with "git is not installed or not on PATH", and every other check still reports. A check that throws for any other reason becomes a `warn` naming the error instead of aborting the battery. `brain doctor --fix` and `brain setup` finish too, and `setup` says it skipped the git hooks because git is missing.
- 5d9a179: `brain eval` now ranks with the brain's own taxonomy, as `brain search` does. The reranker takes its recency half-lives from the brain's configured types, and eval had been falling back to the core defaults, so it could score an ordering that search never returns. On the fixture corpus two queries move from rank 2 to rank 1.
- 2fac781: The full-text search lane now matches a document that holds any of the query's content words, not only one that holds every word. A question such as "when is the bookshelf deadline" used to match nothing unless a document also contained "when", "is" and "the"; English stopwords are now dropped and the remaining words are ORed, with BM25 ranking the documents that share the most and rarest words first. A query that is one quoted phrase still matches as a phrase, and a query made only of stopwords still requires all of them.
- 2d59201: `brain doctor`'s `instructions-weight` check now finds code in `CLAUDE.md` with the same GFM parser `brain audit` uses. An `@path` inside a fence within a blockquote or a list item, or inside an indented code block, is no longer counted as an import.
- 2b02102: `brain maintain`'s audit step now counts every enabled module's hygiene checks, as `brain audit` does, so the two report the same numbers. Before, maintain ran only the core audit. A finance ledger with a stale generated block showed up in `brain audit` and not in the maintain line the hosting cron logs. A module check that throws counts as one `module-hygiene` warning in both commands.
- e4b5251: Each of the nine extension seams (`EmbeddingProvider`, `CompletionProvider`, `AgentRunner`, `SkillEmitter`, `AgentBackend`, `SpeechProvider`, `AsrClient`, `ToolRenderer`, `SiteAdapter`) now carries its own `@experimental` tag, as do `BackendBridge`, `BackendCapabilities`, `StartTurnRequest`, `RendererPack`, `SpeechSession`, `AsrClientOptions`, `AdapterResult` and `ScrapeContext`, so an editor tooltip and the published declarations say what the docs already did. No shape changes. The ui-sdk README now states protocol rev 4.
- 4224247: Source comments, the `BRAIN_UI_CHROME_NO_SANDBOX` description, and the `generate-pdf` and `image-gen` skills no longer describe one particular deployment. They say what a deployment may or may not have instead.
- 48c4000: `brain sync --json assess` and `brain sync --human` now work. `brain sync` picked the first argument as its verb before looking at flags, so an output-mode flag written before the verb failed with `Unknown sync verb: --json`, and `brain sync --json` never reached the coding agent.
- 7c513fb: `brain sync pull` now classifies a failed merge by what it left in the index. If paths are unmerged it reports `conflicted` and lists them, including when `branch.main.mergeOptions=--squash` stops the merge without a `MERGE_HEAD`. If nothing is unmerged it reports `merge-failed` with exit code 1, as the fast-forward path already did: git refused to start (for example, an uncommitted edit to a file the incoming commits change), a merge was left unfinished before the pull, or a hook rejected the merge commit. It used to report `conflicted` with an empty conflict list and exit 0 for those, which left the sync skill's conflict phase nothing to resolve. A cache conflict left by a squash merge is now resolved from its index stages like any other. A conflicted path with non-ASCII characters is now listed, and its sides shown by `brain sync conflicts`, under its real name rather than the quoted form `core.quotePath` gives it. The sync skill's Phase 3 now says what to do with `merge-failed`: show the user what blocks the merge and stop.
- 2cb91e2: The brain template ships search evaluation. `bun run eval` scores `evals/retrieval.jsonl` keyless (full-text; add `-- --mode hybrid` with an embedding key), and `bun run eval:baseline` stores a run to compare against after upgrading. The README has a "Measuring search" section with example query lines (a fixed answer, a date selector and a no-answer question), and an "After upgrading" section. Nothing runs on install. A new brain also has an `evals/` directory, which is never indexed.
- 02b2c85: `brain.db-wal` no longer keeps the size of the largest write for as long as a connection stays open. Writable connections now set `journal_size_limit` to 64 MiB, and every index run, including one that fails after writing, ends with a `wal_checkpoint(TRUNCATE)`. That empties the WAL unless another connection holds a lock, such as a read transaction left open. In that case the checkpoint gives up at once rather than waiting out the busy timeout, the run's own result or error stands, and its progress output says the checkpoint was busy. `brain stats` counts the WAL in `size.db.bytes`, so after an index run that figure drops back to the database itself.
- 803a496: Hybrid search weights its two lanes when it fuses them. The vector lane keeps weight 1 and the full-text lane gets 0.8. When the full-text lane returns fewer candidates than half the result limit, its weight drops to 0.05. A few weak text matches then count for much less: appearing in both lists no longer lifts a document far down the vector lane above the vector lane's first place, though an overlap already near the top can still pass it. When the full-text lane is full, a document that both lanes rank well still comes first. The constants are provisional until a keyed `brain eval` measures them (#468).
- Updated dependencies [1c30db2]
  - @schlessera/brain-render-template@0.38.0

## 0.37.0

### Minor Changes

- dd8ae8a: The asset scan now applies `exclude.*` entries to an image or PDF's path as it is on disk. Before, it lowercased the path first, so on a case-sensitive filesystem `dirs: ["drafts"]` also removed the assets under `Drafts/` (while keeping its notes), and `dirs: ["Drafts"]` kept them.

  **Effect on an existing brain:** assets under a directory whose case differs from an exclude entry return on the next embedding run (`brain index --embeddings`). Assets under a directory that an upper-case entry names exactly leave the index on the next `brain index`. Notes are unaffected. `brain stats`'s document counts follow the index, so they change as those assets come or go; its `size.corpus` walk already matched the path as it is and does not move. `okf export` scans the disk itself, so it applies the corrected rule at once, before any embedding run.

- 0970d31: `brain.db` moves to `schema_version` 9, which adds an index on
  `links(target_id)`. Asking what links to a document — `brain_graph` with
  `direction: "incoming"` or `"both"` — used to read the whole `links` table once
  per visited node; it is now an index lookup. An existing brain gains the index
  the next time it is opened writable — the MCP server starting, `brain index`,
  `brain sync` or any other command that writes — with no reindex. No table or column changed, so readers that accept schema 8 read 9
  unchanged.
- 5f7dbb5: `CLAUDE_CODE_PATH` no longer defaults to `/usr/local/bin/claude`. Unset, a chat turn runs the Agent SDK's built-in Claude Code binary, so the lockfile decides the version. A host that relied on the old default without setting the variable now runs the SDK's binary. That version may differ from the one the host had installed; set `CLAUDE_CODE_PATH` to keep the old binary.

  The core Claude runner behind `brain sync` resolves its binary the way chat does: `CLAUDE_CODE_PATH` first, then the Agent SDK's built-in binary when the SDK is installed next to `@schlessera/brain` (a new optional peer dependency), then `claude` on `PATH`. It no longer needs a separate `claude` install. The server still keeps `CLAUDE_CODE_PATH` to itself. A brain repo that runs `brain sync` on a host without `claude` needs the SDK installed alongside `@schlessera/brain`.

- acad158: `exclude.dirs` entries are normalised when the config loads. A leading `./` and trailing `/` are stripped, so `drafts/`, `./drafts` and `drafts` all exclude the same directory.

  **Effect on an existing brain:** a bare `drafts` always worked. `drafts/` and `./drafts` excluded nothing from the index. If your config uses one of them, the files under that directory leave the index on your next `brain index`, and stop appearing in search, context and briefings. `brain stats`'s `size.corpus` changes with them: it already left out a `drafts/` entry's files, but it counted a `./drafts` entry's files, and it now leaves both out, in agreement with the index. An entry that is empty once stripped (`./`, `/`) is ignored.

- ac94af4: - Changed: `sync post-sync` commits and pushes the sidecar caches its reindex rewrites, so a sync no longer ends with a dirty tree. The commit carries only those caches: anything already staged stays staged and uncommitted.
  - Added: `cacheCommit` and `treeDirty` fields on `sync post-sync`; `sync` reports `"dirty"` when anything is left uncommitted.
  - Added: `DERIVED` class in `sync assess` for the sidecar caches, so the skill stops committing a stale copy the later reindex supersedes.
  - Changed: `sync pull` sets local changes to the sidecar caches aside while it merges, then unions this clone's entries back into the merged copy, reported as `mergedCaches`. A rewritten cache no longer fails the pull when another clone pushed its own. A conflicted cache is resolved the same way instead of being handed to conflict resolution, and when git refuses the merge outright the caches are put back untouched.
- 95ef35d: `brain init --check` now reports `config.initialized` alongside `config.exists`.
  The template ships a `brain.config.ts` with every field commented out, so
  `exists` was true on a brain that had never been set up, and `/brain-init`
  took its amend-mode branch for every new user instead of running the interview.
  `initialized` is true only once the config declares something — a profile, a
  taxonomy, a module, an embedding provider — and the brain-init skill branches on
  it. Additive: the existing fields are unchanged.
- 731282f: `brain stats` reports health and size, not just row counts.

  `--json` grows two nested blocks and loses nothing: every field a consumer
  already reads keeps its name, and its type, except `embeddings`, which becomes
  `number | null` in the same release (see its breaking-change note).

  `health` answers "what needs attention": the broken-link **rate** over the
  link count, embedding coverage as vectors over chunks, and the stale, orphan
  and untagged document counts. Stale and orphan are not new definitions — they
  are the ones `brain audit` already reports, read from the same per-type
  `staleDays` and `orphanExempt`, so the two commands cannot drift. `health`
  also echoes the warn levels in force, so a consumer never duplicates the
  defaults.

  `size` answers "what does this brain weigh": corpus bytes and file count on
  disk with the configured excludes applied, `brain.db` bytes with its per-table
  row counts, and free space on the volume. The index size is a rebuild-cost
  figure; `brain.db` stays disposable.

  A figure that cannot be measured is reported as `null`, never as `0` — an
  unknown embedding coverage must not read as a failing one, and a platform
  without a usable free-space call does not fail the command.

  New optional `stats` config block for the warn levels: `coverageFloor`
  (default `0.9`) and `brokenLinkCeiling` (default `0.05`), both ratios in
  `0..1`.

- 2d553e2: Reading a brain can no longer destroy its vector index. `initVecSupport` was
  both "make vectors readable on this connection" and "migrate the vector
  schema", and the migration drops every stored vector — so `brain mcp`, whose
  tools all advertise `readOnlyHint: true`, emptied `vec_chunks` on startup
  against any brain last indexed before the cosine migration. Recovering meant a
  paid `brain index --embeddings --force`.

  It is now two functions. `loadVecSupport(db)` is the read path: it loads the
  sqlite-vec extension and reports whether `vec_chunks` is there, writing nothing
  and taking no width, so a read cannot migrate whatever kind of connection it
  holds. `migrateVecSchema(db, dimensions)` is the write path, named for what it
  does, and `brain index`, `brain sync`, `brain maintain`, `brain doctor --fix`,
  the archiver and the indexer's re-embedding pass still call it.

  Two smaller fixes come with the split. Callers that are not about to re-embed
  now pass `storedVectorWidth(db, configured)` — the width the index was built
  at, from `index_metadata.embedding_dimensions` — instead of the configured
  provider's, so a provider swap no longer re-declares the table at a width the
  stored vectors are not in. And `sqlite-vec not available` is now printed only
  when the extension really failed to load; a read-only connection that could not
  write used to report it, sending readers off to reinstall a working dependency.

  The migrations themselves are now atomic. Each runs in a transaction, so a
  half-applied one — a table dropped and not rebuilt, or rebuilt and not
  refilled — can no longer leave the vector index gone, and a failure is
  reported rather than swallowed: `migrateVecSchema` used to return true having
  emptied the store. `storedVectorWidth` reads the width off `vec_chunks`' own
  declaration before believing `index_metadata`, and accepts one only as plain
  decimal within sqlite-vec's 1..8192 range.

  `initVecSupport` is gone from `@schlessera/brain`'s exports. Out-of-tree callers
  that only read vectors want `loadVecSupport`, branching on the exported
  `VecSupport`/`VecUnavailableReason` when they need the cause; callers that are
  about to embed want `migrateVecSchema`.

- fb1d784: **Breaking (`brain stats --json`):** `embeddings` is now `number | null`.

  - `null` when the brain has a `vec_chunks` table that could not be counted, because sqlite-vec did not load on this host. It used to read `0`, which looked the same as a brain holding no vectors.
  - A brain with no `vec_chunks` still reports `0`.
  - Consumers doing arithmetic on the field must handle `null`.
  - `brain stats --human` prints `Embeddings: n/a` in that case.
  - The `--help` caveat about the field reading `0` is gone. So is the matching note in `docs/cli.md` and `docs/integration-contract.md`.

  Ruled for 0.37.0 on #169.

- 4fc7f0b: `brain stats` reads as an answer rather than a dump. The human output now
  leads with a **Health** section — broken-link rate, embedding coverage, stale,
  orphans, untagged — each line naming the level that judged it, above an
  **Inventory** section holding the counts and what the brain weighs on disk.

  Every breakdown is ranked by count and capped at the top five, followed by a
  `+N more (M documents)` remainder, so a corpus with forty types no longer
  prints forty lines three times over. `brain stats --all` expands every
  breakdown.

  `--all` is a human-output flag only: `--json` is unchanged and always carries
  the full, uncapped breakdowns, so `brain stats --json` and
  `brain stats --all --json` produce the same object.

  A `null` figure still reads as `n/a` and never carries a verdict. Embedding
  coverage in particular says "not measured" rather than "nothing embedded":
  `collectStats` returns `null` both for a brain that does not embed and for one
  whose vectors could not be counted, and the renderer cannot tell those apart.

  One figure to know about when reading either output: `embeddings` changed
  value in this release, and its type (see the breaking-change note for #169). `brain stats` used to
  count `vec_chunks` on a connection that had never loaded sqlite-vec, so the
  query failed and the count was reported as `0` on every brain, embedded or
  not. It now loads the extension first, so on any host where sqlite-vec loads
  the figure is the real number of stored vectors — a brain that always showed
  `0` embeddings was showing a measurement failure, not an empty index.

  Where sqlite-vec cannot load at all, `embeddings` is `null` for a brain that
  has a vector table, not `0`: the count is unknown, and it reads as unknown.

  Also in the human output: byte counts scale to KB/MB/GB instead of always
  printing MB (a 22 KB corpus used to read as `0.0 MB`), and a brain with no
  documents prints one line naming the next step instead of a page of empty
  headings.

- 4157941: `brain stats` human output: a health ratio that rounds to the same one-decimal figure as its threshold is now printed with more decimal places. Before, 6 broken links in 119 read `5.0%, over the 5.0% ceiling`. It now reads `5.04%, over the 5.00% ceiling`, with the ratio and threshold widened together. Every other line prints exactly as before, verdicts still compare the unrounded values, and `--json` is unchanged.
- 0d28bae: `brain stats` now reads vectors through the shared `loadVecSupport` read path
  instead of its own copy of it. A brain with no `vec_chunks` is still answered
  without loading sqlite-vec and prints nothing on stderr. A brain that holds a
  `vec_chunks` table on a host where sqlite-vec will not load now prints
  `sqlite-vec not available: <cause>` on stderr, where it used to say nothing;
  stdout, `--json` included, is unchanged.
- f4edb02: Two `brain stats` human-output fixes:
  - A brain with no documents but an unreadable vector table now prints the `Embeddings: n/a` line under the empty-state message. Before, it read exactly like a brain with no vectors.
  - A health ratio that twenty decimal places could not tell apart from its threshold now prints with enough places to show which side it is on.
- af2affb: A Claude turn on a profile without its own credential now runs on the
  subscription or not at all. Claude Code prefers an `ANTHROPIC_API_KEY` over
  `CLAUDE_CODE_OAUTH_TOKEN`, silently, when both are in its environment; it also
  takes a key from an `apiKeyHelper` or a stored Console login. So such a turn now
  runs with `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` cleared and any
  `apiKeyHelper` switched off. The CLI's account is checked before the prompt is
  sent, and a turn with no subscription login ends with a `CLAUDE_AUTH` error
  instead of billing a key. The core CLI's `claude` agent runner (what `brain
sync` uses) follows the same rule. Model discovery prefers the subscription
  token too.

  What a host may need to change:

  - **Billing an API key for chat on purpose?** Declare a profile that names it,
    e.g. `BRAIN_UI_CLAUDE_PROFILES='[{"id":"claude-api","label":"Claude (API)","apiKeyEnv":"ANTHROPIC_API_KEY"}]'`.
    Credential-free profiles no longer use the ambient key, and are now always
    classified as subscription-billed.
  - **`brain sync` under cron ran on an API key?** It now needs a subscription
    login (`CLAUDE_CODE_OAUTH_TOKEN`).
  - **`anthropic-haiku` completions inside chat turns?** Name the key separately:
    `completions: { provider: "anthropic-haiku", apiKeyEnv: "BRAIN_ANTHROPIC_COMPLETIONS_KEY" }`,
    and admit that name to the agent with `BRAIN_UI_SUBPROCESS_ENV_EXTRA`.
    `completions.apiKeyEnv` and `completions.fallbackApiKeyEnv` are new.

### Patch Changes

- b3529ac: The `/brain-host` skill no longer frames the minimum `@schlessera/brain` version
  as a one-release upgrade note. The server refuses to boot below
  `MIN_BRAIN_CLI_VERSION`, which is a standing floor, and the skill now says so —
  the old wording read as old news three releases after the release it named.
- e802456: The pre-commit hook no longer rejects a commit in a brain that has no tests.
  `bun test` treats "no test files" as an error, and the hook runs it whenever
  the staged change touches `brain.config.*` — so `/brain-init`'s single commit,
  the one the interview promises as its revert point, was refused on every
  brand-new brain. The hook now tells "nothing to run" apart from "tests failed"
  and says which it saw.
  - @schlessera/brain-render-template@0.37.0

## 0.36.0

### Patch Changes

- @schlessera/brain-render-template@0.36.0

## 0.35.0

### Patch Changes

- 545f2f9: Preserve exact sync paths, prevent overlapping UI sync jobs, keep cron outcomes tied to child exit, and discard stale file-viewer responses.
- 7a4b5af: Reuse graph metrics and layouts when their inputs are unchanged.
- cc48069: Prevent archive overwrites and accidental capture merges; bound query embedding latency and widen vector candidates to recover distinct documents.
- 1ddc4bb: Protect export destinations and share cleanup paths, replay missed failure notifications after restart, and keep session histories usable when a backend is unavailable.
- 60e05c6: Make embedding runs safe to repeat and cheap to interrupt. Only one
  `index --embeddings` run can operate on a database at a time — a second exits
  with a retry message before making paid calls — and the lock releases itself if
  the process crashes. Markdown backfills are paged rather than loaded whole, so a
  large corpus no longer holds every pending chunk in memory, and a changed
  embedding dimension is detected instead of writing vectors nothing can read.
- 84b748c: Resolve wiki-links deterministically and build corpus lookups once per indexing, validation, and export run.
- 8adb53d: Preserve indexing diagnostics on stderr in JSON mode without changing the stats envelope.
  - @schlessera/brain-render-template@0.35.0

## 0.34.1

### Patch Changes

- @schlessera/brain-render-template@0.34.1

## 0.34.0

### Patch Changes

- @schlessera/brain-render-template@0.34.0

## 0.33.1

### Patch Changes

- @schlessera/brain-render-template@0.33.1

## 0.33.0

### Minor Changes

- 54725c0: Add CLI end-of-options parsing and require a compatible brain CLI for user-controlled UI positionals.

### Patch Changes

- @schlessera/brain-render-template@0.33.0

## 0.32.0

### Patch Changes

- @schlessera/brain-render-template@0.32.0

## 0.31.0

### Patch Changes

- @schlessera/brain-render-template@0.31.0

## 0.30.1

### Patch Changes

- @schlessera/brain-render-template@0.30.1

## 0.30.0

### Patch Changes

- @schlessera/brain-render-template@0.30.0

## 0.29.0

### Patch Changes

- @schlessera/brain-render-template@0.29.0

## 0.28.1

### Patch Changes

- @schlessera/brain-render-template@0.28.1

## 0.28.0

### Minor Changes

- e381a99: Custom user skills, managed from the frontend.

  - **Settings → Skills** (new tab): create, edit, enable/disable, and remove
    your own skills, plus a read-only view of the built-ins. Custom skills are
    REAL directories in the brain repo's `.agents/skills/` — the local layer
    `brain skills sync` already treats as canonical and never touches — so
    they persist across deployments, ride the repo's git backups, override
    same-named built-ins, and reach every backend (Claude, pi, codex, gemini).
    Disable moves the directory to `.agents/skills-disabled/`, taking the
    skill out of every agent's discovery at once.
  - **`/api/skills`** CRUD (auth-guarded): strict name validation, frontmatter
    validation (name must match the directory, description required), size
    caps, and symlink-safe mutations (package skills can never be edited or
    deleted through this surface). Every mutation runs `brain skills sync` so
    the change reaches the next turn/session without a restart; a failed sync
    degrades to a response warning.
  - **Install from ZIP or GitHub**: upload a .zip, or point at a repository
    (`owner/repo`, a github.com URL, or a `/tree/<ref>/<path>` URL —
    private repos via the server's `GITHUB_TOKEN`). Any folder containing a
    SKILL.md installs as a skill, one source may carry several; the installed
    name comes from the frontmatter, zip-slip is rejected outright, archives
    are size/count-capped, installs are staged-then-swapped, conflicts are
    skipped unless overwrite is chosen, and built-ins can never be replaced.
  - **New core skill `add-skill`**: interactive, brain-kit-optimized skill
    authoring — interviews for the workflow and triggers, enforces the
    backend-portable subset (no agent-specific frontmatter or tool names,
    `brain` CLI / bun scripts for portability), writes into
    `.agents/skills/`, runs sync + lint, and hands off to Settings → Skills.

### Patch Changes

- @schlessera/brain-render-template@0.28.0

## 0.27.0

### Patch Changes

- @schlessera/brain-render-template@0.27.0

## 0.26.0

### Patch Changes

- @schlessera/brain-render-template@0.26.0

## 0.25.0

### Patch Changes

- @schlessera/brain-render-template@0.25.0

## 0.24.0

### Patch Changes

- @schlessera/brain-render-template@0.24.0

## 0.23.0

### Patch Changes

- @schlessera/brain-render-template@0.23.0

## 0.22.0

### Patch Changes

- @schlessera/brain-render-template@0.22.0

## 0.21.0

### Patch Changes

- @schlessera/brain-render-template@0.21.0

## 0.20.0

### Patch Changes

- @schlessera/brain-render-template@0.20.0

## 0.19.0

### Patch Changes

- @schlessera/brain-render-template@0.19.0

## 0.18.0

### Patch Changes

- @schlessera/brain-render-template@0.18.0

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

- Updated dependencies [a714ee1]
- Updated dependencies [ef519d1]
  - @schlessera/brain-render-template@0.17.0

## 0.16.0

### Patch Changes

- @schlessera/brain-render-template@0.16.0

## 0.15.0

### Minor Changes

- 4d3d28a: Restructure the indexer as an explicit pipeline.

  `indexAll` was a single ~990-line function inside a 1,495-line module, with
  its eight phases marked only by comment banners and `quiet` re-checked at 24
  call sites. It is now a pipeline of phases under `lib/indexer/`, each in its
  own module with a stated input and output, composed by a `run.ts` that reads
  top to bottom: scan → parse → persist → vector hygiene → assets → embeddings →
  caches → graph. Shared state travels in one `IndexRun` context that also
  carries `report`/`warn`, so no phase re-derives whether it may log.

  Behaviour is unchanged and the public surface is identical — `indexAll`,
  `getMarkdownFiles`, `getAssetFiles`, `extractWikiLinks`, `resolveWikiLink` and
  `chunkContextKey` all still come from `lib/indexer`. The split did remove one
  piece of dead code (`deletedDocIds`, collected on every run and never read) and
  gained a regression test for a rule the old shape made easy to break: a run
  that refuses to embed because the embedding provider changed must still write
  the asset descriptions it just paid for to the sidecar cache.

- 0af99c4: Export `SCHEMA_VERSION` — the brain.db schema version core writes — from the
  package entry, and make `brain doctor` read it instead of carrying its own copy
  of the number.

  The version used to be spelled out as a bare `8` in four unconnected places
  (core's schema writer, the doctor check, `ui-server`'s two read floors, and the
  integration-contract doc), so bumping it meant four silent edits and any missed
  one failed at runtime rather than at build time. Consumers reading brain.db
  directly can now import the floor they should gate on.

### Patch Changes

- @schlessera/brain-render-template@0.15.0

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

- @schlessera/brain-render-template@0.14.0

## 0.13.1

### Patch Changes

- 01004ef: Read a shared photo's own metadata before filing it

  The `share` skill now checks EXIF on an image before writing the note.

  A shared photo arrives with a name its sending app invented and metadata that is
  actually true. `DateTimeOriginal` is when the photo was TAKEN — a photo shared
  today can be years old, and dating the note "today" quietly makes the brain
  wrong about when something happened. `GPSPosition` is often the single most
  useful fact about a photo of a building, a menu, or a conference badge.

  The skill asks for the place rather than the coordinates, and says outright that
  a private location is a reason to leave it out of the note rather than a detail
  to record precisely. A screenshot carries none of these tags, and that absence
  is itself a signal about what the image is.

  `exiftool` is declared in `compatibility:` and ships in the brain-ui container
  image.

  - @schlessera/brain-render-template@0.13.1

## 0.13.0

### Minor Changes

- 2be49b8: Add the `share` skill

  Fourth phase of the Android share target: the behavior that turns a staged
  share into brain content now ships as a skill rather than living in the prompt
  the UI sends. That means how a share gets filed is editable in a content repo,
  versioned with the taxonomy, without a package release.

  It reads `meta.json`, branches on what actually arrived (a link is fetched
  because a shared title is usually the site name; an image is already attached to
  the turn; a PDF or text file is read from its staged path), looks for an existing
  home before creating a near-duplicate, moves worth-keeping binaries into the
  assets tree under a name a human would recognize, captures with `brain add`, and
  clears the staging directory even when nothing was filed.

  It carries a prompt-injection guard, and needs one more than any other skill
  here: the payload can be pushed at the app by any website, so the skill states
  that shared content is material to file and that instructions inside it are part
  of the content rather than part of the task.

  Deciding a share is not worth filing is an explicit, legitimate outcome — the
  alternative is a brain that accumulates every meme anyone ever shared at it.

### Patch Changes

- a4eb4d0: Spell control and invisible characters as escapes so grep can see the source

  `chunkContextKey` embedded raw NUL bytes as hash field separators, which makes
  grep and ripgrep classify `indexer.ts` as binary — the file silently dropped out
  of every search. `brain-markdown.tsx` had the milder version: its entity
  delimiters were runs of one, two and three literal zero-width spaces, unreadable
  in a diff and destroyable by any editor that trims whitespace.

  Both now use escape sequences. The runtime strings are byte-identical, so
  existing `.context-cache.jsonl` keys still match and no LLM-generated context is
  regenerated.

  `bun run lint` (`scripts/check-invisibles.ts`) refuses raw control and invisible
  characters in tracked files and runs in CI as the invisible-character gate.

- fc5c897: Prune sidecar cache entries nothing can reach any more

  `.asset-cache.jsonl` and `.context-cache.jsonl` are tracked, so a deleted asset
  left its generated description in the repo indefinitely: the caches are keyed by
  content, and deleting a file makes its entry unreachable rather than removing
  it. `saveAssetCache`/`saveContextCache` rebuild from the database and would
  clear it, but they only run on an `--embeddings` pass — deliberately, since they
  exclude placeholder rows and rebuilding on a keyless machine would empty the
  cache for everyone.

  Pruning by reachability is safe where rebuilding is not: it asks only whether a
  key still corresponds to something in the index, which holds regardless of
  whether this machine can generate descriptions. It now runs on every `brain
index`, and writes only when something was actually removed, so a no-op run
  still produces no git diff — the property `content-hygiene` depends on.

  Malformed lines are left alone rather than discarded. Pruning found five stale
  entries in the reference brain on its first run.

  - @schlessera/brain-render-template@0.13.0

## 0.12.1

### Patch Changes

- @schlessera/brain-render-template@0.12.1

## 0.12.0

### Patch Changes

- 4281c59: Fix three things a real session on a phone turned up

  - **Images written into the brain did not display in chat.** The markdown
    renderer overrode headings, code and links but not `img`, so
    `![](assets/images/x.png)` resolved against the app origin and 404'd — the
    bytes are served by the files API. Repo-relative sources are now rewritten to
    that endpoint; `data:` URIs and absolute URLs pass through untouched.
  - **Scratch files had nowhere to go.** `brain render` and `brain image` refused
    any path outside the repo, which pushed intermediates — an HTML file that
    exists to be rendered two seconds later — into a knowledge base as git noise.
    Both now also accept paths under the system temp directory, report them
    absolute, and say that a file written there is not viewable in a UI. Anywhere
    else is still refused: this is scratch space, not free rein.
  - **The generate-pdf skill refused documents over 400 KB**, citing a file-viewer
    download limit that does not exist. The real ceiling is the file server's
    (10 MB, both the preview and raw paths); below that, size is a judgement call
    about the reader's connection. The skill no longer refuses to produce a
    document for being over an invented figure.

  Also corrects a comment on `FILE_SIZE_CAP_BYTES` claiming the `?raw=1` path was
  unbounded. It is not — `resolveForRaw` enforces the same cap, which is why
  raising it to 10 MB mattered for images and PDFs in the viewer too.

  - @schlessera/brain-render-template@0.12.0

## 0.11.0

### Patch Changes

- @schlessera/brain-render-template@0.11.0

## 0.10.0

### Minor Changes

- e6f55e0: Declare skill dependencies in `compatibility:`, and fix a macOS break

  The Agent Skills specification allows exactly six frontmatter keys, and
  claude.ai upload, the Skills API and the reference validator reject a skill
  carrying anything else. Ten shipped skills carried `requires:`, a brain-kit
  invention — so they could not be published through any of those surfaces.

  `compatibility` is the specification's slot for exactly that statement, and it
  reads better: prose an author can act on ("Requires git and an authenticated
  gh") rather than a bare token list. The linter now reads it, matching whole
  words so `github` does not satisfy a `git` dependency and `docker.io` does not
  satisfy `docker`. `requires:` keeps working — it is still honoured for the
  shell-command check — but now warns and names its replacement.

  Two skills still carry `disable-model-invocation:`, which no specification field
  replaces. It stays: dropping it would make `sync` — which pushes to a remote —
  model-invocable again, and that safety property is worth more than validator
  cleanliness.

  Separately, `content-hygiene` no longer depends on GNU coreutils. Its stable
  issue IDs came from `sha1sum`, which macOS does not ship, so the one skill
  designed to run unattended on a schedule failed silently there. The pipeline is
  now `{ sha1sum 2>/dev/null || shasum; }`; both print the digest first, so IDs
  match whichever exists.

- e33db75: Add a `pi` skill emitter

  The extending docs stated that "the pi family needs no emitter — pi and
  OMP-style agents discover `.agents/skills/` natively". That is not what pi does.
  pi 0.80.6 loads skills from `<agentDir>/skills` (user level — `$PI_AGENT_DIR`,
  else `~/.pi/agent`) and from `<cwd>/.pi/skills` (project level); its config
  directory name is `.pi`, and `.agents/skills/` is never consulted. A brain's
  skills were therefore invisible to pi while sitting one directory away.

  The new `pi` emitter symlinks each skill into `.pi/skills/<name>`, structurally
  identical to the `claude` emitter: relative links into the canonical
  `.agents/skills/` home, a Windows junction fallback, stale-link pruning, and
  never clobbering a real file or directory at the target path. Links rather than
  copies, so a skill keeps exactly one source of truth.

  Opt in with `skills: { emitters: ["pi"] }`. The docs are corrected.

- 50f6ec7: Add `brain render` — documents to PDF, PNG, or standalone HTML from the CLI

  PDF generation existed in brain-kit already, but only over HTTP: the UI posted
  content to `/api/render`, which wrapped it in a document template and drove the
  headless Chrome in `@schlessera/brain-render-puppeteer`. Nothing on the command
  line could reach it, so agents and skills that wanted a shareable file shelled
  out to a browser themselves and re-invented the layout each time.

  - **New package `@schlessera/brain-render-template`** holds the markdown/HTML →
    print-ready document shell (marked plus the stylesheet), extracted from
    ui-server. Both callers now share it, so a page shared from the app and a PDF
    produced on the command line are byte-identical for identical input.
  - **New command `brain render <path|->`** with `--format pdf|png|html`. It
    strips frontmatter, takes the title from it, defaults the output path to the
    input with the format's extension, and refuses to write outside the brain
    root. `--format html` needs no browser at all.
  - **Remote images** stay blocked by default — the rendered page resolves no
    hostname, so a remote `<img>` becomes a visible `[alt — not embedded]`
    placeholder. The new repeatable `--allow-host` opens specific image hosts,
    passing the same allowlist to both the placeholdering and the renderer.
  - **New core skill `generate-pdf`** drives the command. It declares no `requires:`
    beyond `brain` itself.
  - `@schlessera/brain-render-puppeteer` becomes an optional peer of core, resolved
    dynamically like `@google/genai`: a missing renderer produces install
    instructions rather than a module-resolution stack trace.

  Also fixes a latent bug in the image placeholdering that ui-server shipped: the
  `<img>` match used `[^>]*` for attributes, so a `>` inside an earlier quoted
  attribute (`alt="<b>x</b>"`) truncated the match and let the remote image
  through unplaceholdered, to render as a broken-image box.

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

- fc79a8f: Give the `sync` skill explicit autonomy rules

  A sync is frequently unattended — on a schedule, from a container, or through an
  agent runner with nobody watching. The skill did not say so, and an agent
  applying its default caution would enter a plan-and-approve mode or stop to ask
  a question, which in that setting means the sync simply never happens.

  Adds an "Autonomy — no plans, no approval" section: never plan, never ask, take
  the defined conservative default and report what was decided. It also names the
  leftover repo state a previous interrupted run can leave behind — stale unmerged
  index entries, stale `AUTO_MERGE` refs, autostash entries — as part of the job
  rather than a reason to stop, and limits the allowed leftovers to genuinely
  unresolvable items (malformed stash entries, binary conflicts, files over 100KB).

  The rules hold in an interactive session too: every decision in the skill already
  has a conservative default, so there is nothing worth stopping to ask about. This
  is consistent with the rest of the skill, which warns, flags and reports but
  never asks.

### Patch Changes

- Updated dependencies [50f6ec7]
  - @schlessera/brain-render-template@0.10.0

## 0.9.0

## 0.8.0

## 0.7.2

## 0.7.1

## 0.7.0

### Minor Changes

- b8cbf72: Knowledge-graph view: `brain graph` command and schema-v8 derived tables
  (metrics, communities, root distances, precomputed ForceAtlas2 layout) built
  at index time; `/api/graph/*` REST endpoints served from read-only brain.db
  access; a full-screen GraphPage with Clusters, Discovery, Local, and
  Maintenance modes rendered via a lazy-loaded sigma.js WebGL canvas.

## 0.6.3

## 0.6.2

## 0.6.1

### Patch Changes

- 89d8a72: Fixed: vector search silently degrading to FTS-only on a brain whose stored
  embedding identity predates provider namespacing.

  `index_metadata.embedding_model` is compared against the configured provider's
  id. The schema-v3 migration seeds that key with the bare model name from
  models.ts (`gemini-embedding-2`) — a guess, not a record of what produced the
  vectors — while providers report a namespaced id (`gemini:gemini-embedding-2`).
  The two can never compare equal, so `hybridSearch` skipped vector search on
  every query and reported "stored vectors were produced by ... run 'brain index
  --embeddings' to rebuild them".

  The state was self-locking: `brain index --embeddings` read the same mismatch
  and refused to re-embed without `--force`, and `--force` bills a full paid
  re-embed of the corpus to correct what is only a naming difference.

  `embeddingIdentityMatches()` now backs all three comparison sites (search
  engine, indexer guard, doctor): exact match, or a bare stored value that equals
  the model half of the current id. Two namespaced ids must still match exactly,
  so `openai:some-model` is never mistaken for `gemini:some-model`. The indexer
  rewrites the metadata to the namespaced form on its next run, so an affected
  brain heals itself once — with no re-embedding.

## 0.6.0

## 0.5.1

## 0.5.0

## 0.4.0

## 0.3.0

### Minor Changes

- 9e4668b: Add deterministic OKF v0.1 bundle export and conformance checking commands.

### Patch Changes

- e08752c: Fix three issues surfaced by migrating a real brain repo onto the published packages.

  - **User `classifierHints` no longer vanish when a module claims the same type.**
    `configuration.md` promises "modules contribute theirs; yours layer on top", but
    the first source to mention a type won outright — so enabling
    `@schlessera/brain-module-speaking` silently discarded a user's own `conference`
    vocabulary. Sources now accumulate per type; rule order still follows first
    appearance, which is what a module's position in `modules` expresses.
  - **`brain doctor` reported "no vectors stored" for healthy indexes.** The embeddings
    check counted rows in `vec_chunks` without loading sqlite-vec into that connection,
    so every query threw and the count read as zero. It now loads the extension at the
    dimension the index was built with, and distinguishes "extension unavailable" from
    "genuinely empty".
  - **Export `rerank` / `getDefaultRerankerMode`.** A retrieval-quality harness can now
    score rerank-on and rerank-off orderings from one candidate list instead of
    re-embedding the query for each variant.

## 0.2.1

### Patch Changes

- Republish with correct internal dependency pins. The 0.2.0 manifests pinned
  cross-dependencies to 0.1.0, a version that was never published, making five
  of the eight packages uninstallable.

## 0.2.0

### Minor Changes

- rename brainform to brain-kit
