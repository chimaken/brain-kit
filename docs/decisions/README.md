# Decisions

Why things are the way they are. One short file per ruling, each carrying the
alternatives that were rejected and the measurements that decided between them
([short immutable records](short-immutable-records.md)). The older umbrella
records that grew one section per change are frozen as history.

A decision record is not a status file. Nothing here says what is done or what
is next — that is the issue tracker's job, and
[`docs/process/github.md`](../process/github.md) says how it does it. These
files answer a different question: *if I am about to change this, what did
somebody already learn the hard way?*

| Record | What it decides |
| --- | --- |
| [apify-actor-approval.md](apify-actor-approval.md) | Actor-scoped approve once/always/deny, credential-extraction scanning, shared Apify/turn spending and module availability; supersedes qualified-build admission. |
| [github-actions-ci.md](github-actions-ci.md) | GitHub Actions as the sole CI provider, with preserved automatic/local guarantees and safe fork execution. |
| [ci-utility.md](ci-utility.md) | Complete affected hosted proof, cheap local feedback and concurrent ready-PR scheduling without removing tests or blocking unrelated merges. |
| [ci-evidence.md](ci-evidence.md) | Permanent append-only CI measurements, monthly versioned records, pinned-issue delivery, daily/weekly cadence and job-scoped publication permissions. |
| [tooling-test-root.md](tooling-test-root.md) | Why tests of `scripts/` and the workflows run from their own root only when the tooling changes, and why pruning a redundant test needs only a coverage justification outside security and containment. Supersedes the removal proof of test-health.md. |
| [test-health.md](test-health.md) | Why existing tests are kept in shape by a recurring scripted audit that lands unreviewed per-package batches behind mechanical proof, with its ledger on a separate ref and a full-pass wrapper that adds only scale. |
| [symbol-citations.md](symbol-citations.md) | Why code is cited by symbol and path rather than line, checked by `bun run lint` on every PR, with commit-pinned permalinks for history. Supersedes the line-range citation rule. |
| [short-immutable-records.md](short-immutable-records.md) | Why each ruling is one short file that is never edited, umbrella records are frozen, and current behaviour lives in living specs and a current-state contract. |
| [daemon-rule-package-split.md](daemon-rule-package-split.md) | Why the local CLI and core never need a daemon while the optional governed mode's root storage service ships in its own host-runtime package, and why Apify leaves `brain-common` (Re-ruling 7). |
| [incremental-build.md](incremental-build.md) | Why a repeat `bun run build` reuses a package whose recorded fingerprint of its inputs and outputs still matches, what the fingerprint covers and how it fails closed. Supersedes part of ci-build-cache-removal.md. |
| [ci-build-cache-removal.md](ci-build-cache-removal.md) | Why the dormant isolated CI build cache was deleted rather than qualified, and what replaces it. Supersedes isolated-ci-build.md. |
| [tsc-build-references.md](tsc-build-references.md) | Why build configs drop the `"bun"` condition and read siblings' emitted `.d.ts` through incremental `tsc -b` project references, what the three-package pilot measured on TypeScript 6.0.3, and what the repo-wide rollout must adjust. |
| [lease-retirement.md](lease-retirement.md) | Why the client-side integration lease and its commands retired once the merge workflow had merged real PRs, what replaced its readers, and why one landing may be a merge commit. |
| [red-main-record-ref.md](red-main-record-ref.md) | Why the red-main record moved from the reservation ref to its own ref, how the current record carries over, and how a write from an older checkout is kept. |
| [merge-queue.md](merge-queue.md) | Why real merges queue FIFO with `queue: max` while dry runs use a per-run group and stale queued PRs auto-refresh via a verified clean merge of `main` (#5620). Amends server-side-merge.md and lease-retirement.md. |
| [merge-workflow-expedited-fixes.md](merge-workflow-expedited-fixes.md) | Why the expedited red-main fix path runs in the merge workflow from the same code as `integrate.ts`, and why the merge app's token carries Actions write. Amends server-side-merge.md. |
| [server-side-merge.md](server-side-merge.md) | Why merges queue in one concurrency-serialized GitHub Actions workflow that runs the same gates as `integrate.ts` and squashes with an app token, why the CI workflows share composite actions, and how the client-side lease retires (Re-ruling 10). |
| [shared-ci-build.md](shared-ci-build.md) | Why one CI job builds every package once and the packaging, browser, layout, endurance and browser-repetition jobs unpack its archive instead of compiling again. |
| [hosted-proof-topology.md](hosted-proof-topology.md) | Why main and exhaustive runs use eight unit partitions, layout four shards and `runtime_host` one job per native proof, with the measurements that decided it. Supersedes three sentences of ci-utility.md and amends the #5177 layout ruling. |
| [isolated-ci-build.md](isolated-ci-build.md) | Superseded historical record: the dormant fixed CI build operation, its activation deferral and ordinary-build fallback. |
| [tag-aliases.md](tag-aliases.md) | No-go for the tested semantic alias pipeline: Jev recognizes the aliases, but candidate retrieval misses one found by the shipped audit skill. |
| [example-corpus.md](example-corpus.md) | Odysseus as the sole example world across core, CLI, docs and presentation; separate technical representations and historical evidence. |
| [design-kit.md](design-kit.md) | The design kit and the chat surface: D1–D53, dated. Component API, tokens, the light theme, the accessibility gate, the in-chat tool contracts, the classification pass, how the bridge tools reach the model, what a model-authored link may show, the follow-ups a model may offer, recoverable turn failures, the navigation, session-tracker and per-session draft design, ghost-text loading, and offline continuity with committed recording boundaries and measured browser limits. |
| [public-website.md](public-website.md) | Why the product site uses static Astro, canonical Markdown with stable routes and verified automatic repository-controlled GitHub Pages updates. |
| [public-visitor-paths.md](public-visitor-paths.md) | Why outbound visitor paths coexist with optional Buttondown release signup, and how the selected form, confirmation, cleanup and manual sending remain separate from launch authorization. |
| [subject-baseline-isolation.md](subject-baseline-isolation.md) | Why incumbent composed-story pixels use a separate browser after failure captures were measured to change the actual mono fallback. |
| [deterministic-baseline-raster.md](deterministic-baseline-raster.md) | Why every Chromium browser project draws grayscale text and the subject baselines are captured at full painted scale, after both flipped between `browser_determinism` passes (#5291). |
| [visual-fonts.md](visual-fonts.md) | Why every native browser project loads and verifies checksum-pinned design faces before baseline comparisons. |
| [contact-card-facts.md](contact-card-facts.md) | Why complete ContactCard fact keys share a capped growing column, how supplied minimum widths behave, and why glyph measurements and fitting captures govern the layout. |
| [approval-capture-raster.md](approval-capture-raster.md) | The original one-channel underline mismatch, bounded native non-reproduction controls and why strict equality and causal limits remain. |
| [feature-captures.md](feature-captures.md) | Why public feature assets use curated real sources, explicit crops and font/build provenance, with separate runtime evidence for behavior claims. |
| [hardening.md](hardening.md) | The 2026-09-06 layer review's fixes: the origin policy, the sessions epoch, subprocess environment filtering, the shared bridge tools, self-describing backends, and why they shipped in that order. |
| [proportionate-containment.md](proportionate-containment.md) | Why a fail-closed guard restricts only what is uncertain, runs restricted before refusing, recovers automatically when no judgment is needed and records its cause; the checklist every new guard answers. |
| [container-privilege.md](https://github.com/schlessera/brain-hosting-template/blob/main/docs/decisions/container-privilege.md) (in brain-hosting-template) | How the server and the agent are separated in the deployment container, and the two measurements that decided it. Supersedes hardening.md's decision 8. Moved to the hosting template, which builds the container (#303). |
| [session-handoff.md](session-handoff.md) | Why handoff to any available profile creates a new linked session seeded with a reviewed handoff, why preparation is a nonpersistent run on the source, and how a handoff key keeps an uncertain send from creating a second session. |
| [answer-delivery.md](answer-delivery.md) | Why the four ask answers are saved on the device, sent with a submission id and shown as answered only on the host's receipt; one card per request, the tool_use id as its identity, and the foreground liveness probe (#910). |
| [session-principals.md](session-principals.md) | Why a session carries a named, revocable identity instead of one global cookie epoch, and why device-local partitions use stable account identity with explicit auth-loss and sign-out rules. |
| [async-collaboration.md](async-collaboration.md) | Why Queue and Actions form one complete autonomous v1: containment before enabling, operational/content ownership, reservations, deterministic resolution and the existing Actions destination. |
| [scheduled-tasks.md](scheduled-tasks.md) | Why scheduled work uses one Queue path, bounded recurring approval, Markdown definitions with host-owned runtime state, occurrence limits, catch-up/recovery and authenticated consumer contracts. |
| [policy-write-boundary.md](policy-write-boundary.md) | Why every agent writer enters an isolated worker before initialization, authoritative edits use bounded server validation with existing approvals, and initial backend hosting requires verified Linux or qualifying WSL2 profiles. |
| [worker-writable-areas.md](worker-writable-areas.md) | Why hosted workers get `.brain/scratch/`, an existing `workspaces/`, turn temp and per-turn XDG directories as their named writable areas while HOME stays read-only, how pre-existing hard links and redirects are refused, and why the agent's note is generated from the same layout as the mounts. |
| [state-boundary-admission.md](state-boundary-admission.md) | Why governed admission proves state isolation by filesystem or Btrfs subvolume identity where one exists and falls back to the directory walk otherwise, with the two refuted shortcuts and synchronous-maintenance non-coverage (#4301). |
| [container-fresh-proc.md](container-fresh-proc.md) | Why the agent worker keeps a fresh `/proc` in a container rather than binding the container's or dropping its PID namespace, what Docker must allow at each launcher step, and what `systempaths=unconfined` costs. |
| [storage-guidance.md](storage-guidance.md) | Layered bounded capacity history, qualified exhaustion scenarios, warning recovery and owner-only Critical notifications. |
| [native-brain-storage.md](native-brain-storage.md) | Why hosted governed mode requires short-lived native Btrfs checkpoints, changed-only retained undo and a separately bounded managed store. |
| [journal-database.md](journal-database.md) | Why the turn journal keeps its tables in its own SQLite file beside `DB_PATH`, so its capacity is the file's page count with no walk; how the tables move on start and steering events replay. |
| [reference-source-acquisition.md](reference-source-acquisition.md) | Why shared reference source uses anonymous-only public domains, grant-gated private domains, separate validation and refresh clocks, two-operation single-flight admission and reader-protected LRU eviction. |
| [reference-source-grants.md](reference-source-grants.md) | Why private reference acquisition requires an owner-managed grant of brain, principal, repository prefix and named host credential, checked live at every use. |
| [reference-pool-accounting.md](reference-pool-accounting.md) | Why the reference pool is a separate simple-quota Btrfs volume charged by unique `disk_used`, with write-time kernel limits, physical reservations, a shared headroom ledger and reclamation-gated credit. |
| [managed-worktrees.md](managed-worktrees.md) | Why managed reference worktrees snapshot authorized source, reach a worker only through a covered generation of the same principal, renew only on explicit activity, survive expiry while their worker lives and record cleanup facts without deleting anything. |
| [reference-worktrees.md](reference-worktrees.md) | Why read-only shared source and centrally managed governed worktrees use separate authority/freshness clocks, an actual-allocation Btrfs budget and preservation-aware cleanup. |
| [governed-writable-workers.md](governed-writable-workers.md) | Why interactive and voice turns write the brain directly again inside the worker: the four guardrail classes, in-brain policy read-only to agents, protected paths with self-bound ancestors, the per-turn journal with revert, budgets, scope caps, egress, the three write areas and roadblock tracking. Supersedes parts of policy-write-boundary.md. |
| [session-safety-reviews.md](session-safety-reviews.md) | The prospective G6 supersession: finalized individual owner verdicts, complete detector coverage, separate future source/recipient trust, bounded evidence, live revision checks and protected publication. |
| [action-notifications.md](action-notifications.md) | Why Action notices use fixed cross-thread batches, client-local quiet/digest schedules, new waiting episodes and durable per-destination submission/coverage history. |
| [hygiene-review.md](hygiene-review.md) | Why async hygiene review orders eligible findings by severity/known urgency, merges equivalent source reports and invalidates dispositions only on relevant evidence changes. |
| [agent-observability.md](agent-observability.md) | Runs, spans, the Activity surface, the failure inbox and the digest. |
| [sqlite-read-only-app-connection.md](sqlite-read-only-app-connection.md) | Why the hosted app's own SQLite connection is read-only once its write worker opens, so it never races the worker for the WAL file, and why `takeTurns` and the app-write audit were retired (Re-ruling 6). Supersedes part of sqlite-write-worker.md. |
| [sqlite-write-worker.md](sqlite-write-worker.md) | Why journal, Activity and native-lease commits run at `synchronous=FULL` on a per-database write worker thread, in submission order, while the event loop awaits them. |
| [cost-tracking.md](cost-tracking.md) | List price versus effective cost, and why unknown cost is never rendered as zero. |
| [apify-capability.md](apify-capability.md) | Explicit Apify activation and discovery consent, pinned upstream evidence, and the selected bounded execution contract. |
| [google-workspace.md](google-workspace.md) | Why Gmail and Google Calendar reach hosted turns only through governed host tools over Google's Workspace MCP servers: per-call effect classes, structured reads that do not taint, session allowances, the G5/G6 amendment, standalone limits, integration-branch delivery, Google's data rules and its read approvals. |
| [google-standing-approvals.md](google-standing-approvals.md) | Private shared Google approval storage and session-allowance continuity through safety changes. |
| [external-compute.md](external-compute.md) | Why external compute is a public `ComputeProvider` seam with explicit provider instances, host-owned job lifecycle, finite leases, unknown-cost admission and Boat as a separate first package. |
| [design-feedback.md](design-feedback.md) | The design defects building the kit found, the measurement behind each, and the ruling that settled it. Cited by section number from `packages/ui-kit` source. |
| [geo-operations.md](geo-operations.md) | Why one independent concrete geo library owns shared operations, with strict travel compatibility and explicit recovered-track evidence. |
| [geo-admission-lock.md](geo-admission-lock.md) | Why geo admission is an OS-reclaimed SQLite lock (`bun:sqlite` under Bun, `node:sqlite` under Node) that a crashed owner releases by dying; supersedes geo-operations.md's lock paragraph (Re-ruling 8). |
| [map-geometry.md](map-geometry.md) | Why `MapView` draws committed OpenStreetMap geometry rather than fetching tiles, and how the `map` block draws places the model names on the same geometry. |
| [voice-permission.md](voice-permission.md) | What a tool approval is in a spoken conversation: the voice tool posture, why voice may refuse but never grant, and what that shares with the restricted execution profile. |
| [chat-attachments.md](chat-attachments.md) | Generic composer attachments: one source-to-processing pipeline, filesystem originals owned by acknowledged drafts and conversations, the 10/25 MB/50 MB envelope inside a 1 GiB pool, one-hour and seven-day cleanup, and a shared local reader delivering PDF/text contents on demand; policy approved before implementation. |
| [chat-history-deletion.md](chat-history-deletion.md) | Authenticated own-chat local deletion, permanent minimized replay fences, retained independent records and accepted backup limits; policy approved before runtime implementation. Typed chats record a content-free creation owner, distinct from the dialogue owner, with no legacy backfill (#3337). |
| [live-conversation.md](live-conversation.md) | Why Gemini Live and OpenAI GPT-Live share one host-owned conversation interface; the October 29 continuous-capture and bounded audible-recovery direction supersedes routine Resume requirements without certifying runtime readiness. |
| [dictation-speech.md](dictation-speech.md) | Why external dictation providers reach the real server by value, how explicit selection and matching client registration work, what conformance freezes at 1.0, why saved audio uses explicit server-side transcription with permanent classified receipts, and how several dictation providers (including Gemini Transcribe Live) are registered, chosen and frozen per take and upload. |
| [public-export-boundary.md](public-export-boundary.md) | Why public exports were reduced before 1.0 instead of frozen, what ordinary and `/internal` entry points promise, how signature-reachable types are checked, and the migration for every removed or moved import. |
| [backend-authoring-toolkit.md](backend-authoring-toolkit.md) | The supported permission toolkit, reachable types, internal policy inventory and migration under the Q1/Q2 rulings. |
| [confirm-patterns.md](confirm-patterns.md) | Why a nonempty confirmation-pattern list with no valid regex rejects backend initialization, while explicit empty lists and mixed valid/invalid lists retain their meaning. |
| [provider-history.md](provider-history.md) | Why the tools, system prompt and earlier messages sent to a model provider stay byte-identical across a session's turns, why internal data never enters that history, and the keyless guard that checks it. |
| [claude-code-runtime.md](claude-code-runtime.md) | Which Claude Code binary the Claude backend runs (the one the Agent SDK ships, pinned by the lockfile), why the server records the version that ran, and how the behaviours measured against one version are re-checked when it moves. |
| [turn-surface-routing.md](turn-surface-routing.md) | Why the fresh four-arm Sonnet 5.5/Jev comparison retains the shipped tool and skill surface, including actual token/cache counts, repeated tool misses, latency spread and bounded scoring limits. |
| [triage-classifier.md](triage-classifier.md) | Why Jev's four-way route Choice at a 0.4 floor is the T1 triage classifier, why the decomposed Noul arm is rejected, and how the floor was calibrated against a Sonnet 5.5 baseline that lost a batch. |
| [audit-repair-suggestions.md](audit-repair-suggestions.md) | Why `audit --fix` suggestions should come from registered repair capabilities: the current completion prompt scored below the providerless text and never recognized a repairable finding. |
| [candidate-extraction.md](candidate-extraction.md) | Why code plus Jev does not replace research extraction: it invents event-end field values and the calibrated floor drops announced contacts. |
| [mechanical-hygiene.md](mechanical-hygiene.md) | Why conservative date and Status-table repairs belong in CLI code: the lean skill/code/Jev comparison, source-byte quality, vetoes and limits. |
| [propagation-triage.md](propagation-triage.md) | Why Jev can filter propagation review on supplied source context in the authored comparison, with and without explicit diffs, while uncertainty labels and date-only acknowledgements remain separate. |
| [smart-capture.md](smart-capture.md) | What the lean comparison supports for bounded capture routing, vocabulary tags and literal writes, and where the small authored sample stops. |
| [routing-only-capture.md](routing-only-capture.md) | Why the routing-only smart-capture split is a no-go as frozen: code plus Jev made no wrong-target append but fell below the shipped skill on type and target, and the tool-less tag step over-tagged within the vocabulary. |
| [import-enrichment.md](import-enrichment.md) | Why import Stage 3 retains the combined skill call: Jev's tag F1 and damaged-input safety gains do not offset lower type accuracy and accepted coverage at the measured input framing and floor. |
| [opportunity-lifecycle.md](opportunity-lifecycle.md) | Why explicit opportunity lifecycle updates warrant scoped command development: fewer unwarranted writes and consistent repetitions, with equal quality under relaxed rubrics and two prototype defects to fix. |
| [speaking-lifecycle.md](speaking-lifecycle.md) | Why the lean speaking comparison rejects unattended Jev updates: target-selection misses and false acceptances lose field quality against the shipped skills and explicit-owner updates. |
| [job-fit.md](job-fit.md) | Why the lean Jev job-fit candidate is not adopted: improved keyword scoring still permits unsupported eligibility and falsely excludes a quoted restriction. |
| [canonical-conflicts.md](canonical-conflicts.md) | Why the tuning-calibrated Jev conflict pass is a no-go: it avoids false reports but loses Role/Status recall; the favorable unfiltered held-out answers do not license changing the floor. |
| [interpreted-briefing.md](interpreted-briefing.md) | No-go for Jev-selected Haiku briefings: synthesis adds omissions, invented counts and clock confusion despite repeatable Choice labels. |
| [bounded-multi-read.md](bounded-multi-read.md) | Why a bounded `brain_read_many` is a distinct tool justified by caps, versions and completeness rather than savings: same-content batches measured larger than parallel reads, the exact contract #3642 builds, and real-model usability left unmeasured. |
| [measurement-archive.md](measurement-archive.md) | Why historical measurement outputs and spikes live on a commit-pinned archive branch while active fixtures and goldens stay in place, with the file-level inventory behind #1385. |
| [experiment-tier.md](experiment-tier.md) | Why measurement-harness tests live under `experiments/`, outside product discovery, with the file- and assertion-level inventory behind #1386. Its release gate is superseded by experiment-release-decoupling.md. |
| [experiment-release-decoupling.md](experiment-release-decoupling.md) | Why the experiment tier runs on demand and no longer gates `bun run release`, and why the tag tooling is checked before the first publish. |
| [runtime-requirements.md](runtime-requirements.md) | Why package ranges and package/host runtime minimums compose, which loaded/executed identities are checked, how unknown versions and overrides behave, and why compatibility stays separate from measurement. |
| [codex-subscription-auth.md](codex-subscription-auth.md) | Why pi and the Codex CLI use separate ChatGPT OAuth grants, the source-based no-sharing ruling, and the observed separate-login limits. |
| [session-prompt-context.md](session-prompt-context.md) | Why the exact session append is retained, changed facts use owned new-tail context, and replay preserves the actual user text. |
| [pi-endpoint-routing.md](pi-endpoint-routing.md) | Why declared built-in pi models use the configured inference runtime, native per-request authentication endpoints take precedence, and the routing migration requires real adapter destination proof. |
| [reranker-activation.md](reranker-activation.md) | Why model judgment requires persistent opt-in across search entry points, why credentials and modes cannot enable it, and why the measured Jev provider and seam remain available. |
| [gemini-agent-contract.md](gemini-agent-contract.md) | Why Gemini embeds the single installed contract, how migration preserves user text and refuses ambiguous markers, and why sync leaves exact root/nested instruction conflicts for judgment. |
| [graph-ranking-signal.md](graph-ranking-signal.md) | Why the link graph does not move search results: a boost on the current-focus document's neighbours, measured on the keyless goldens, rewards structural hubs and leaves the class it was meant for unchanged. |
| [multi-root-graph.md](multi-root-graph.md) | No-go for a multi-root `brain_graph`: measured shared work and duplicate content are small, provenance costs back most of the saving, and one shared output budget needs a fairness rule that independent parallel calls do not; the single-root gaps it found are separate candidates. |
| [multi-query-search.md](multi-query-search.md) | No-go for a multi-query `brain_search`: parallel calls already group into the same provider requests, deduplication can fold only query-independent fields and grows disjoint answers, and one shared budget loses evidence that per-call budgets keep; path scope for single-query search is the separate candidate it found. |
| [deterministic-sync.md](deterministic-sync.md) | Why `brain sync` runs without an agent: a pull that finishes pending merge state first (#328), deterministic merge strategies built from verbatim blocks, Jev for two fixed-answer judgments under D42's rules with an order-consistency check, keep-both as the unjudged default, and what stays with the agent. |
| [html-preview-sandbox.md](html-preview-sandbox.md) | Why an HTML file's script runs in an opaque origin from a sandboxing CSP and iframe, why the browser rather than the cookie is the API barrier, and the two navigation risks accepted in #1084. |
| [http-api-boundary.md](http-api-boundary.md) | Why independent HTTP APIs and supported SDK dependencies have explicit contracts while paired UI transports remain internal. |
| [supported-inputs.md](supported-inputs.md) | Why deliberately supported configuration and module formats protect meaning, validation, precedence, defaults and explicit migration while storage internals remain internal. |
| [contract-versioning.md](contract-versioning.md) | How a change to the integration contract is versioned before 1.0: additive ships in a minor, breaking needs a ruling first, and the wire protocol is a machine contract now. |
| [embedding-eligibility.md](embedding-eligibility.md) | Why a type can retain keyword search while opting out of chunk contexts and vectors, how ordinary indexing reconciles policy changes, and why coverage counts eligible chunks. |
| [embedding-metadata.md](embedding-metadata.md) | Why type, status, tags and dates stay outside chunk embedding prefixes, preserving text-based vector reuse while metadata uses filters, keyword retrieval and ranking. |
| [stats-trends.md](stats-trends.md) | Why recorded corpus trends use one core-owned verdict, calendar windows, paired medians, conservative provenance and uncalibrated initial thresholds. |
| [backend-conformance.md](backend-conformance.md) | Why restricted-turn handling is mandatory for conforming backends, when safe rejection is valid, and how shared permission and descriptor tests prove it. |
| [exclusion-rules.md](exclusion-rules.md) | Why trailing-slash exact-file exclusions are rejected, and why directory checks apply only directory and segment rules even for programmatic callers. |
| [module-mcp-tools.md](module-mcp-tools.md) | Why a module may contribute namespaced MCP tools under the same compatibility policy as core's: how they are declared, named, validated and registered, why the tool set is fixed per server process (and what that means for a dormant module), who owes what compatibility, and why `jobs_review` is the first. |
| [module-renderers.md](module-renderers.md) | Why a module may contribute build-time-bundled content renderers for fences and file types, why diagrams are a versioned fence spec with computed geometry painted in brain-kit tokens, why every renderer meets one light/dark/print theme contract with print for every export, and the measurements that ruled out `<img>`-embedded SVG. |
| [module-instruction-ownership.md](module-instruction-ownership.md) | Why module instructions come from validated contributions with explicit region ownership, and why legacy mixed sections require migration before a toggle changes files. |
| [site-adapter-adoption.md](site-adapter-adoption.md) | Why all ten job boards use the evolved shared SiteAdapter and runner, with evidence-derived outcomes and domain metadata kept in jobs. |
| [scraping-politeness.md](scraping-politeness.md) | What a scraper does when a site's robots.txt and its API's capabilities disagree: robots.txt wins by intent as well as by letter, and only a written yes from the site overrides it. |
| [jobs-board-defaults.md](jobs-board-defaults.md) | Why jobs derives curated defaults and settings choices from one board policy, with explicit brain config and per-module JSON selections taking precedence. |
| [audit-markers.md](audit-markers.md) | Why `brain audit` reports TODO and VERIFY markers as one informational finding per document and kind, what `verification: unverified` means (and why there is no `verified`), why must-fix is errors plus warnings, and why broken links reuse the indexer's resolution. |
| [document-render.md](document-render.md) | How `brain render` makes a document worth sending: one stylesheet, component classes as the contract, kinds as recipes with skeletons, full documents injected into rather than nested, a footer in CSS margin boxes, a lint on every render, a linear HTML tokenizer, and why chrome-headless-shell is opt-in. |
| [index-query-api.md](index-query-api.md) | Why supported query results, a lazy optional core peer and root-bound hygiene queries replace direct SQL only after verified consumer migration. |
| [document-renderer-adapter.md](document-renderer-adapter.md) | Why core's DocumentRenderer is an internal adapter for its one optional Puppeteer dependency rather than a public renderer seam, with public rendering behavior and the Puppeteer API unaffected. |
| [renderer-budgets.md](renderer-budgets.md) | Why queue waiting, browser acquisition and rendering have separate deadlines, the cold-start measurements behind their defaults, and who owns late resources and shutdown. |
| [travel-module.md](travel-module.md) | Why travel owns journeys, trips and places, canonical visit identity and unknown values, and the explicit lossless speaking configuration migration. |
| [frontmatter-parsing.md](frontmatter-parsing.md) | Why every frontmatter parse goes through one cache-free helper, copied into each package that parses, with a lint gate instead of a convention. |
| [code-formatting.md](code-formatting.md) | Why the repository adopts `oxfmt` via a staged directory rollout starting with high-risk security/runtime directories, paired with citation sync and `.git-blame-ignore-revs`. |

## Writing one

Write a decision record when a choice **binds future work** — when a later
change that does not know about it would be wrong. Not for every design
discussion, and not for anything the code already says clearly.

What makes these useful is the part most records leave out:

- **The alternatives, and why each lost.** A record that only states what was
  chosen cannot stop the rejected option being proposed again next year.
- **The measurement.** Several decisions here exist because something was
  measured rather than argued: 486 of 486 coastline rings wound the same way; an
  accessibility gate giving 503 pass / 0 fail at `'todo'` and 497 / 6 at
  `'error'`; five comparison prompts producing zero tool calls after the prompt
  was rewritten twice, and the 108-turn A/B that found the tool had been
  invisible to the model in one of the two arms all along. Those numbers are
  the record — including when a later one corrects an earlier one.
- **The corrections.** When a decision turns out to be wrong, the entry is
  superseded in place with the correction underneath it. The pair is more useful
  than either half: the container privilege record (now in brain-hosting-template)
  exists because `hardening.md`'s decision 8 was written before the spike ran.

**One ruling, one short file, never edited after it merges**
([Re-ruling 2](short-immutable-records.md)). Aim for about 200 lines. A later
ruling that changes it is a new file that says what it supersedes, plus a dated
supersession pointer at the top of the old one; typo and link fixes are the only
other edits. Do not add a section to an umbrella record such as
[governed-writable-workers.md](governed-writable-workers.md) or
[ci-utility.md](ci-utility.md): those are frozen archives. What they describe
as current behaviour moves, piece by piece, into living specs (the guides under
`docs/` and the current-state [integration contract](../integration-contract.md)),
which are edited in place to say what is true now rather than logging each PR.

These files are inside the leakage gate, like the whole tree. Repo-relative
paths, and attribute a ruling to "the maintainer" rather than by name.

## Marking historical context and superseded decisions

Put a dated note beside the passage whose present tense has become historical.
A note at the top of a long record is easy to miss when a reader follows a
section link. Preserve the original passage, its measurements and its citations.

Each note names the affected passage, says what changed, and links to the
replacement guidance or implementation. Distinguish two cases:

- **Implementation context:** the code evolved or a planned fix landed, while
  the decision still binds. Say which claim describes the old implementation;
  do not call the decision superseded. The static-store audit in
  [design-kit.md](design-kit/state-architecture.md#corrections-that-change-the-plan) is an example.
- **Superseded decision:** a later ruling reverses the choice. Name the reversed
  decision and link to the replacement ruling. Hardening's
  [decision 3](hardening.md#key-technical-decisions) now points to the
  [principal decision](session-principals.md#key-technical-decisions).

For removed or changed code, verify the original evidence in git history and
link to its full commit SHA and actual line range. Link the replacement
separately. Do not move an old citation to unrelated current code; even the
original line number may have drifted before the recorded snapshot. A new
implementation note might look like this:

```md
> **2026-09-30 — Implementation context (the composer audit below).** The
> [historical call](https://github.com/schlessera/brain-kit/blob/06889f5622a8cf26c4f4961f541fa993e998c2f4/packages/ui-react/src/components/chat/composer.tsx#L205)
> used a static store. [Root isolation](https://github.com/schlessera/brain-kit/commit/6b57843a471fc48ca3aa446f168aaf624b50b221)
> replaced it. The isolation decision still binds.
```

A supersession note instead says which decision was reversed and where its
replacement binds. These are local reading aids, not status fields or progress
logs. When the record lives in another public repository, make the correction
there or link a concrete counterpart issue; do not copy it back into this tree.
Keep any necessary citation exception narrow and explained. A note or immutable
link does not exempt the rest of the record from the citation checks below.
A link with a line fragment passes the checker only as a GitHub permalink
pinned to a full 40-character commit SHA, which needs no exception.

## Citing code

([Re-ruling 1](symbol-citations.md).) A `path:line` citation goes stale
silently: when a PR inserts lines above cited code, the pointer comes to name
the neighbouring code, and a reader who follows it is told something
confidently wrong. So name the symbol and the file, and no line:

```md
(`enforcementHook`, `packages/ui-backend-claude/src/permission-hooks.ts`)
```

- **The anchor** is the code span immediately before the path, joined to it by
  a comma: a declaration's name, a `case "tool_denial"`, a distinctive phrase.
  Pick text that appears few times in the file (`async function send(` rather
  than `send`), because it is what the next reader searches for.
- **A shortened path** (`permission-hooks.ts`) is fine when exactly one file in
  the tree ends with it, or when the record names that file in full somewhere.
  Otherwise write the full path.
- **Historical "before" evidence** is a GitHub permalink pinned to a full
  40-character commit SHA, `https://github.com/schlessera/brain-kit/blob/<sha>/<path>`,
  with a line fragment if useful. It never
  drifts, so it needs no exception. When a change removes or reverses the code
  a record describes, link it that way; do not re-point the citation at code
  the record never described.

**`bun run lint` checks every citation under `docs/` on every PR**
(`scripts/checks/check-citations.ts`). A symbol-only citation passes while its file
exists and contains its anchor, so moving code within a file never fails a
merge, and renaming or deleting the symbol, or moving the file, does. It fails:

- **A `path:line` into a live tree file**, in a code span or in prose, and a
  line fragment in any link that is not a pinned permalink.
  `bun scripts/checks/check-citations.ts --write` converts each line citation whose
  file still contains its anchor; repair the rest by hand.
- **An anchor its file no longer contains**, and a path it cannot resolve.
- **A citation into a private repository**, in any spelling, including a
  pinned permalink, whatever an exception says: a public record never cites a
  repository outside the open-source project. `[brain-hosting-template]
  path:line` and `[brain-template] path:line` cite the project's other public
  repositories; they are accepted and not verified.

What it does not check: whether the record's claim about the code still holds;
citations inside fenced code blocks, which are examples and command output;
and source comments and repository-root documentation, which follow the same
convention without a gate. A line citation it cannot resolve (a dependency's
installed source, a quotation, code a record describes as it was before the
change it decided) fails unless `CITATION_EXCEPTIONS` in
`scripts/checks/check-citations.ts` lists it with its reason; an entry that no longer
matches a citation fails too. Prefer a pinned permalink to a new exception.
