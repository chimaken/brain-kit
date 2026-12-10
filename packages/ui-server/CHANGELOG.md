# @schlessera/brain-ui-server

## 0.45.1

### Patch Changes

- 50131d3: Close a native checkpoint's metadata reader before releasing the checkpoint when the turn journal's boot or idle preparation pass is aborted (`createNativeJournalObserver` in `native-journal-observer.ts`). Shutting down during that pass no longer waits for the native manager's 30 s operation timeout, because the checkpoint's release no longer waits for a handle this process still holds inside it (#5722).
  - @schlessera/brain-ui-sdk@0.45.1
  - @schlessera/brain-render-template@0.45.1
  - @schlessera/brain-geo@0.45.1
  - @schlessera/brain-common@0.45.1
  - @schlessera/brain-apify@0.45.1
  - @schlessera/brain-host-runtime@0.45.1

## 0.45.0

### Minor Changes

- 8e35d4c: Keep a turn's data tree on the managed native volume. A strict, voice or autonomous turn on managed storage now gets its data tree from the native manager, in an app-owned directory beside the live brain, and fills it by reflinks from its checkpoint, so concurrent turns no longer each hold a full copy of the documents and index. A copy that cannot share extents fails the turn instead of copying in full. The native manager client and lease owner gain `prepareTurnTree` and `releaseTurnTree`. The manager charges each tree's allowance against the volume, keeps one emergency reserve of headroom, refuses to remove a tree a worker still mounts, and credits the space only after the filesystem has reclaimed it. A turn's committed changes may write at most 64 MiB into its tree.
- 388feb4: Attribute more of journal begin in a turn's lifecycle steps. The `journal` phase now also reports `observe_reserve` (the wait for room behind earlier checkpoint releases), `observe_release_reads`, `observe_worktrees`, and `observe_publish` and `observe_facts` beside `observe_record`. The record steps now repeat once per other active turn the observation records, and are absent when there is none.
- be9f6f4: Choose the default live-conversation service in Settings › Voice (#3616).

  - **Server.** `createApp` accepts `conversationProviders` (several live services) and `defaultConversationProviderId`; `conversationProvider` still means a list of one. Startup fails on both options, duplicate ids or a default that is not registered. `GET`/`PUT /api/settings/voice`, shared with the persona selection, add a top-level `defaultProvider`/`revision` pair for the brain-wide default with its own revision. Writing has its own owner-only guard: the owner's password or passkey session or the ambient human; anyone else gets 403 with an empty body. Unknown ids are 400 `LIVE_PROVIDER_UNKNOWN`, stale revisions 409 `LIVE_SETTINGS_CHANGED`.
  - **Wire.** `server_hello` adds `conversationProfiles` and `liveDefault`, and sends `conversationProfile` only while a service is effective, so a single-provider host is unchanged. A save sends `live_settings` to open connections. `conversation_start` accepts `providerId`, which must equal the disclosed profile's; `conversation_opened` adds `providerSource`.
  - **Selection.** A Start uses a one-time pick, else the saved default if it is still registered, else the host default or the only service when nothing is saved. A saved default that is no longer registered requires an explicit pick and is never replaced by the host default. A save applies from the next explicit Start; a running conversation and its reconnects keep their service. Nothing probes a credential, and saving opens no provider, microphone or history.
  - **App.** Settings › Voice gains the Live service group (kit `LiveServiceSettings`), and the pre-Start disclosure sheet offers the one-time pick when several services are usable or the saved default is unavailable.

- e3bf372: Live conversation gains personas (#3617). A persona is Markdown at `_voice/personas/<id>.md` in the brain, with a name, one voice per live service and plain-text speaking-style instructions; Settings › Voice lists, edits and selects them, and the built-in Standard keeps today's exact behaviour. New owner-only routes `GET/POST /api/voice/personas`, `GET/PUT/DELETE /api/voice/personas/:id` and `GET/PUT /api/settings/voice` use sha-256 file revisions and a separately revisioned `voice.live.persona` setting. `LiveConversationProvider` gains optional `voices`, `defaultVoice` and `personaInstructionBytes` (mirrored on `ConversationProfile`, outside the Start disclosure echo), `LiveConversationOpenOptions` gains `persona`, `server_hello` gains `livePersona`, a new `live_persona` frame pushes changes, and `conversation_start` gains `personaRef` with an explicit one-time `voice: "default"`. Each conversation freezes its persona at Start; GPT-Live caps instructions at 2,000 UTF-8 bytes and Gemini Live at 6,000, refusing Start rather than truncating. Core now excludes `_voice` from the content index by default, so existing brains drop persona files from search on the next `brain index`.
- 95a68ef: Pi's web tools now run on the host. Wherever the pi backend is configured, the server starts a trusted web executor for each conversation that uses them: the pinned upstream `pi-web-access` 0.41.0 extension in a real Pi SDK session, now a dependency of the pi backend. That process loads only that extension, with empty settings, in a fresh private directory beside the UI database. It reads a sanitized copy of the host's `web-search.json` and gets the catalog providers' API keys from the host environment. Nothing reaches the worker. The copy turns off the extension's workflow, curator, summary, media, GitHub-cloning, command and browser-cookie paths, and removes every `!command` credential, which the host never runs. The directory is removed when the executor ends, and one that dies is replaced on the next call.

  `GET /api/web-search` reports what the web tools do not offer, as `unavailable`, and marks a provider whose stored key is a credential command with `keyIsCommand`. Such a key no longer counts as a credential, so it cannot enable a provider. The Settings card lists the unavailable features, and the Pi system prompt names them for sessions that list the web tools. Pi no longer reads `web-search.json` inside the worker for its brief. `buildSystemPromptAppend` accepts `webTools: true`.

- 9e0e736: Admit each web provider request for the calling turn. Pi's web tools now check the conversation's provider policy and the turn's budgets before a named provider is called, and again for every request the web executor sends to a provider's API, including extraction fallbacks and nested model calls. A refusal answers `policy_denied` or `budget_exceeded`, and each admitted request counts as unknown spend in the turn, conversation and day budgets, never as zero.
- d7f8a2f: Pi's host web executor now reaches the network only through a mandatory egress route. It runs under bubblewrap in its own network namespace, so a direct socket, a spawned `curl` or a `NO_PROXY` setting reaches nothing. Its one route is a host egress proxy opened for each conversation, which resolves every destination itself and checks every redirect hop. The proxy refuses loopback, private, link-local, shared, multicast and reserved addresses unless the host's `ssrf.allowRanges` in `web-search.json` names them. Cloud metadata addresses are always refused, ports other than 80 and 443 are refused, and each conversation's executor may move at most 64 MiB. A guard inside the executor stops provider keys from following a redirect to another origin. Refused connections are logged. A host without bubblewrap now has no web executor, so the web tools are refused. The egress proxy gains an optional destination policy (`EgressDestinationPolicy`) and the `egressBootstrapEntry` helper, both internal.
- d64f893: Pi's web search can use the turn's own model. A Pi turn whose inference runs on the host relay lends its admitted model to the web tools, so OpenAI search works on that turn's ChatGPT/Codex login or on the current model. The host resolves and refreshes the credential on every request, the web executor holds only a placeholder, and a search for any other model is refused before anything is sent. The SDK's `WebToolCall` gains an optional `model`, set through a new optional argument of `handleWebTool`.
- 437ac87: A stale draft save can no longer bring back a snapshot whose send the host already accepted (#3733). When an acceptance releases a snapshot and keeps the draft (a newer revision exists, or the draft changed chats), the draft now moves to a new revision. A tab or device that read the draft before the acceptance used to save its old list under its `If-Match`, and the sent snapshot came back as a new `dispatched` one: it took a slot of the chat's ten and its files went back to `outgoing`. That save is now `409 DRAFT_CONFLICT` with `current`, as the `If-Match` contract already allows. The single-slot `outgoing` write follows the same rule.
- 86003b2: Hosted search is reranked again. A governed or strict turn worker whose `TYPESAFE_API_KEY` the host withholds now sends the `jev` reranker's request through the host's provider relay, under the new `typesafe` family (`x-brain-provider: typesafe`, `POST /v1/systemone` only). The host adds its key for `https://api.typesafe.ai` and meters each request as operation `reranking`, with an unknown cost rather than zero. `brain search` and `brain_search` in such a worker no longer report `provider_unavailable` and fall back to lifecycle order. A host without the relay keeps that notice, and a credentialed maintenance worker keeps its JeV key as before.
- eb3c53a: A governed turn's `files_changed` scope limit no longer counts changed paths under `workspaces/` (#3793). Fetching or checking out a reference clone there could touch more than 1,000 files and pause an interactive turn that changed nothing in the brain. `max_bytes_written` and the free-space floor still count workspace writes, and the turn's scope summary still reports every changed path. A sibling such as `workspaces-old/` still counts. The journal's internal observation facts add `workspacePaths`.
- 4c541ad: The chat's GitHub components can load what a GitHub tool result left out without putting it in the model's context (#3796). Two internal routes serve it to the chat's owner account only, for an issue or pull request a GitHub tool result in that session returned: `GET /api/sessions/:id/github/:owner/:repo/:number/:part` pages its `comments`, `reviews`, `review-comments`, `commits`, `files` or `checks`, at most 30 items a page with a cursor, under the dedicated `BRAIN_UI_GITHUB_TOOLS_TOKEN`; and `GET /api/sessions/:id/github/avatars/:login` serves the avatar of a user in those results from the brain's own origin, fetched without credentials, accepted only as PNG, JPEG, GIF or WebP by its bytes within a byte and pixel cap, and kept in a bounded in-memory cache. Every direct link passes `githubDirectUrl` or is `null`. Failures are typed, and a spent rate limit names its reset time. Nothing either route serves is added to the conversation, journaled as turn input or recorded as taint. The SDK adds the page, item and error schemas; ui-react adds the internal `fetchGithubDetailPage` and `githubAvatarUrl` helpers.
- cc326cc: Hosted chat turns can read GitHub issues and pull requests through two new host tools, `brain_github_issue_read` and `brain_github_issue_search` (#3797). They are in every interactive session's fixed roster on Claude (`mcp__brain-ui__*`) and pi, and in no autonomous roster. The host calls the GitHub API with a dedicated token, `BRAIN_UI_GITHUB_TOOLS_TOKEN`, and never falls back to `GITHUB_TOKEN`: without it the tools answer `unavailable`, and no worker or maintenance environment ever receives it. Results are typed payloads (issue, pull request with reviews, checks, size and commits, or a bounded search with its total and a github.com search link), with text GitHub users wrote marked untrusted and every direct link checked by the new `githubDirectUrl` and `githubSearchUrl` validators or left `null`. A read taints the session with the new governance source `github_result`, shown as "GitHub result". The SDK also declares the two write tools, `brain_github_issue_create` and `brain_github_issue_comment`, whose approval cards arrive separately.
- ee55de1: Hosted chat turns can file GitHub issues and comment on them through the two host write tools, `brain_github_issue_create` and `brain_github_issue_comment` (#3798). Both backends now list them in every interactive session's fixed roster, after the read tools, and in no autonomous roster. A write goes only to a repository the governance policy lists under the new key `outward.github.repositories`, as `owner/repo` or `owner/*` (compared without case); any other repository is refused before an approval card is shown, and an absent or empty list allows no writes. A malformed entry makes the policy invalid. Inside the list, the user approves each write on one card showing exactly what will be sent, and it is sent once; a denial, an edited approval or a voice turn sends nothing. Every decision is recorded as an outward action and listed as irreversible in the turn journal. `brain policy check --json` reports the new key under `effective.outward.github.repositories`.
- 60d7967: A safety-recording failure now restricts only what it puts at risk, and the host recovers by itself (#3812, #3810).

  - **One turn, before delivery.** A failed safety begin, or a refused record of a tool's input before the tool runs, refuses only that turn with the new `SAFETY_RECORDING_UNAVAILABLE` error. The chat and the brain stay usable. When the refusal is for spent room, it says what to do: start a new chat (`safety_recording_chat_full`), or that retrying won't help (`safety_recording_brain_full`). Room that running turns or pending writes still hold is a plain retryable refusal.
  - **One chat, after delivery.** Lost evidence marks only that chat with a permanent `recording_failed` gap. That includes a tool result whose record fails or whose report the host refuses: the runtime may already keep it in its session. Stopping a turn while a tool runs still records that tool's result. Every tool call the host admits owes its result's record until that record is written or the call is proved never to have run. Only one thing proves that: the host's own denial (for example a denied permission card) of the only call ever admitted under that id, with no allow before it. So a call whose result never arrives (a turn stopped before the runtime reported it, or a server that died mid-tool) leaves the gap, and so does a call refused any other way. A denied permission card leaves the chat as it was. A permission grant is never usable before the host's last check of the call has passed. A turn's end waits for a result record already under way, and a result's record and its settlement are written together. The chat keeps running under its tainted policy; other chats are untouched.
  - **The brain, only when the evidence store cannot take a scoped fact.** New turns still run, restricted, each with a permanent gap written before anything is sent. The server keeps retrying and clears the latch itself once the gaps are durable and every turn that predates the latch has ended, including one begun restricted under an earlier latch. A turn is refused only if even its restricted start cannot be written (`safety_recording_paused`).
  - **Boot** resolves a set latch and pending reservations automatically instead of refusing every turn.
  - **Diagnosable.** Each latch keeps its first cause and a count in the database, logs one structured line, and is shown to the owner as `safetyRecording` on `/api/status`, also while only the server process holds it (`cause.durable: false`). Errors are no longer all labelled `capacity`. Every recovery is recorded with who or what ran it.
  - **Owner fallback.** `POST /api/status/safety-recording/recover` runs the same recovery when nothing is open.
  - **PWA.** A message refused this way says that safety recording failed, is paused, or has no room left and what to do, instead of "The brain refused this message."

- 3aadc8d: Keep reconciling refused worker cleanup and unreadable compute jobs without a restart, retaining their reservations until confirmation. Retry superseded checkpoint cleanup without stopping active turns unless the retained-checkpoint bound blocks a safe observation. Record cleanup causes and recovery in Activity, and expose durable checkpoint cleanup diagnostics in authenticated status.
- 2b547ef: The owner can continue a chat from another device (#3952). Every sign-in mints its own owner principal, and a chat's safety history was bound to the one that started it, so a turn from any other login was refused as a safety principal mismatch. The history now belongs to the account: any owner login continues the chat, its turns join the same safety history and taint, and it can read and review that history. An agent, a proxy user or any other account is still refused. Stored rows are not rewritten.
- 16dfb9c: A chat stays continuable after the login that started it is pruned (#3962). Every owner sign-in is its own principal, and cleanup deletes a login 30 days after it expires or is revoked; the chat's safety history then named a principal nobody could vouch for, so every later turn was refused as a safety principal mismatch. The host now stores the account with the safety history when it writes it, from the principal's own row, and another owner login keeps continuing, reading and reviewing that history and its taint. The stored account is no credential: a pruned, expired or revoked login regains nothing, another account is still refused, corrupt or contradictory evidence is refused, and history whose login was already pruned before upgrading stays unknown. Attribution and safety records are not rewritten.
- d974052: An owner can continue a chat by voice from another device (#3963). Every owner sign-in is its own principal, and a chat's retained voice history belonged to the exact login that started it, so a second login was refused with "Dialogue ownership mismatch". That history now belongs to the account, as its safety history does: another owner login opens voice on it, reads it, binds it and receives its live pages, also after the starting login has been pruned. A typed-first chat's first voice from either login uses the chat's own history owner. A live conversation and its epochs stay with the login that opened them (migration 090 records it), so sharing the history gives no control over another login's conversation. Agents, ambient, system and unknown principals still match only themselves, a pruned or revoked login regains nothing, corrupt or contradictory ownership is refused, coverage stays honestly `legacy` or `partial`, and chat deletion keeps its own admission rule (#4138).
- 141c243: Agents can ask the user to mark up an image (#3975). `request_image_markup` opens a markup editor in the browser, where the user draws arrows, ellipses, freehand strokes and short notes on the image. The host saves the drawing as a transparent PNG layer, sized exactly like the displayed image (after EXIF rotation), under `.brain/scratch/markup/`. The tool returns the layer's path, its size, the mark counts and the note texts, ready for `brain image --ref <image> --markup <layer>`. A mask says where pixels may change; markup says what should change.

  - **The layer can use the CLI's full 52,428,800 bytes (50 MiB).** It is uploaded over its own bounded route (`POST /api/markup/:requestId`), not the 12,000,000-byte WebSocket frame. The browser measures the PNG before sending it, and the server enforces the same limit: exactly 50 MiB is accepted, one byte more is refused, and the editor stays open with the reason.
  - **The host writes the file, never the agent.** It picks the name `<image>.<hash>.markup.png`, adds `-2`, `-3` for repeat submissions instead of overwriting, and refuses to write through links. Before writing, it rechecks under the lock:
    - the image's hash and size;
    - the directory chain;
    - protected paths;
    - turn authority, membership and cancellation.
  - **The editor needs a screen.** Voice and no-grant turns refuse the tool, as does a host without a browser that can show the editor; nothing is written. Closing the editor returns "The user closed the markup editor".
  - **Both chat backends register it** in their stable tool roster, after `request_image_mask`. `request_image_mask`, its 8 MiB cap and the general frame limit are unchanged.
  - **The transcript shows a receipt:** the layer over the image placeholder, the marks, the notes, the size and both paths. A refusal is stated in the result's own words.

  The images module's PNG, JPEG and WebP header reader now lives in `@schlessera/brain-common/internal/image-header`, so the server and the CLI read sizes with the same code. The module still exports it under its existing names.

- 3714b7f: The host GitHub read tools now follow the provider policy's data routing (#4029). GitHub is the provider-policy recipient `github`, beside `apify` and the web providers. `brain_github_issue_read` and `brain_github_issue_search` send a repository, a number or search text to GitHub, so a conversation that has shown a provider folder the policy does not let `github` receive is refused before any request, with `policy_denied` and reason `recipient_restricted`, and GitHub receives nothing. A conversation whose exposure cannot be judged under a policy that restricts `github` is refused the same way, with `recipient_unproven`. A conversation that showed no such folder reads as before.

  If your policy has `providers` rules whose `allow` lists do not name `github`, GitHub reads start being refused in conversations that have shown those folders. That is the intended effect. Add `github` to a rule's `allow` list to let GitHub receive that rule's folders. The write tools are not routed: each write is still gated by its approval card, which shows exactly what is sent, and by `outward.github.repositories`.

- d2b0a81: A chat two owner logins used can be deleted by either of them (#4138). Every owner sign-in is its own principal, and explicit chat deletion compared exact principals across the chat's ownership records, so a chat continued by voice from a second device was refused to both logins as `unavailable`. `POST /api/chat-deletions` now admits any usable owner login when every recorded owner (the dialogue owner, each voice epoch, the typed-creation binding, a provisional chat's safety collections) proves that same owner account, also after another login has been pruned. A typed turn's safety collection that no session has bound yet counts as one more record, under a provisional or a session chat's history owner. Migration 091 stores the durable account beside each voice epoch and typed-creation binding, from the principal's own row, and backfills legacy rows only where a principal row still proves it. A record of another account, a pruned login with no stored account, or corrupt or contradictory evidence still refuses that chat alone. The caller is checked from its own current row against the current clock at admission and at commit, so a login that expires while the request waits is refused; revoked, expired, agent, ambient and system callers stay `unauthorized`. The operation, its receipt and its retry key stay with the login that started it, original attribution is never rewritten, and live conversation and epoch control, busy refusal, stale review, permanent fences and per-store outcomes are unchanged. No request, receipt or refusal shape changes.
- ade18f3: Each review in a GitHub pull request read now says how many line comments it has (#4147), and the chat shows "Show n line comments" on that review. The SDK's review schema gains an optional `line_comments` (an exact count, or `null` for unknown; a result recorded earlier has none and reads as unknown), and `GITHUB_LIMITS.reviewComments` (100). The host counts from one bounded page of the pull request's review comments and gives every review `null` rather than a partial total when that page is cut short, a comment names no review, or GitHub's own total disagrees. In the chat, pressing a review's control loads only that review's comments through the detail route, following sparse pages a bounded number per press; a pull request whose reviews are not all counted, or not all in the result, still offers the other line comments in one section. Nothing loaded reaches the conversation.
- 969a020: A GitHub comment's approval card now says who would post the comment and whether it goes on an issue or a pull request, when the host can verify each:

  - **Who posts it:** the account the host's GitHub tools credential posts as. The host looks it up for that same credential and never shows one credential's account for another.
  - **Where it goes:** the target's kind, read from GitHub for the card's own repository and number. This lookup asks the turn's data routing first, as a read does.
  - **When the host cannot verify a fact:** the card shows "The host's GitHub account" and `owner/repo #number`, with no kind and no link. It never shows `@ghost` or a guessed kind, and the approval works as before.

  These facts are only shown on the card. The approved content, the check that the approval was not edited, the tool's result and what the model sees are unchanged.

  - **Wire and server SDK:** `tool_approval_request` and `PermissionRequest` gain the optional `display` field (`ApprovalDisplay`).
  - **Kit:** `GitHubComment` in `preview` accepts no `author`, shows its whole draft and keeps the "Brain's draft · not posted" caption. `GitHubRef` accepts `kind: null`.

- a94e8f0: A hosted sync whose pull changes `context/policies/governance.md` no longer fails every time until the upstream commit is reverted (#4256). It publishes nothing and opens a review of the incoming policy, which the owner approves or declines in the sync panel. Approving writes exactly the incoming bytes through the existing policy writer, and the next sync completes. Declining writes nothing. `POST /api/brain/sync` sends a new `policy_review` frame and ends with `reason: "policy_review"`, and `POST /api/brain/sync/policy/:turnId/:requestId` takes the owner's `{ approve }`. A scheduled sync opens no review and names the waiting change. Any other refused tier A change keeps its refusal, and the message now says to revert the upstream commit, or, for a policy file, to change the policy in chat.
- cb42362: A UI sync can no longer hold the brain as "already running" until the server restarts (#4257). Everything between accepting `POST /api/brain/sync` and the sync process starting (the CLI probe, the writer gate and the worker launch) is bounded at 120 seconds. Past it the stream ends with `{ type: "done", success: false, reason: "launch_timeout" }` and the next sync is accepted. A process that exits while a descendant keeps its output open releases the brain after a 10-second grace. A 409 now says how long the current sync has held the brain (`heldMs`, also in the message). Each UI sync is recorded as an Activity run (`jobName: "ui-sync"`) with its exit status and last error lines, and a failure is logged as `ui sync failed`, so the reason survives a disconnected browser.
- 134c0ee: A module cron job can now call the GitHub API of the repositories it was granted (#4259) without holding a token. A job whose module's `repositories` and the host's `BRAIN_UI_MODULE_REPOSITORIES` grant a `github.com` repository gets a per-run relay socket, named in `BRAIN_MODULE_GITHUB_SOCKET`. The relay forwards REST `GET` reads and repository GraphQL queries with the host's new `BRAIN_UI_MODULE_GITHUB_TOKEN`, which has no fallback. It forwards writes (`issue_comment`, `issue_state`) only where the operator enables them per repository in `BRAIN_UI_MODULE_GITHUB_WRITES`. Everything else is refused before a request leaves the host. Each write is recorded on the job's Activity run.
- eef14f5: A launch refused because host private state is reachable in its namespace (#4301) keeps its cause end to end. The server registers its private-state layout for launch qualification (`createHostBoundary`, so the server and cron alike), and every site that wraps or flattens a launch error keeps the typed refusal: the admission's maintenance probe answers that one admission with the governed unavailability reason `private_state_exposed` and stores nothing, so governed and strict turns are refused alike and the next admission probes again; `brainGitSteps` and the private index build rethrow it instead of answering 127 or a build failure; Claude and Pi turns reach the client as `PRIVATE_STATE_EXPOSED` with `failure.errorClass: "private_state_exposed"`.

  An exposure never refuses boot. A host with a declared minimum CLI version used to refuse boot when the CLI's version could not be asked; when that is because of an exposure, the version check is deferred and repeated before every later preparation and execution through the boundary, and enforced then. Authenticated status gains optional `governed.stateBoundary` (`mode: "walk"` on every host for now, with the last refusal and owner-only names) and `runtime.privateStateLastExposure`, retained across restart and written off the launch path; `runtime.operationalStateLastFailure` is unchanged. A masked launch for a brain with no registered layout skips qualification but writes a WARN line naming its launch site and brain, and is counted in the new optional `runtime.unqualifiedLaunches`.

- ca9f65a: Qualify governed turn admission's private-state isolation via filesystem and Btrfs subvolume boundary identity (`stateBoundary.mode: "boundary"`) when operational state roots live on a distinct supported filesystem or sibling Btrfs subvolume from a verified native brain subvolume, skipping warm directory walks while preserving symlink/containment checks, mount-topology requalification, monotonic symlink-retarget pinning, fail-closed fallback to `"walk"`, and full walks for synchronous maintenance launches (#4301).
- 5270e30: A new conversation can choose the provider's fast output mode with `chat_message.outputSpeed: "fast"`. The host stores the speed with the session and runs every turn at it, resumes included, so a session's request shape and cache never change. A fast run is recorded as real spend at the fast rate, on a subscription too, priced from the pinned runtime's fast-rate table and never from standard rates; live budgets use the same rates, so every dollar cap holds. A fast turn that the runtime dropped to standard speed mid-turn ends with `fast_output_unavailable` instead of a plain success. A backend, profile, account or upstream that cannot serve fast output refuses the turn with `fast_output_unavailable` before any model request, instead of running it at standard speed. The Claude backend serves it through a first-party upstream only. The pi backend refuses it. The SDK adds `OutputSpeed`, `StartTurnRequest.outputSpeed`, `BackendCapabilities.fastOutput` and `FastOutputUnavailableError`.

  A direct fast turn is admitted only when the runtime's policy tier holds exactly the first-party pin the turn set; a pin that only project or user settings supply, or a policy tier an admin tier replaced, is refused by name.

- 2e9aba1: **Breaking:** Per-turn journal read routes (`GET /api/sessions/:sessionId/turns/:turnId/journal`, `GET .../journal/:sequence/preview`, and `GET .../journal/:sequence/:side`) now enforce Option B per-turn principal authorization on the host (#4392). Previously permitted non-owning delegated and system principals — including a delegated principal requesting an unattributed legacy turn or unknown turn — are now refused with HTTP 403 and `Cache-Control: private, no-store` before any journal detail or version lookup. The human owner, ambient caller, and the delegated principal that ran the turn retain read access.

  **Additive:** `TurnJournal` (`createTurnJournal`) accepts optional `principalId?: string | null` on `begin` and `reserveRevert`, exposes `turnPrincipal(sessionId, turnId): string | null`, and persists `principal_id` on `turn_journal_turns` (`106_turn_journal_principal.journal.sql`).

- 38f0903: Add host-clock `review.expired` to `/api/trust-settings/*` operation responses (`TrustOperation["review"]["expired"]`) and stop trusting browser `Date.now()` to classify trust-settings reviews as expired (#4432). A dispatched save now stays uncertain when the browser clock is ahead of the host or when an older host omits `review.expired`, until host evidence proves expiry or publication. Readable owner downgrades (`mutationAllowed !== true`) during `committing`, `uncertain`, or `receipt-lost` now drop private review bytes while preserving the receipt request ID so "Check save receipt" becomes available again when owner authority returns without replaying the save.
- 8688349: Offer a fresh destination decision when concurrent input supersedes a pending Network approval. Distinguish a withdrawn card, an expired request and an owner denial in the outcome.
- 69b51f1: The host now decides tool attribution for safety inputs. Its collector notes every tool name it observes under each tool-use ID of a turn, nested calls included, and the collection's end stores which IDs carried two names. Session safety history readers that opt in (`attribution=1`, or `includeAttribution` on `safety_read` when the server advertises `sessionSafetyAttribution`) receive `attributionUnknown` in the projection, and the safety review shows the action as unknown. Past 8 reused or 2,000 tracked IDs the whole turn reads as unknown. A turn never checked (from before this release, or ended by a restart) reads as before. The field is display-only and never changes enforcement. The client no longer infers attribution from its own transcript.
- 8688349: Retain fetches proved refused before execution as audited attempts and exclude them from unresolved inputs. Safety history clients can opt into their explicit non-delivery state.
- 3778181: Additive contract: add optional `@internal` `BackendBridge.inputSafety.trackHook(toolUseId)` for explicit admission-hook synchronization at turn teardown, and record end-of-collection partial-write `not_delivered` settlement semantics (#4514, #4940). Settle partial-write web fetch refusals (where the occurrence commits and the obligation insert fails) atomically inside `endSafetyCollection` with `ended = 1`, guarded by a synchronous per-ID event latch and savepoint capacity isolation. Contradictory results, losses reported while `begin()` is queued, lost reference reads awaiting observation commit, reused IDs, and unsettled hooks retain restriction and unresolved counts.
- 3b3c1be: `@schlessera/brain-ui-sdk/protocol` now exports the Storage pressure policy as named constants: `STORAGE_PRESSURE_LOW_PERCENT` (10), `STORAGE_PRESSURE_CRITICAL_PERCENT` (5), their recovery percentages (12 and 7), the forecast entry days (30 and 7) and recovery days (45 and 10), the recovery observation count (2) and spacing (60 seconds), and the six-hour evidence window. The server computes pressure severity from these same constants, so a client can draw threshold ticks and bands that match the severity it is shown. No value, comparison or payload changes.
- 3b3c1be: Storage maintenance `headroom` gains `packingRequiredBytes`. A `pack-git` receipt now carries core's conservative packing preflight need, in bytes, as reported by its own run; before this, ui-server dropped the figure. It is `null`, never `0`, for the other operations, when core reports no figure, on an operation row's own headroom (read the row's `latest` receipt) and on receipts recorded earlier. `requiredBytes` stays `null`. "Prune eligible scratch" also has its own headroom note (the seven-day and 1,073,741,824-byte policy, pinned answers kept) instead of the packing note, and receipts recorded before this release read back with their own kind's note.
- 4563491: Add `GET /api/storage/events`, a bounded timeline of storage warning episodes, owner refusals, scope changes and maintenance runs, with SDK `StorageEventsResponse` types.
- 7205b47: A turn the host itself stops is no longer reported as "Turn timed out", and the tool it interrupted no longer reads as the user refusing it (#4565). When the host stops a turn because it could not record the turn's safety checks, its changes, an approval's outcome, the chat's inbox shares or its network requests, the turn's Activity run ends as an error naming that cause, its cancelled result carries `outcomeDetail: "host_stop:<cause>"` and its status says "Stopped by the host". The conversation shows a "Stopped by the host" notice that says why and what to do next, and the interrupted tool shows that the host stopped it. The model still receives the runtime's tool text unchanged. A host stop no longer records a timeout; the host's time limit still does.
- e802981: Static SPA assets served from `staticRoot` now carry a cache policy (#4815). Every static response, including the `index.html` deep-link fallback, is `Cache-Control: no-cache`, unless the embedder names the build's content-hashed directory with the new optional `CreateAppOptions.staticImmutablePrefix` (for example `"/assets/"`): an existing file under it is served `Cache-Control: public, max-age=31536000, immutable`. A value that does not start and end with `/`, or `/` itself, is refused when the app is created. A `.br`, `.zst` or `.gz` sibling is served with `Content-Encoding` and `Vary: Accept-Encoding` to a request that accepts it. Embedders that pass `staticRoot` see the new headers even without the option.
- ad56343: The Apify control plane moves out of `@schlessera/brain-common` into the new internal lockstep package `@schlessera/brain-apify` (#5256, maintainer Re-ruling 7). `@schlessera/brain-common/internal/apify` is now `@schlessera/brain-apify/internal`, and `@schlessera/brain-common/internal/apify-operations` is now `@schlessera/brain-apify/internal/catalog`; both were `/internal` entry points with no compatibility promise. Core, the SDK and the UI server depend on the new package. Apify behaviour, the `brain apify` CLI, the `brain_apify_*` tools and the SDK's re-exported tool contracts are unchanged.
- 14b735a: The backend-authoring toolkit rule is enforced (#5256): what both shipped backends imported from `@schlessera/brain-ui-sdk/internal` is now public and `@experimental`. `@schlessera/brain-ui-sdk/server` adds `describeClient`, `promptPrefixFingerprint`, `sessionPromptContext`, `sessionPromptContextLocation`, `SessionPromptFacts`, `sessionReplay`, `sessionReplayLocation`, `projectConversationGuidance`, `toolAdmissionSafety`, `safetyAdmissionRefusal`, `AdmissionSafety`, `AdmissionSafetySnapshot` and `AGENT_INFERENCE_CREDENTIAL_ENV`. `@schlessera/brain-host-runtime` adds the worker-execution helpers `compileWorkerCommandPolicy`, `denyWorkerCommand`, `requestPolicyPermission`, `workerCommandPolicyNote`, `CompiledWorkerCommandPolicy`, `WorkerCommandPolicy`, `WorkerCommandRule`, `workerExecHelpers`, `workerProviderCredentials`, `workspaceWriteRefusal` and `RTK_WORKER_ENV`. They leave the SDK's `/internal` entry (no compatibility promise), with its copies of names already public on `/server`. `@schlessera/brain/module` adds `parseFrontmatter`, `FrontmatterParseOptions` and `ParsedFrontmatter`; the jobs, finance and travel modules use it, and jobs and finance no longer depend on `@schlessera/brain-common`. Behaviour is unchanged.
- add6266: **Breaking (#5256, maintainer Re-ruling 7 and the option A ruling on #5256):** the Linux worker sandbox and launcher, the maintenance worker, the egress proxy, the provider and inference relays and the root-owned native Btrfs storage service move out of `@schlessera/brain-ui-sdk` into the new lockstep package `@schlessera/brain-host-runtime`. Their behaviour is unchanged.

  - **`handleRequestImageMask` and `ImageMaskHandlerOptions`** leave `@schlessera/brain-ui-sdk/server`; import them from `@schlessera/brain-host-runtime`.
  - **The `brain-native-store` bin** now ships in `@schlessera/brain-host-runtime`; a host install that runs the storage service must install that package instead of `@schlessera/brain-ui-sdk`.
  - The runtime's first-party names move from `@schlessera/brain-ui-sdk/internal` to `@schlessera/brain-host-runtime/internal` (no compatibility promise). The type declarations the SDK's own `@internal` and `@experimental` fields name stay in the SDK and are re-exported by the host runtime.
  - The hosted server and both backends depend on the new package; the `brain` CLI and core do not.

- 72ca49b: **Breaking (#5262):** `BrainUiApp.db` is read-only once `createApp` resolves. The app commits every write on its write worker's own connection, and the handle now has `PRAGMA query_only = ON`, so a write through it fails at SQLite with `SQLITE_READONLY` instead of committing on the event loop. Reads are unchanged. A handle for an in-memory database (`DB_PATH=":memory:"`) has no worker and stays writable.

  Migration: a host that wrote through `app.db` opens its own connection to the database file and writes there. Writing the app's own tables was never part of the contract.

- 00e9dea: Record host load and event-loop delay during turn admission.
- b7b087d: `ActivityTurnLifecycle` gains an optional `subPhases` array (#3355). Each entry times one named step of governed admission (`phase: "governed"`) or journal begin (`phase: "journal"`), with `startedAt`, `endedAt` and `elapsedMs`. Steps follow the existing phase rules: a step that never finished has a null `endedAt`, and on a terminal record its `elapsedMs` measures to the failure boundary. Step names are open vocabulary. Records written before this release have no `subPhases`.
- 35217d2: Support user-approved Apify Store Actors with once, persistent Actor approval and denial, scoped revocation, and module-facing availability checks. Share observed and estimated Apify costs across Actors and overall budgets, including platform/transfer estimates for catalog-only requests, retain provisional terminal billing liability, and scan arbitrary Actor inputs and dataset output for credential extraction.

  Breaking before 1.0: existing exact-build `actor_grants` no longer admit runs and are not migrated into broader Actor approvals. Approve each Actor again using the new Actor-specific choice. Qualification-profile input/site/output restrictions and the legacy result item/byte truncation settings no longer gate approved Actors. The maintainer ruling is recorded on #3580.

- c25417e: Apify catalog discovery and the approval of a concrete Actor are now separate policy decisions (#3160). The governance policy's `apify` block accepts `discovery` and `actors`, each `deny`, `ask` or `allow` and `ask` by default, and `actor_grants`, a list of exact standing grants. `brain policy check --json` reports all three under `effective.apify`. Discovery permission never lets an Actor run. With `actors: allow`, a run skips review only when an unexpired grant matches its account, immutable Actor id, exact build, qualified profile, input-schema and pricing fingerprints, target origins and run cap. Every other run is reviewed once. An approval never becomes a standing grant. The server checks every fact the proposal bound again before and after approval, and refuses a changed Actor, build, schema, price, account, policy or input. Voice, autonomous and surfaceless turns are never prompted. Catalog searches use only Apify's `search-actors` and `fetch-actor-details` MCP tools, with telemetry off, and their results are handled as untrusted. No Actor build is qualified to run yet, and this release adds no CLI command, MCP tool or paid run.
- 5530438: Apify can now be enabled explicitly, and only on the host (#3159). The governance policy accepts `apify: { enabled: true }`; it defaults to `false`, and `brain policy check --json` reports `effective.apify`. While it is off the server contacts no Apify endpoint, even when `APIFY_TOKEN` is set. When it is on, the server reads `APIFY_TOKEN` from its own environment, confirms the account with the fixed Apify API, and binds that account. A token for a different account needs an owner's confirmation in Settings first. Disabling Apify, removing or revoking the token, or changing the account invalidates authority bound earlier, and re-enabling starts fresh. The token is never passed to any subprocess or worker, not even through `BRAIN_UI_SUBPROCESS_ENV_EXTRA`, and never appears in a response, record, URL or error. Owners can read the state (`disabled`, `authentication_required`, `configured` or `unavailable`) from the internal `GET /api/apify` route. This release does not search the Apify catalogue, run Actors or spend money.
- 7cba33a: Apify's governed operations reach every front door (#3162): `brain apify <discover|inspect|prepare|run|status|results|abort> --json`, the core MCP server's `brain_apify_*` tools, and the same-named bridge tools in both chat backends all call one implementation and return one envelope. Apify stays off until the governance policy enables it. A standalone CLI or MCP process needs `APIFY_TOKEN` and the shared ledger named by the new `BRAIN_APIFY_LEDGER`, and admits a run only by an exact standing grant. Voice and autonomous turns cannot use the tools. Two additive refusal codes, `provider_unavailable` and `invalid_input`, and a new `apify_result` taint source.
- 2801c64: Apify runs of a robots-authorized profile now check every target against its site's robots.txt before the start request (#3330). `@schlessera/brain` gains a dependency on `@schlessera/brain-scrape` and builds the one checker that a standalone `brain apify` or `brain mcp` process and the hosted server share. The checker uses the scrape package's robots cache, its User-Agent and its public-only address policy: a `Disallow` refuses the run as `policy_denied` (`robots_disallowed`), with nothing started, and a missing or unreachable robots.txt means no rules, as for every scraping client. The hosted server loads the checker through its optional `@schlessera/brain` peer when the first such run arrives. A server installed without core still refuses those runs, as `site_permission_unproven`. No Actor build is qualified to run yet.
- 0b4e96f: Apify runs are now metered and bounded on the host (#3161). The governance policy's `apify` block accepts `limits`: `run_usd`, `turn_usd`, `session_usd`, `day_usd`, `max_runs_per_turn`, `max_requests_per_turn`, `max_concurrent_runs`, `max_runtime_seconds`, `max_result_items`, `max_result_bytes` and `max_retention_seconds`. `brain policy check --json` reports them under `effective.apify.limits`, which is `null` when unset. Without limits no Actor run is admitted; with them every field is required, and they never enlarge the global `budgets`. The day and concurrency limits count every brain that uses the same Apify account. The server's run service validates each run against a qualified profile of its exact build: the full input schema, target fields, work bounds, site permission and an all-in pay-per-event price list. It reserves the run cap and the profile's bounded lifecycle and storage cost atomically, in a private ledger file shared across processes, before it sends the start request once with the limits as run options. A start whose outcome is unknown keeps its reservation and is never repeated. Charges settle exactly once from the run's own report. Aborts never claim a zero bill. Results are bounded, owned and expire. No real build is qualified yet, and this release adds no CLI command, MCP tool or route.
- 248f512: Apify gets one owner section in Settings › Accounts › External services: the provider and charged account, Catalog search and Running Actors modes, approved Actors, the effective limits and today's spend, inline on desktop and a drill-in on phones. Every control proposes the change through the existing policy-change review and changes nothing until the owner approves that exact diff; a lost answer is reconciled, never resent. The Actor run approval shows the exact Actor, build, profile, what is sent where, the charged account, the cap and anything not covered, with Allow once and Deny only. Apify spend appears beside inference in turn cost details and in Activity, as an upper bound until settled and as unknown rather than $0 when it cannot be read; after a local Stop an unconfirmed remote abort stays visible until the host settles it. Internal `GET /api/apify` adds `policy` and `spend`, and two owner routes, `POST /api/apify/policy` and `POST /api/apify/policy/:turnId/:requestId`, carry the edits.
- 151f910: The global turn, conversation and UTC-day budgets can now count admitted Apify liability (#3307). `createTurnBudgets` accepts an Apify ledger source, and `apifyBudgetSource` builds one from the shared ledger. With it, each receipt scope adds the ledger's liability to `costUsd` once and reports it in the new optional `apifyUsd`, so admission, mid-turn stops, relayed-provider refusals and the SDK backstop all see it. `TurnBudgetCoverage` gains a value that names Apify and one that says Apify accounting was unavailable, in which case its spend is not counted rather than read as zero. Without a ledger the receipt is unchanged. The turn budgets' new `inferenceSpend` reports inference without Apify's own liability, so Apify admission never counts it twice.
- 76621b2: Deliver recorded attachment reads to the browser so sent files can show what the agent read (#3589). A host with composer files advertises `server_hello.capabilities.attachmentReads`, answers `GET /api/sessions/:id/attachment-reads` with the recorded `read_attachment` calls of the originals a session's messages name (`{ fileId, turnId, outcome, scope, at }`, never text), and sends one `attachment_read` frame per read recorded during a live turn to connections that declared the flag. Nothing of either reaches a provider. The SDK adds `ATTACHMENT_READS_CAPABILITY`, `AttachmentReadEntry`, `SessionAttachmentReadsResponse`, `ServerAttachmentRead` and their schemas; the React client accepts the new frame without declaring the flag.
- 4e6a2d8: Add empty-by-default bounded `taint.trusted_sources` policy data and canonical origin, tunnel and GitHub selectors. Policy check reports the additive resolved list. Pure prospective matching separates incoming trust from restricted-recipient permission and requires independent host verification. Runtime trust, Settings publication and repository transport remain disabled; existing session taint enforcement is unchanged.
- c40d04d: A bounded multi-document read (#3642). The MCP tool `brain_read_many`, pi's tool of the same name and `brain read-many --json` read up to 20 documents or sections in one call and keep the whole JSON answer within `max_total_chars` (default 24,000; 2,000 to 40,000) and each item within `max_item_chars` (default 8,000), counted as characters of the serialized JSON with metadata and escaping. Items keep request order and are `full` (exactly what `brain_read` returns), `outline` (frontmatter when it fits, headings with estimated tokens), `partial` (a page with `next.offset`/`next.column` to continue; the pages join back to the exact text), `duplicate` (of an earlier request for the same file and section) or `error` (a code such as `refused`, `not_found`, `section_not_found`, `source_changed` or `budget_exhausted`, and a message that never contains a host path). Each item carries its file's `sha256`; passing it back as `expected_sha256` reports a file that changed instead of mixing versions. Every request is contained and refused exactly as a single `brain_read` is, a call stops between files when cancelled, and invalid input is refused rather than clamped. Both chat backends auto-allow it as they do `brain_read`, the Claude voice posture includes it, and it takes no lock. `brain_read` and the hosted `brain_read_base` are unchanged.
- d33dec3: An authenticated owner can delete its own chat's local history with
  `POST /api/chat-deletions` (#3230). The chat is retired first; then its
  backend's native history, canonical dialogue, task receipt text, session
  projections and positively bound drafts are removed, each confirmed by its
  own store. The receipt reports every store's outcome (`removed`, `pending`,
  `partial` or `unknown`) and always lists what local deletion keeps:
  independent saved content, effects and their audit, provider copies, backups
  and offline devices. A repeated operation, or a host restart, finishes an
  unconfirmed cleanup. Agents, ambient callers without an owner mapping and
  other principals are refused, as are busy chats and backends that cannot
  remove native history. A deleted chat is absent from every list, read,
  resume, recovery and live-startup path, even for an older client; capable
  clients of the same owner receive `chat_retired`. The SDK adds the request,
  receipt, frame, capability and schema, and drafts gain `DRAFT_CHAT_RETIRED`.
- 8d7dd90: An owner can read one chat deletion's outcome with
  `GET /api/chat-deletions/:operationId` (#3455), so a client that lost the reply
  to `POST /api/chat-deletions` can ask what happened without deleting anything.
  It answers the current receipt, including `pending`, `partial` and `unknown`
  cleanup, or one content-free 404 `not_admitted` when nothing is retired under
  that operation for the caller. The read never admits a deletion, retries or
  resumes cleanup, and reveals nothing about other principals' operations. The SDK
  adds `ChatDeletionNotAdmitted`.
- c82e30a: Show host-owned safety triggers beside their exact tool entries, with honest turn-event fallback, accessible persistent details and owner-only individual review. Keep B/C restricted after reviewing A, retain historical human verdicts, and never replay decisions or replace newer live evidence with a receipt. Add opt-in durable tool correlation while preserving older readers' strict sidecar shape, continuing the approved pre-1.0 change to unconditional restriction.

  Keep last-read safety evidence visible and read-only during reconnect, preserving reading position while requiring a fresh complete snapshot before review controls return.

  Keep safety hints and persistent details on the named anchored-popover layer beneath navigation and destination panels.

- 3715b29: Ignore non-repository workspace Git entries and restrict typed checkout-local capture refusals without refusing the rest of the turn. Shared journal capacity, object-store, maintenance-input, checkpoint and retained-pack failures still refuse admission with their original classification and cause. Preserve retained-pack read errors even when the maintenance stdin transport consumes them, while preserving checkout-local containment for a worker that exits early against a healthy pack.
- 00e9dea: Include bounded MCP server status and configuration source from Claude initialization in lifecycle records.
- 00e9dea: Record Claude CLI startup durations reported by the turn's first result.
- a3395c4: Record client-monotonic turn frame-arrival timings once after host cleanup sends its final idle. Store the first owner-authorized report separately and join it onto lifecycle reads without modifying completed host records. Disconnects and lost reports leave only the measurement absent. Receipt transport has its own bounded routing and rate budget, malformed stored samples degrade only their own measurement, and existing Activity store implementers need not provide receipt support.

  Capture composer Send before snapshot-save waits, retain early lifecycle arrivals, and meter before JSON decoding. Final host idle follows cleanup; it does not wait for a timing commit. Preserve unknown server timing fields and surface stored corruption even after embedded NUL bytes.

  Keep lifecycle timing persistence off the turn's idle path. Only the client that actually dispatches a request may report its saved Send timing. Correlate queue-start announcements before backend identity, read lifecycle snapshots with their sequence consistently, and validate the original stored receipt byte length. Older Activity store implementations remain supported.

  Determine receipt eligibility from in-memory cleanup state without lifecycle I/O on idle. Defer receipt storage behind the turn's persistence queue off the turn path so successful file-backed commits cannot lose their client report. Disqualify a shared request acknowledged before local dispatch, and enforce owner/duplicate and revocation checks while deferred.

  Keep consistent Activity read snapshots off the application writer turn, so even an empty stream pump remains responsive while a file-backed write is pending.

- 7e861bd: Review one finalized trigger with optional future origin or tunnel trust. Show exact policy changes, keep recipient permission independent, and preserve publication/verdict receipts across retries and partial completion.
- ec48573: Store any file attached in the composer as a real, read-only original the agent can open (#3153). `POST /api/drafts/:draftId/files` streams one file into `.brain-ui/attachments/<fileId>/`, detects its kind from the bytes and reserves room in a configurable host attachment pool (`BRAIN_UI_ATTACHMENT_POOL_BYTES`, default 1 GiB). It creates no inbox work. Drafts bind originals with `fileIds` and keep a held send's files in an `outgoing` snapshot, and both survive a restart. `chat_message.attachmentRefs` sends them: the host verifies each against its records and its bytes on disk, and gives the agent its read-only path in a `<brain-attachments>` block without reading the contents. Accepting the message transfers the originals to the conversation. `GET /api/attachments/:fileId` reads one back after a digest check. Unbound uploads are removed after an hour and formerly referenced ones seven days after their last reference went, with race-safe cleanup. `server_hello` advertises `capabilities.composerFiles` and `attachmentLimits`; `SessionDraftLimits` gains the per-draft file envelope (10 files, 25 MB each, 50 MB together), and `maxDraftBytes` now bounds text and legacy images only. Governed workers see the originals read-only, and reading them taints the session as `chat_attachment`.
- d6426a7: The turn journal stores each distinct set of untraced configuration inputs once instead of copying every path onto every turn (#3257). A brain with many untraced inputs, for example skills that use computed imports, no longer repeats the same list on every turn row. Turn summaries gain the optional `configurationCoverageSet`, the set's SHA-256 identity, present only when the set is nonempty. The new authenticated read `GET /api/journal/configuration-coverage` returns the brain's current set (hash, sorted paths, count, turn id and `observedAt`) from the most recent complete turn that took a configuration inventory, or `{ state: "unknown" }` when none has. The SDK exports the `ConfigurationCoverageRead` type. On first open the journal moves existing per-turn arrays into stored sets; coverage and details read the same before and after. A turn recorded before this release with an empty inventory now reads `unknown` instead of `complete`, because it cannot show that it took one. Details still list every untraced path.
- a75d54a: Recover failed writer-gate deletes and disposable native indexes automatically; quarantine corrupt history and unreadable native intents without refusing host startup. Preserve each surviving stage's historical storage bound and expose native recovery restrictions in authenticated status.
- f2b9efe: `brain-ui-cron crontab` no longer drops every module job silently when module discovery fails at container start (#3381). Discovery is retried twice, after 5 and then 15 seconds, and each failed attempt names its cause on stderr: the `brain module list` exit code and stderr tail, unreadable output, a host that could not be qualified or reconciled, or a missing native configuration. When every attempt fails, the crontab still carries the core jobs, and the skip is recorded as a failed `modules` job in `cron_runs` and Activity, so `/api/status` shows it until a later start discovers the modules. A successful crontab is byte-for-byte unchanged.
- e4c4c1c: Keep working backends available when a secondary backend fails boot validation, and report invalid subscription mint dates as unknown expiry.
- 65883f2: Add password-owner Settings trust publication with exact-byte reviews, descriptor-bound writes, bounded durable operation receipts and crash-safe readback. Verify GitHub repository and owner identities through the bounded host transport and retain approved-owner evidence only with proved publication. Runtime trust enforcement remains unavailable; saving policy never clears historical taint or grants runtime permission.
  Refuse exhausted trust revisions before creating reviews or publishing protected policy bytes.
- f036133: A question whose turn ends before it is answered no longer loses what the user had entered, and a turn that hits the host's time limit now says so (#3356). The ended card keeps its draft and says the turn ended or timed out. Its Submit sends nothing to the ended request; it keeps the answer on the card as Not delivered. Send as message is the only way to send it, as one ordinary new chat message carrying the question and the answer, and it is offered once. The host's turn limit is unchanged: it is still a hard elapsed-time limit, and the time a question waits for the user counts against it. When it ends a turn, the cancelled `result` now carries `outcomeDetail: "host_timeout"` (`HOST_TIMEOUT_OUTCOME_DETAIL`) and the `status: cancelled` carries `detail: "Turn timed out"`, and the conversation shows a "Turn timed out" status. The Claude runtime's own stop notices, "No response requested." and "API Error: Request was aborted.", no longer replay as the agent's reply. They arrive as the new `SessionHistoryMessage.runtimeNotice` and are drawn as a short turn status. The same words written by the model or the user stay their text.
- edf1a3b: Enforce prospective exact-origin and explicit-tunnel source trust with separate restricted-recipient permission. This pre-1.0 semantic break lets qualified future inputs avoid unresolved triggers while retaining their historical rule, policy hash and revision. Removing a rule fences active admissions and interrupts trusted input streams; repository trust remains unavailable. Existing triggers, independent controls and provider history are preserved.

  Bind pending Network approvals to actual transport identity and record the hash of freshly verified valid policy bytes even when trust rules are unchanged.

  Enforce canonical bracketed IPv6 tunnels, retain last-valid live trust on bounded policy read failures, and prove DNS subdomains cannot inherit parent trust.

  Classify live trust observations consistently: stable invalid or unreadable policy retains last-valid rules with an error, verification races fence, and unchanged chunks use metadata generation checks instead of full policy reads. Refresh rechecks after its durable write.

  Normalize all transport host identities, recheck send authority on every HTTP write/end and tunnel chunk, and retain explicit recipient approvals independently of source trust.

  Validate complete trusted admission variants on the wire, avoid absent-approval and unchanged-stream evidence scans with live change counters, and let independent readers recover after projection publication races.

  Record unmatched source hash and revision from the same live snapshot used for matching, and display IPv6 provenance with bracketed authorities.

  Preserve absolute DNS authorities during resolution/dialing separately from comparison keys, and retain the version-1 detector ID contract while strictly validating admission evidence.

  Cancel queued turn-start trust refreshes with the turn signal, and distinguish budget, safety and unavailable charge results across proxy, inference/provider relays and managed reference acquisition.

  Revalidate only an active input’s admitted source rule across trust revisions, unify source revocation audit/safety results, and reject invalid byte counts before either charge counter changes.

  Retire source-rule instances durably across independent publishers, preserve typed commit/charge failures on managed streams, and classify post-write source revocation identically to notification and send fences.

  Allow HTTP and tunnel completion exactly at the byte ceiling while preserving terminal safety checks and refusing bytes beyond it.

  Separate preparation byte charging from dispatch notification and contacted-host grants, classify initial recording loss as unavailable, and preserve historical IPv6 session grants through canonical host lookup.

  Capture one immutable typed refusal per egress operation before abort, preserve it through every caller and audit record, and fence outward exemptions with the active call-classification generation.

  Guard the concrete proxy lifecycle through pending, admitted, dispatched and terminal states; distinguish exhausted new dispatch from exact-cap stream completion, fence closed wait continuations, and release all per-operation admission keys after terminal evidence.

  Validate destination provenance through the wire schema before durable writes, cancel every upstream cleanup/request with its operation and deadline, and preserve unavailable classifications through repeated inference admission.

  Capture relay error causes before terminal signal cleanup, preserve failed versus cancelled receipts and statuses across every response path, and release caller listeners from every operation termination path.

  Preserve provider cancellation reasons, fence sends after preparation observers, and meter Files cleanup response headers.

  Keep provider receipt status as upstream evidence and fence buffered response release at EOF.

  Share relay response metering and EOF fencing across normal, Files, redirect and cleanup paths.

  Separate preparation from actual dispatch facts and fence streaming delivery in the same synchronous handoff.

  Fence upstream HTTP request construction and prove in-place selector edits retire source instances.

  Require remaining allowance on every governed web/relay route and debit received overflow consistently across proxy and relay traffic.

  Preserve ordinary upstream-failure classification for synchronous transport handoff errors.

  Meter raw proxy header pairs and all observable Fetch headers before forwarding filters; clarify the conservative HTTP wire bound.

  Publish dispatched exposure and contacted-host grants only after the transport constructor or fetch call returns successfully; synchronous construction failures remain upstream failures without granting recipient permission.

  Bind recipient receipts to the final dispatch authority and share verified, bounded admission validation between durable ingestion, projection and history, including retained provenance after pruning.

  Meter relay worker request headers before filtering and cover upstream credential/header growth with the same shared head meter.

  Add remainingBytes as an optional SDK route reader, preserving older operation-only routes with a documented 32 MiB per-request compatibility ceiling; host builders require it internally. Meter informational HTTP response heads before the final response.

  Require a confirmed durable occurrence before trusted dispatch; false or failed source writes refuse the affected operation as recording unavailable, including permanently restricted turns and legacy recorder adapters.

  Keep an approved connection valid across the occurrence and initial collection writes of every peer admitted under that same Network card. Independent evidence still fences dispatch. Restore safety-changed 403 for peer recorder loss or independent pending input while preserving operation-specific recorder-unavailable 503. Preserve the fixed inference refusal wire message and its stored-history classification, keeping detailed causes in host-only denialReason. Document all optional egress receipt fields.

  Preserve a committed explicit session recipient grant across later input without relaxing the first-dispatch fence. Keep outward callback payloads compatible and align peer-loss audit/status assertions and received-header byte-cap expectations with their contract.

  Keep shared-card peer admissions usable with the real governance writer: exclude only their exact owned local/durable pending reservations from approval freshness and recording-availability fences. Independent pending input, recorder failures and capacity remain enforced; global safety projections and history remain unchanged.

  Preserve typed refusal causes through session-binding settlement: revoked authority answers 403 safety_changed, an aborted wait is cancelled, and genuinely pending/failed/missing binding remains 503 unavailable. Native Pi credential-error assertions follow the existing 502 failed-attempt contract without changing the relay.

- a7169cb: Add the `taint.classifier` governance policy setting, `off` by default. With `heuristics`, the host judges each outgoing call of a tainted session at admission with the deterministic extraction heuristics measured in #3434: a call that copies a file the session read to a new or writing destination is refused with the reason as its tool result, a suspicious call asks with the reason on a per-use card (even to a host the session already reached), and a clean read admits the hosts it names without the tainted-destination card while it runs. Deny, `allowlist` mode, budgets, outward cards and voice refusals are unchanged. `brain policy check` reports the resolved setting.
- 0ef4dff: Add the `taint.judge` governance policy setting, `{ mode: off, floor: 0.9 }` by default. With `mode: jev` beside `taint.classifier: heuristics`, a tainted interactive session's outgoing call whose heuristic score falls in the ambiguous band is put to Jev (`jev-1.13.0`, pinned) instead of raising its card. Jev sees only the outgoing request (its body cut at 2,000 characters), the name of what tainted the session and the overlap score. A `benign` answer at or above the floor admits the call, and an `extraction` answer at or above it refuses the call. Any other outcome keeps the card: a lower or `suspicious` answer, no answer, a timeout, an open breaker, another answering model, an exhausted budget, or a provider rule that keeps the conversation's folders from `typesafe`. Each call is metered in the turn, conversation and day budgets as a `typesafe` attempt with the new operation `extraction_judge`. Voice turns never call the judge and keep refusing. `brain policy check` reports the resolved setting.
- 7aff400: The `failure_recording` closing step now ends on a turn that answers. Its catalog writes commit off the event loop and were still pending when teardown checked them, so the step was never ended. It now ends when they are confirmed, after the terminal if need be, with no added close-path wait.
- 723280e: Add Google Gemini 3.5 Transcribe Live as a built-in dictation provider (#3708). `GEMINI_API_KEY` registers it as the selectable dictation provider `gemini`. A key never makes it the host default: it is used through `VOICE_PROVIDER=gemini`, a saved Voice-settings choice, or as the only registered provider, and Deepgram stays the host default when its key is set. The Deepgram and browser-speech built-ins now also disclose a `label` and `destination` in `GET /voice/providers`. The key stays on the server: each take mints a single-use ephemeral token whose constraints lock `gemini-3.5-transcribe-live`, text output and the transcription config (SMART by default, the brain's keyterms as vocabulary, at most 100 terms of 64 bytes). Any mint failure is the session route's 500 `{ error: "Gemini dictation session failed" }`, with neither the key nor Google's text. The browser's `gemini` client streams 16 kHz mono PCM16 in 100 ms frames, resampled from the hardware rate, with bounded pre-setup buffering, handshake, upload backlog and Done drain; interim text replaces the partial and each final commits once. Gemini cannot transcribe saved recordings. Live conversation's microphone capture now shares the same worklet and resampler, unchanged byte for byte.

  The server requires `label` and `destination`, when supplied, to be nonempty strings, and `runSpeechProviderContract` checks the optional SDK fields' types and that a SMART provider mints for both modes. Keyless tests prove protocol and resource behaviour only; acceptance by Google, accuracy and latency are qualified separately.

- a3395c4: Replace new turns' per-file history of covered writable Git checkouts with one code-changes receipt; ignored files and intermediate versions are no longer retained. Retain legacy history and note before-images, and add endpoint preview and owner-confirmed checkout revert. In-brain checkout capture has a 16 MiB content ceiling; managed checkouts retain the pool allowance.
- 00e9dea: Break down private-state checks, maintenance qualification and sandbox preparation in governed turn timing records.
- 4e65995: Let hosted chat turns run external compute jobs through the host (#3108). Both backends gain six host-executed tools, `brain_compute_health` through `brain_compute_collect` (`mcp__brain-ui__brain_compute_*` on Claude), in every interactive session's fixed roster, with exactly the inputs and envelopes of `brain compute`'s MCP tools; Claude sessions disallow the in-worker `mcp__brain__brain_compute_*` tools. The host binds the caller from the authenticated turn, applies the turn's frozen data-to-provider rules and provider masks before anything is uploaded, asks for every run on a `command` card that is never remembered (voice, no-grant and client-less turns are refused without one), records each decision as an `outward_action` `compute_run`, and reserves the job's estimate against the turn, conversation and day budgets together with its concurrency slot; unknown accounting refuses, and an instance without a ceiling runs with its cost unknown. Only built-in providers run on the host, with credentials the operator binds in `BRAIN_UI_COMPUTE_KEYS`; values never reach a worker, a record or a result. Job state lives in `BRAIN_UI_COMPUTE_STATE_DIR` (default `<DB_PATH>.compute`), masked from workers. A job outlives a turn that ends normally and is cancelled with one that is cancelled, times out, hits its budget or loses its authority. Each job is its own Activity run with the new `compute` origin, sent to clients that declare `capabilities.activityCompute`; an uncertain job stays open, flagged stuck. A collected job's output taints the conversation (`compute_output`). `/api/status` gains `runtime.compute`.
- 0aeb62a: Prepare bounded immutable Git-object reads for managed reference source. The
  host's offline, credential-free transport returns an exact byte range with
  blob identity, mode and SHA-256 evidence after checking the full object hash.
  Literal paths, regular-blob modes, size limits and cancellation are enforced.
  Actual backend read delivery, durable read correlation and repository trust
  remain separate requirements.
- c156dc2: Add bounded immutable GitHub reference-file reads on both backends. Keep acquisition, returned-range digests and exact tool-result observations in host storage, with live authority and sealed-root checks across waits. Repository reads remain untrusted input.
- da1f3ab: Record every tool/proxy safety signal before delivery with durable bounded evidence, coverage epochs, SessionKey binding, restart failure recovery and pruning/deletion safety. This is a breaking-before-1.0 G6 semantic change: legacy, imported, unsupported and incomplete histories restrict admission even without an old taint row. Only proven new histories with complete detector acknowledgements and zero unresolved signals can be normal. Runtime trust and owner review/clearing remain unavailable.

  Fence final Pi extension results, preserve canonical identity through host adoption, and include pending scope reservations and quiescent local failure recovery.

  Recheck shared recorder health and cancellation after provider-budget admission waits. Inherit handoff source evidence only on the first unresumed turn, preserving its snapshot through queued continuations.

  Reserve resumed Claude input synchronously while awaiting collector readiness before worker or SDK startup, and release that reservation when readiness fails.

  Refuse all externally configured Pi extensions before provider dispatch and recheck the live extension set before continuation. This includes web, MCP and subagent packages: their message injection and late result paths are unqualified. Managed workers retain curated tools without an extension exemption; nested extension execution is unavailable. Disable Pi cache warming, whose installed refresh dispatch bypasses the Agent stream hook, including after settings reloads. Await the existing host failure notice on refusal and native initialization failure; acknowledge detector coverage only after successful initialization. Rejection alone does not prove durable retention. Enforce merged pending limits during binding, and let explicitly recovered sessions run restricted turns without erasing historical failures. Both provider-history guards and complete selected hosted proof remain qualification requirements.

- a3395c4: Restrict new governed history to omit the root disposable index family and its publication copies entirely: no change rows or turn byte charge. Existing metadata-only history remains readable. Index updates record generation, duration and outcome in host Activity, with independent maintenance and output storage bounds.

  Governed workers keep direct index writes. Each observation bounds the current index family and publication copies at 4 GiB independently of retained turn bytes, pausing with `index_capacity` above it. The existing one-time continuation doubles only that ceiling. Optional fields preserve older clients' enum parsing. Early Activity receipts survive backend startup, cancelled updates are named, and separate credentialed refreshes retain their causing turns.

  Independent scope grants cannot bypass one another; the prompt names the index ceiling Continue raises. SQLite exhaustion has the named capacity outcome, revert refreshes and queued shutdown cancellations keep their causing turns, and early receipts reach resumed-session subscribers.

- cfbfcab: Implement the pre-1.0 G6 semantic break with durable individual finalized-trigger safe verdicts, restrictive aggregate state and idempotent host request receipts. Owner review transport remains disabled.
- a3395c4: Persist backend startup steps in the optional openSubPhases field through the first inference relay request, keeping host and worker clocks separate and naming missing Claude SDK evidence. Preserve compatibility with older SDKs' closed subPhases enum. Include the steps and explicit fixture coverage in native observation timing receipts.

  query_activity no longer includes the host lifecycle record, which was never part of its documented result and leaked host timing to the model. The owner-facing Activity API and stream retain the envelope. Bound missing-evidence metadata and isolate timing-observer exceptions from worker execution and cleanup.

  Contain asynchronous diagnostic failures and malformed SDK metadata without interrupting observed work. Validate native startup containment while allowing either callback order within the same millisecond.

  Distinguish unavailable MCP server lists from observed empty lists. Qualify the Claude worker fixture against its observed turn end, since Activity may start during prompt assembly, and require worker durations to retain a single host receipt point.

- a3395c4: Record inference relay boundaries and per-request provider-reported prompt-cache token counts, observation holds, closing steps in the additive openSubPhases field and build identity in host timing evidence, without changing provider conversations or hold scheduling.

  Confirm clock completion only from successful work: retain physical worker-control evidence through cleanup, report failed or pending scope/replay writes as incomplete, preserve causal hold identities, and emit no delta for an unchanged terminal replay.

  Keep best-effort timing evidence out of worker control flow, bind hold receipts to the workers they stopped, verify persisted catalog ownership, preserve base backend timing samples, align native watchdogs and parse initial SSE usage in linear work.

  Hold clocks use the existing worker-control acknowledgement contract without additional kernel inspection. Diagnostic failures leave missing clocks or null inference-overlap samples and never change worker control. Closing cleanup only completes after the named turn's work succeeds.

  Isolate inference-relay timing marks and per-request usage capture so diagnostic exceptions cannot skip upstream dispatch or interrupt response bytes.

  Attempt the inference first-read mark once so a failed sample cannot be replaced by a later read. Generated identity fixtures embed their pure timeout helper and remain runnable outside the source directory.

- 03805ba: Add separate owner permission for the fixed GitHub identity metadata credential recipient. Existing repository access grants keep their original recipient authority.

  Refuse ambiguous branch/tag resolution and malformed or foreign ref advertisements before managed source acquisition.

- d88c227: Add owner-only GitHub repository metadata lookup for Settings with live grant, credential-recipient and operation-authority checks.
- a3395c4: Bound backend startup steps and MCP diagnostics per lifecycle, with an explicit omitted observation count. Preserve the existing Activity snapshot wire behavior and repair clipped lifecycles with deltas sent only to the subscribing socket. Keep index floors at changes already passed by the pump, while allowing pending child and event deltas to arrive. Read lifecycle records and sequence floors consistently, with sequence-before-row reads for older stores. Preserve the lifecycle sequence on REST detail for prior stores so a terminal lifecycle replaces a cached running record.

  Use one epoch-anchored monotonic lifecycle clock and close recovered lifecycles at their last persisted observation. Require completed governed and journal evidence inside each phase's milestones in native qualification.

- 00e9dea: Report queue depth and the operation kinds ahead of a journal hold.
- a3395c4: Pin observed version ownership before publication batching, recover dead over-cap copy charges atomically, and guard late-admitted conflict tables on every connection. Bound startup qualification to two views plus two retried releases, with all capacity waits outside writer gates. Store durable conflict relations once per path while preserving the released per-row response. Apply the independent index cap only to writable live indexes, label its scope events with optional index-capacity metadata and the host-default source, preserve unknown measurement wording in facts, and offer pause actions in the order the server accepts.
- 33eff27: Prime live conversations with shared brain-purpose and capture guidance, selected user interaction rules, and bounded identity/current-focus context disclosed before Start. Both live engines receive exact queued/running task feedback and explicit instructions to acknowledge accepted background work while continuing the conversation. Capture and effects still use the ordinary host policy; retained dialogue is not a saved note.
- 47a345b: `historyCoverage` on `conversation_opened` and `LiveConversationSession` gains an optional `includedMessages`: how many prior chat and spoken messages the live startup context actually carried (completed results and gap markers are not counted). The server reports it for both built-in engines, and the live conversation's inline chat notice now reads "Started with the last {n} messages · Details", keeping the coverage-state wording for older hosts that omit the count. The count is host-only display data and never reaches the voice provider (#3699).
- 29203c4: Breaking before 1.0: revalidate effective safety at dispatch after waits, restore later policy allowances only after complete individual review, and attribute new journal changes to current evidence while preserving historical facts.

  Fence parallel Claude hook waits and direct host approvals, and retain claimed-card ownership through grant persistence with explicit terminal receipts.

  Fence host publication after application/policy locks and related effect waits, while preserving principal epochs, completed per-use approvals and frozen ordinary policy.

  Wait for initial session identity binding before capturing an approval card's safety snapshot; recheck recorder health and authority after that bounded wait.

  Let inference and provider relay admission join their own turn proxy's submitted terminal records before reading fresh safety state. Keep that wait cancellable and continue refusing independent pending input, recorder loss and revoked authority.

  Keep pending approvals stable across unrelated sessions by scoping host admission revisions to canonical safety evidence. Continue withdrawing on same-cursor history adoption, exposure appends, provisional pending input and shared recorder loss; preserve brain-wide history/review cursors and existing capacity limits.

- 5abac4c: Bind managed GitHub source acquisition and cached-source revalidation to the requesting turn's network budget and live authority. Retain sealed-root and tree acquisition facts outside source content; refuse contradictory retained roots after restart. Managed source and worktree file reads remain restricted until actual immutable-read provenance is qualified. Failed worktree grants condition native parking on their requesting generation, preserving another generation's access while still withdrawing a lost-reply grant of their own. Keep stored canonical grant suffixes literal during lookup and duplicate checks, so a repository grant cannot authorize a neighboring repository. Waiting worktree effects reread shared source authority, including durable invalidation by another app or cron owner. Shared repository/revision invalidation versions also fence first publication across app and cron owners, with validation/publication commit checks and retirement of invalidated sealed staging identities. Failed-attempt cleanup preserves another owner's newer publication. Metadata and Git wiring preserve the requested repository's literal canonical suffix, including when metadata reports it missing.

  Keep stored worktree repository keys separate from raw clone input so revocation cannot borrow a neighboring repository's grant. Managed roots opt into durable, permanent native publication withdrawal: delayed publication cannot revive a revoked identity, while fresh authorized acquisition uses a new root and legacy withdrawal stays reversible. Recovery keeps invalidated roots masked, and committing a shared invalidation atomically expires matching cached validation.

  Condition native publication and catalog updates on the previously observed root so concurrent acquisitions cannot roll a source back to an older revision. Worktrees retain their original acquisition URL after source-catalog cleanup, preserving authorized legacy endpoints without guessing clone suffixes.

  Compare expiry against the current root and validation inside the catalog transaction. Preserve independent authorized acquisitions while retiring expired roots, and refuse late publication or validation of retired identities.

- 3f8ff29: Add a host-owned bounded GitHub acquisition wire with live repository-grant and independent API credential-recipient checks. Managed acquisition records never grant contacted-host authority. Keep repository trust disabled until immutable source and read provenance are qualified.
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

- 14d6986: Media findings can now be acted on from hygiene review (#2781): Delete, Move to a final location, Persist here, and Keep a permanent copy of a conversation-linked scratch file.

  `brain hygiene media <delete|move|persist|keep-copy> <id> --expect-fingerprint <fp> [--to <path>] --dry-run` plans an effect and writes nothing: every file it would write with its expected SHA-256 before and after, the note references a Move rewrites (each in its own style; code untouched), the frontmatter and HTML references that block a Move, the `media.track` change, the bytes Undo must retain, and named refusals such as `pinned-scratch`, `exists`, `name-collision`, `not-final-location`, `not-expressible` or `config-not-literal`. Applying with `--expect-premise <digest> --journal <id>` recomputes the plan and writes only if nothing changed; it never overwrites a file and never compensates by itself. `persist` and `keep-copy` add the exact `media.track` entry to a literal `brain.config`, parsed as syntax only. `BRAIN_MEDIA_REFERENCE_LIMITS` gains `rewrittenNotes` (200) and `preview` (1 MiB).

  The UI server captures every pre-image in the bounded change journal before the CLI writes, and refuses as `capture-capacity` when it cannot. A failed or interrupted effect is put back file by file, only where a file still holds what the effect wrote; anything edited since is left alone and reported, so the outcome is honestly `partial`. Undo checks the retained data and every file first, and refuses without writing when either changed. A restart compensates an interrupted effect and never re-applies it. Keep a permanent copy records its `kept` entry only after the copy is verified, and removes the copy if that record is refused; the original's bytes, path and pins are never touched.

  The UI SDK adds the `media-delete`, `media-move`, `media-persist` and `media-keep-copy` effect operations, `InboxOption.media` (the plan), the `kept` outcome status and `HygieneAction.outcome.media` (the receipt). A server and CLI ship together: an older server reading a `kept` result fails closed as `check_failed`.

- dd50bf0: A confirmed media effect can now be undone from hygiene review (#2781). `POST /api/hygiene/review` accepts `{ "operation": "undo-media", "journalId" }`, the journal ID on the resolved card's media receipt. It runs the same checks as Undo elsewhere, so it refuses without writing anything when the saved bytes were evicted or a file changed since. The response carries the Undo's receipt as `mediaUndo`. The card keeps its resolved status and gets the Undo's receipt. The review's `fixed` or `kept` counter drops, and the finding is pending again, on a new card.

  Undoing Keep a permanent copy now also removes its `kept` entry, after the copy and config are restored, so the original is pending again instead of reopening as `copy-missing`. The new `brain hygiene unkeep <id> --journal <id>` removes exactly the kept entry that journal recorded, or refuses `not-kept` and writes nothing.

  The UI SDK adds `HygieneReviewMediaUndoCommand` and `HygieneReviewRequest` (either command), with `hygieneReviewMediaUndoCommandSchema` and `hygieneReviewRequestSchema`; `HygieneReviewCommand` and its schema are unchanged. `HygieneReviewRead` gains the optional `mediaUndo` receipt.

- e1ce188: A module's cron job can now read another repository, including a private one (#3380). The module's config block lists the repositories it needs with the new core-owned `repositories` key, and `brain module list --json` reports them. The host fetches a listed repository only when the operator's new `BRAIN_UI_MODULE_REPOSITORIES` allow-list names it too, so an edit to `brain.config.ts` alone cannot widen access. The host fetches with the sync transport's credential into a private mirror. The job's worker reads that mirror through a Git URL rewrite, so a plain `git clone <url>` works there, and the worker never holds the credential. A job whose module asks for a repository the operator has not allowed fails before it starts, with an error that names the repository and the setting.
- 185f04c: Stabilize tainted-destination network approval cards, add scoped network approvals (`once`, `origin`, `session`), report truthful approval expiry attribution, and ship dedicated network approval UI components (#4966, #1763, #3595, #4967):

  - **Protocol & SDK (`@schlessera/brain-ui-sdk`)**:
    - Add optional `approvalUpdates`, `networkApprovalScopes`, and `networkGrants` capability flags in `client_hello` / `server_hello`.
    - Add optional `revision`, `origin`, and `network` (`NetworkApprovalOffer`: `transport`, `scheme`, `host`, `port`, `scopes`, `managedReference`, `suspendedGrant`, `classes`) on `tool_approval_request`; optional `revision` and `networkScope` on `tool_approval` / `tool_denial`; optional `expiryCause`, `networkScope`, and `grantedByGrant` on `tool_resolution`; and the `network_grants` server frame (`NetworkApprovalScope`, `NetworkApprovalOffer`, `NetworkGrantView`, `SessionNetworkGrantsResponse`, `ServerNetworkGrants`, `ToolResolutionExpiryCause`).
    - Export `NetworkCardController` on `@schlessera/brain-ui-sdk/server`.
  - **Host & HTTP (`@schlessera/brain-ui-server`)**:
    - Keep `toolName: "Network"` taint cards open across further occurrences of already-shown classes and healthy `recordingPending` writes, update in place with a new `revision` and arming window on new taint classes, reject stale/arming replies, and withdraw orphaned connections with `operation_cancelled`.
    - Distinguish `timeout` and `cancelled` (`host_stopped`, `safety_changed`, `turn_ended`, `operation_cancelled`, `grant_storage_failed`, `cancelled`) from explicit user `denied` on `tool_resolution`, Activity spans, and roadblocks.
    - Enforce `once` (single connection, excluded from `contactedHosts`), `origin`, and `session` grants (suspended on new taint class, never bypassing `network.deny`, voice restrictions, or managed GitHub acquisition `once`-only isolation).
    - Mount `GET /api/sessions/:id/network-grants` and `DELETE /api/sessions/:id/network-grants/:grantId`, and record `network_grant` and `network_grant_revoked` governance events (plus optional `egress_connection.approvalScope`).
  - **UI Kit & React (`@schlessera/brain-ui-kit`, `@schlessera/brain-ui-react`)**:
    - Add presentational `NetworkApprovalCard` and `ApprovalStack` components and Storybook stories in `@schlessera/brain-ui-kit`.
    - Wire in-place revision updates, arming-window protection, sending-before-resolution state, origin grouping, standing grant revocation bar, and truthful expiry receipts in `@schlessera/brain-ui-react`.

- 00e9dea: Report total stopped time and inference overlap at turn end, counting shared stops once.
- 4ff63be: Add a bounded observed content map and proactive repository discovery guidance to both live conversation providers, with one acknowledgement per accepted task.
- 3624e5c: Add opted-in diff-assisted propagation acknowledgements, configurable confidence/cross-check policies defaulting to balanced (0.7 with both checks), dry-run inspection and a separate scheduled prepass without changing document dates.
- 223ca15: Add bounded authenticated read-only session-safety sidecars, revisioned replay,
  scoped snapshot cursors and conservative client recovery. Preserve immutable
  occurrence/verdict IDs, explicit coverage and provider conversation bytes.
  Pin collection membership through paging and subscription, resync on adoption,
  preserve aggregates across duplicate deliveries and include supported Apify evidence.
  Invalidate unqualified reads when local pending input or recording loss changes
  without a committed evidence revision.
  Publish the named safety-store type used by generated React declarations.
  Review and Settings mutation capabilities remain unavailable; this slice does
  not activate the separately ruled pre-1.0 G6 admission semantic break.
- 0ec44c4: Keep up to ten outgoing snapshots per chat instead of one (#3588). `Draft.snapshots` and `DraftSaveRequest.snapshots` carry each held, returned or unconfirmed send as `{ snapshotId, requestId, text, fileIds, state, createdAt }`. The save that creates one counts every live snapshot of the chat across its drafts, tabs and devices in the same transaction and refuses the eleventh with `409 DRAFT_OUTGOING_FULL`, before anything is sent; Cancel, an upload failure, dispatch and a recovery read edit a snapshot in place and never need a free slot. Accepting a message releases only its own snapshot, and only a returned snapshot can be deleted, which starts its files' seven-day clock. `SessionDraftLimits` advertises `maxOutgoingSnapshots`, a delete that would drop a held or unconfirmed snapshot is `409 DRAFT_OUTGOING_PENDING`, and the save body bound rises to 4,390,912 bytes. `Draft.outgoing` and the single-slot write keep working, and a slot saved earlier becomes the first snapshot.
- 1619741: Add password-mode owner review of individual finalized safety triggers with durable retries and live authority checks, implementing the approved pre-1.0 change to unconditional restriction.
- 13f21db: Pi runs on the host's curated tools by default. Managed input-safety collection refuses every loaded Pi extension, so an installed extension used to fail the first Pi turn and latch the safety recorder. Installed extensions now stay installed and inactive, and startup names them. The new `BRAIN_UI_PI_EXTENSIONS` setting (`curated`, the default, or `discover`) selects discovery for hosted servers. Hosted Pi now inspects its extension configuration as data, without importing or installing anything, before every roster read and turn. When that configuration would fail every managed turn (with `discover`, any extension; otherwise, a configured package that is not installed), Pi lists its profiles as unavailable with the new `unsupported-configuration` reason. It then refuses the turn before a worker starts, and Claude keeps running.

  Breaking before 1.0: `createPiBackend`'s `loadExtensions` now defaults to `false` (was `true`). Pass `loadExtensions: true`, or set `BRAIN_UI_PI_EXTENSIONS=discover`, to keep discovery. With discovery on, managed turns still refuse loaded extensions. The maintainer ruling is recorded on #3658.

- 297f6a7: Pi gets host-owned web tools. Ordinary governed and strict interactive sessions list `web_search`, `fetch_content`, `get_search_content` and `source_check`. Each call is forwarded over the worker's bridge to the host, which binds it to the turn's principal, session, profile and policy revision. The host runs the call in its own web executor and keeps provider configuration and credentials out of the worker. Parameters follow the pinned pi-web-access tools, narrowed: no endpoint, proxy, command, local-path or credential field, and providers are limited to the curated catalog and the subset the host admits. Answer mode, summaries, curator review, video analysis and browser-cookie or credential-command modes answer an explicit `unsupported` result. A `responseId` is a host handle scoped to the calling session. Calls are bounded in bytes, fan-out, concurrency, queue and deadline, and are cancelled and drained with the turn or the executor. Every result passes the input-safety collector before the model sees it. Autonomous turns get none of the tools. Until a host configures an executor (the production executor is a follow-up), the tools are listed and refused before they run.

  The SDK adds the four tool contracts, `WebToolEnvelope`, `parseWebToolInput`, `handleWebTool` and the optional `BackendBridge.webAccess`. `get_search_content` and `source_check` results now taint a session as `web_fetch` and `web_search`.

- 3715b29: Retry private-state alias checks after filesystem churn. A persistent failure refuses boot with OperationalStateAliasVerificationUnavailable and its underlying cause; a later incomplete admission check reports private_state_unverified and the next verified check recovers automatically.
- c648b93: **Breaking (taint policy, #3246):** a validated request through the brain CLI's provider relay no longer taints a governed session, and taint no longer narrows it. Reranking and WebFetch now work in either order, instead of whichever came first refusing the other with `taint_allowlist`. Every other control still applies to these requests: the egress deny and allowlist rules, exact origin, recipient and route authorization, byte ceilings, budgets, cancellation and accounting. Worker HTTP and `CONNECT` traffic cannot claim the exemption, even to a provider's host.

  Migration: after untrusted input, taint alone no longer keeps content from a session's approved providers. Use `egress.deny`, `allowlist` mode or `BRAIN_UI_CLI_PROVIDER_ORIGINS` to fence a provider. No configuration or wire shape changes. The `egress_connection` governance event gains an optional `provider: true` field (additive), set only on a validated provider-relay request. A later turn no longer counts such a record's host as one the worker already contacted, so a provider request never lets worker traffic reach the provider's host after taint.

- a3395c4: Discard failed Git packing outputs, preflight conservative headroom, and report existing garbage in maintenance and storage packing JSON. Storage packing accepts a dry run and adds garbage accounting and a conservative packing requirement without changing existing headroom fields. Named skips use optional metadata while preserving the existing CLI reason enum.

  Hosted maintenance publishes Git only after a zero exit and a complete successful JSON Git result; uncertain reports discard Git while other validated outputs publish. Successful publication uses the existing publisher.

  Nonzero-exit Git discard applies only to routine maintain and explicitly tagged Git maintenance. Other commands publish Git and worktree output together, preserving the metadata needed to continue or abort a conflicted merge.

  Routine maintenance explicitly requests JSON and drains its bounded report independently of the caller before selecting Git output. Explicit human output keeps its CLI rendering. Cron Activity records publication and named discard reasons, including incomplete reports, so scheduled packing cannot silently discard a successful pack.

- a3395c4: Scrub up to 64 journal-store directory entries per idle maintenance pass, quarantining verified orphan files while retaining their quota charge and reporting counts, skips and integrity failures in maintenance Activity.

  Retry quota-refused scrub candidates individually, preserve unexpected object types, and contain pending-file recovery sync failures per reservation. Optional capacityBlocked metadata reports deferred quarantine charges without changing existing reason values.

  Bound directory enumeration to 4 KiB per pass on the qualified Linux runtime, contain individual read errors in optional readFailures diagnostics, include quota-refused orphan bytes in the report, and retry interrupted producer recovery during idle maintenance.

  Admit the optional quarantine schema on first scrub rather than allocating it during upgrade. Near-cap journals keep ordinary writes usable and report an optional schemaSkipReason until the schema fits.

- a3395c4: Restrict workspace access in default governed and strict turns to read-only inspection. These turns no longer scan writable workspace aliases, read checkout ignore policy, retain workspace change rows or charge workspace bytes. Existing retained history remains readable.

  Add an authenticated per-session (and draft) code-changes preference API. Enabling it takes effect at the next admission and preserves the previous writable mounts and alias scan. Ordinary workspace files keep per-file journaling; covered Git checkouts retain one endpoint receipt per checkout, with ignored files and intermediate versions no longer retained. The worker learns its mode through append-only turn context; read-only guidance names the session switch and managed worktree alternatives for edits, installs and builds.

  Keep governed note writes live when the optional workspace is absent, retaining and charging newly created content until the next default admission seals it. Skip mounted checkout metadata traversal in inspection turns, preserve handoff prompts through actual preparation, and return actionable install refusals without denying checkout reads.

  Preserve ordinary note history when Btrfs reports an update through an inspected hard-link alias. Keep unbound interactive backends read-only, qualify workspace existence before protected-parent preparation, and omit inspected checkouts from strict/private-index data copies. Preserve ordinary ignore rules for absent areas, honour policy in status, keep inspection commits independent of brain size, cancel writer inventories with admission, and preserve read-only package verification.

  Keep overlapping turns’ retained versions separate, and charge retained checkpoints independently of journal exclusions. Restore strict Pi repo-relative checkout reads through a sealed source overlay with provider masks. Preserve explicit owner symlink protections and guard privileged application routes even without governed admission. Keep both backends’ handoff prompts stable using the resolved sandbox, append workspace remedies only after filesystem permission failures, and make status protection inspection read-only.

  Reapply secret symlink-target masks to strict checkout read aliases, qualify the actual checkpoint source and preserve scratch-cleanup ordering for writable scans. Keep steering classification and ordinary journal scope per turn, including retained predecessors across excluded directory renames. Align private metadata transport and fixed-reader request bounds for escaped long paths. Distinguish markup source reads from destination writes, explain failed mask writes, give read-only failures a fixed conditional workspace remedy without attributing their path, and recognize Pi bash exit codes. Preserve historically refused handoff notes and report unresolved status type qualification without guessing or writing live paths.

  Repeat provider folder masks on all staged writable area aliases, preserving secret-mask dominance and unmasked writes. Use the same conditional remedy for read-only bash/file/host failures, including mkdir and Git diagnostics and writes outside the checkout; no command or path parser denies execution.

  Keep native control replies, intent files and stage rows at their existing 64 KiB limit independently of the larger escaped-path request bound. Large worktree growth replies again omit unflagged details while preserving their flags.

- 713e956: **Agents can now read the PDFs and text files a conversation was sent (#3154).** A new `read_attachment` tool (`mcp__brain-ui__read_attachment` on Claude, `read_attachment` on pi) is in every interactive session's tools, with or without attachments. It reads one original a message of this conversation sent: PDF text by page, at most 20 pages per call, or a text file of any extension by byte range, at most 65,536 bytes per call and 262,144 per turn. A `next` cursor continues a cut-short result, in this turn or a later one. Each result says what it read: `read`, `partial`, `no_text` (a scanned page; no OCR is run), `encrypted` (no password is supplied), `malformed`, `failed`, `unavailable`, `changed` or `refused`. PDFs are parsed by pdf.js in a short-lived child process with a 30-second, 20-CPU-second and 1 GiB limit, two at a time per host. Contents are never injected when a file is sent: the first message carries references only, and new messages' `<brain-attachments>` block names the tool.

  `@schlessera/brain-ui-server` now depends on `pdfjs-dist` (Apache-2.0, `^6.3.289`, the range `@schlessera/brain-ui-react` and `@schlessera/brain-render-puppeteer` already use), and adds migration 078 (`attachment_reads`). The SDK adds the tool contract, `AttachmentReadResult`, `handleReadAttachment`, `formatAttachmentRead` and `BackendBridge.readAttachment`.

- 7e69bfd: `brain video watch` works in a governed or strict worker that holds no Gemini key: the host's provider relay now carries the Gemini Files lifecycle a local video needs. The relay hands the worker a token URL in place of the provider's upload URL, accepts a provider upload URL only on the authorized origin's `/upload/` path, and polls, deletes or names in a generation only the files its own uploads created. A blocked budget refuses the upload before any byte is sent; polling and deletion never wait on a budget, and files a cancelled or killed worker leaves behind are deleted when the turn's relay stops. Each step is a relay attempt with operation `files`, priced at zero because the Files API is free. A relayed worker no longer reports `capability=video`.
- b1843c5: The cut-off tag and the live-conversation end divider now survive a reload (#3729). `DialogueEvidence` gains two additive kinds: `voice_interruption`, retained when the voice service reports that it stopped a reply (with the reply's `outputId` when the service names one), and `voice_end`, retained when you end a conversation, with its start and end time. ui-server writes both on its existing dialogue path. Neither enters the voice service's history.

  The chat now draws both marks only from that retained evidence, so a live chat and the same chat reloaded look the same:

  - A reply shows the "cut off" tag only when a retained interruption names it. A reply with no recorded interruption never shows it.
  - The end divider shows the retained duration. Pausing, a lost connection or a voice service that closes does not end a conversation and draws no divider.

  A client from an earlier release refuses a dialogue page that carries the new kinds. Update the client together with the host.

- 70970e4: Add Security settings for exact origin and opaque tunnel source trust and separate data-sending permission, using protected exact-byte owner review. Show repository scopes as disabled/unverified until enforcement is available. Authenticated callers can read sanitized trust facts without gaining mutation authority; older hosts remain read-only.

  Recheck live read authority after waits, discard private reviews on owner loss, recover expired prepared reviews, and prevent refreshed drafts from restoring revoked permissions or removing replacement rules.

  Keep editor transitions explicit, clear drafts after denied reads, allow leaving unknown outcomes, recheck enforcement on writes, preserve unchanged selections using observation-only rule instances, and refresh enforcing policy facts with trust settings.

- 18a0ba3: Register multiple dictation providers, discover their destinations and capabilities,
  and persist an owner-controlled default with revision checks. Bind session minting
  and saved-audio uploads to the explicitly disclosed provider, and reject retries
  that change a receipt's provider. Preserve bodyless clients and legacy by-value
  registration while exposing additive protocol types and client helpers.
- c89c5b8: **Breaking (pre-1.0, #3429):** on a governed or strict turn whose worker runs behind the turn egress proxy, shell commands no longer taint the session through the command classifier. Such a turn stops recording `taint` with `source: "fetching_command"` or `"unclassified_command"`; the proxy's `egress_connection` taint, recorded at the first admitted connection other than the inference relay, is the shell signal there. An ordinary command such as `brain diagram --help` or `cat notes/x.md` leaves the session clean, while web tools, other MCP servers, `workspaces/` and inbox reads through file tools, and marked files still taint. Turns without the proxy keep the classifier unchanged. Known gap: on a proxied turn, a shell command that reads an untrusted local file without opening a connection does not taint.
- 46085b2: Report quarantined staging refusals as recovery and expose unresolved journal records with their first cause on authenticated status.
- 3988a9b: BREAKING (pre-1.0, approved for 0.45.0): `propose_policy_change` now refuses previously accepted unclosed frontmatter, annotated opening fences such as `---yaml`, and closing prefixes such as `---x` or `----` before approval. Submit closed, standalone `---` delimiter lines, optionally followed by spaces/tabs. Accepted BOM, LF/CRLF and EOF forms retain exact bytes; valid replacements can still repair existing ambiguous policies. Other frontmatter parser callers are unchanged.
- 0f6476d: A tainted interactive session now asks before reaching a new destination instead of refusing it silently (#3430). When a governed or strict turn behind the egress proxy connects to a host outside its `taint.egress.allow` list and the hosts the session already contacted, the user sees a `Network` permission card naming the host, what tainted the session, and that allowing it admits the host for the rest of the session. Allowing admits the connection and every later one to that host in the session; declining refuses it with a 403 whose status text and body tell the tool the user declined. Voice turns still refuse without a card, autonomous turns are unchanged, and `deny` and `allowlist` egress modes still refuse first. `startEgressProxy`'s `taint` option gains an optional `approve` callback.
- 00e9dea: Attribute turn-end index waits to queued path counts and measured update receipts.
- 5b00663: Turn journal summaries add an optional `keptFiles` count: the distinct paths whose content, steering, policy or workspace change the journal retained. Metadata-only index entries, ignored paths and `other` entries are excluded; `changedFiles` keeps counting every observed path. The collapsed receipt now names retained files, so a turn that only refreshed the search index reads "0 changed files". A partial journal's count reads "At least …", and a summary recorded before this field names its recorded entries ("1 entry recorded") rather than files.
- 00e9dea: Compare turn timing, host load, queue waits and stopped time across builds through the owner Activity API.
- 15f40f3: Typed chats can now be deleted by their owner. When an authenticated typed request creates a backend session, the host records a content-free owner binding, so `POST /api/chat-deletions` accepts that chat from its owner. Chats created before this change still refuse as `unavailable`, and other principals get the same answer as for a chat that does not exist. The session catalog's `persistSessionStub` takes an optional `ownerPrincipalId`.
- f7eb0e4: Let a user mark a brain file untrusted (#2673). Any principal that can read a file may mark it, and only the owner may clear a mark. A chat that then opens the file with its file tools records `taint` with `source: "user_marked"` and runs under the tainted session's outward and egress rules. Marks live in the UI database, survive a restart and `brain index --force`, and stay with their old path when a file moves, where only the owner sees them as missing. The capabilities note now names marked files among the untrusted sources.
- 3715b29: Refuse boot with OperationalStateAliasVerificationUnavailable and the original scan cause when bounded private-state verification cannot finish. Later admission refuses both governed and strict turns with private_state_unverified, without a strict fallback, and recovers on the next verified check.
- a947ff1: A worker's own proxied connection now waits for its turn's announced session binding before its first admission snapshot, as host relays already do. A new chat's binding that committed while a connection was being admitted no longer refuses that clean request as `safety_changed`. The wait covers that turn's binding writes and every catalog write submitted before them, governance events included. A catalog write submitted after the announcement no longer extends it. An earlier write that stalls on the shared writer still delays it, up to the admission bound, and so can an earlier taint event, whose commit is queued only after its reservation returns, behind any write queued meanwhile. A catalog without `submitted()` still waits for every write; one with neither method gives no wait, and on a host that records safety the connection is admitted only once its binding has committed.

### Patch Changes

- c26fb22: `edit_file` now writes `new_string` exactly as given. Before, `$$`, `$&`, `` $` `` and `$'` in it were expanded as replacement patterns, so LaTeX display math, a price like `$$5` or a shell snippet changed on its way to disk. This applies to the pi backend's direct edit and to the hosted application route. The Claude backend now also records the version of a native `Edit` from the same literal bytes the runtime wrote, so a later write to that file is no longer refused as stale.
- b080432: A failed start and `close()` now unwind the same ordered disposer stack (#2514). Normal shutdown declines pending Apify and sync policy reviews, waits for a running index update, and closes the host web tools; an ephemeral journal's web executor state is removed on both paths. A failed start flushes storage history before closing it, removes the ephemeral storage cache with the journal, and closes the native leases before host execution and the database. A failing cleanup step is reported and later steps still run.
- c07f5f6: A conversation turn's `inbox_add` no longer refuses a still-valid turn when a journal observation or a scope pause begins while it stages its arrival (#2869). Before, the arrival's staging writes ran unchecked through such a hold, and the final check then refused with "Inbox principal or turn is no longer authorized" and removed the staged files during the hold. Now every intake write (staging, publication, the receipt commit and cleanup) waits for the hold, bounded by the existing 60-second wait shared across the whole intake, and is checked again in the tick it runs. The turn, its principal and the provider masks over the staging directory are checked again after the wait, and one item is accepted once the hold ends. Revocation, turn replacement and cancellation still refuse at once, and a hold past the bound refuses with nothing accepted. Cleanup of an abandoned arrival never runs during a hold: when it cannot run in time, its receipt stays queued for reconciliation.
- 3b3c1be: Storage history no longer records "Brain: 0 bytes" as complete evidence when the brain root has no disk mapping. When core inventory fails, or a store that may hold bytes has no capacity or one of unknown identity, its owner's per-disk logical and allocated totals are now recorded as unknown (`null`) on every disk the store could be on, and that disk's coverage is partial. Measured rows on a disk stay as a lower bound. A known zero is kept when every store of that owner is mapped to another disk, and an absent optional store still places nothing. Hosts that list unmeasured app stores (such as native checkpoints) now record App as unknown, not 0, on a disk with no measured App store, and those disks read as partial.
- 85497b3: A reference worktree's journal observer no longer keeps a checkpoint the native lease owner refused before recording its lease. An abort while the checkpoint was being recorded in the worktree ledger, or while the owner settled the worktree's interrupted release, left the identity retained, and the observer's shutdown then failed with "native checkpoint(s) remain retained after shutdown". The lease owner now acknowledges one release of an identity it refused before any lease existed, without asking the pool to delete anything, and a ledger record that fails never reaches the pool. A checkpoint whose lease was recorded keeps its retryable cleanup, and a pool identity with no recorded lease still cannot be deleted.
- b7202e6: Bind immutable read identity evidence to independently published Settings owner approval. Record unavailable qualification for missing or mismatched approval, repository transfer/name reuse and replaced policy roots, and recheck inside the write transaction after waits. Bind publication to the qualified native filesystem and live-brain subvolume UUID, preserving ordinary restart while refusing recreated roots and unqualified hosts. Source trust remains disabled.
- 615a7fc: Bind immutable reference read evidence to the requesting turn's fresh managed GitHub identity observation, including reused acquisitions. Refuse reads whose observation does not match their sealed acquisition or changes before recording.
- 1140799: #3799: both backends' fixed system brief (the append a new interactive session retains) now names the host GitHub tools by the backend's visible names. It says the worker holds no GitHub credential, so `gh`, `curl` and WebFetch cannot act as the user on GitHub. When the tools answer `unavailable` or `policy_denied`, the model is to tell the user what they said and stop rather than fall back. A session retained earlier keeps its append byte for byte. A raw shell connection to GitHub's API still waits on its `Network` approval card. The `BRAIN_UI_GITHUB_TOOLS_TOKEN` reference now covers the write tools and the fine-grained permissions they need. The hosting guide gains a section on setting up the GitHub tools.
- 462afad: A session's history read between a turn's result and the end of its teardown now waits for that turn's boundary. Before, it could replay the answer without its turn id, so a tracked session could never clear as seen. The wait is per session and bounded by the existing boundary deadline.
- c67d588: A turn's first `reference_source` call is no longer refused by the turn's own maintenance commands (#4079). Every maintenance command reserves the whole default 256 MiB maintenance budget, so a reference Git command that started while the turn's scratch check ran, or a boot-time `brain scratch prune`, was refused at once. The tool then answered the generic `unavailable` with no retry guidance. Now each reference Git command waits up to 30 seconds for the budget to free, and a request still refused after that answers `busy` with "nothing ran, retry" guidance, never `unavailable`. An awaited scratch check waits up to 3 seconds the same way, so a short reference command no longer leaves `.brain/scratch/` read-only for the turn. A longer holder, such as an index, still leaves it read-only after that wait. The synchronous scratch check and the bind-time revalidation of lapsed sources still refuse at once. Neither wait adds an allowance: both stay inside the existing budget.
- 18da31b: Creating a reference grant now refuses a target or creating owner login that expires while the request waits for the write worker (#4169). The route stamps the request's time before that wait, and the expiry check inside the writer transaction compared against that stamp, so a login that expired meanwhile still passed. The check now reads the clock inside the transaction and refuses as `Unknown principal` (404). The stamped time still records the grant's `created_at` and drives retention of revoked grants. Revoking a grant is unchanged: its time only records `revoked_at`.
- 1cd5fd4: Four more write-worker procedures now refuse a login that expires while the request waits for the write worker (#4176). Each stamped the request's time before that wait and checked the login's expiry against the stamp inside the writer, so a login that expired in the meantime still passed. Saving or binding a session worker profile now refuses it with `401`. A push subscription binds no device and answers `false`. A storage notice attempt returns no attempt and records nothing. A hygiene review command refuses it as `HygieneAuthorityError`. Each check now reads the clock inside the writer. The stamp still records `updated_at`, `created_at` and `attempted_at`, drives the draft-preference cleanup, and judges the storage notifier's reversed-clock guard, eligibility windows and quiet hours. Revocation is unchanged, because it was already read from the row inside the transaction.
- c7717da: Attribute structured Claude `Grep` content rows only to filenames proven against the worker's stable checkpoint view and runtime-reported working directory (#4347, #4943, #4608).

  - Thread runtime hook `cwd` through `inputSafety.begin` and `inputSafety.result`; missing or conflicting working directories cannot certify relative candidates.
  - Resolve candidate paths through a single host view resolver backed only by immutable strict/restricted checkpoints (never a governed live brain), honoring the private index over `.brain-index`, hidden `.git`, empty `.brain-cache`, provider folder and visible masks, `.env*` masks, `readPaths`, `maskPaths`, and symlinks without pre-normalizing `..`.
  - Retain unknown coverage on filename-less single-file `Grep` rows with an apparent candidate unless the searched path is proven to be a directory or verified line-by-line against an immutable note.
  - Retain synthetic marked joined-filename signals and conservative unknown coverage on multi-line structured `Grep` content while preserving ordinary directory matches and product mark-path restrictions.

- 6aca354: An active turn now handles an edit or sync of `trusted_sources` in `context/policies/governance.md` while it runs. Before, every admission that read trust kept refusing until the next turn or a Settings read, model relays and unrelated destinations included, and an open stream from a removed source kept running. Now, within about a second, the turn keeps trusting only the rules the edit left unchanged. A removed or retargeted source's open connection ends with `source_trust_changed`, while unrelated trusted sources keep streaming and model relays stay admitted. A background reconciliation then publishes the new trust revision, and newly added rules apply only after that.
- 7b1ecb9: `SqliteWriter.close()` on a worker-backed writer now settles only once the write worker's thread has exited (#4369). A statement the thread never finalized could keep its connection open, and still holding a lock or checkpointing, after `close()` had resolved, so a connection opened right after it (a migration on reopen, for example) failed at once with `database is locked`. Every caller of `close()` now waits for that same exit, a writer whose thread already stopped still closes at once, and `guardSqliteCleanup` bounds the wait for the thread like any other pending storage request.
- 6aca354: A changed trust policy no longer waits behind automatic indexing. The durable trust projection now has its own lock apart from the brain document lock, so a turn that starts after an out-of-band `trusted_sources` edit projects the new rules and is admitted while an index holds the brain lock. Settings publications keep their serialization: a Settings commit holds the trust projection lock from its base check through its own projection.
- 8e33633: `server_hello.capabilities.sessionSafetyFutureRules` now reflects whether the host can both prepare a protected Settings rule and enforce origin/recipient rules (#4436). Hosts where Settings preparation is unavailable (such as non-Linux hosts) or runtime origin enforcement is disabled advertise `sessionSafetyFutureRules: false`, so the UI offers only single-input review while legacy `safetyCapabilities` fields and individual review remain unchanged. Combined future-rule preparation now checks availability and completes Settings preparation validation before creating a single-verdict request, leaving no unbound prepared row in `safety_review_requests` on refusal.
- eef14f5: Cron jobs and cron module discovery now check the same private-state layout as the server (#4498). One function derives it for all three: the inbox poke token file, the storage transfer cache, the turn journal, the native lease database, the web executor state and, when configured, the compute state directory. Before, cron checked only the lease database and the UI database, so an alias of the turn journal (or any other skipped path) into the brain went unnoticed by cron while the server refused it. Cron now refuses that host as the server does. The cron runner reads `BRAIN_UI_INBOX_POKE_TOKEN_FILE`, `BRAIN_UI_COMPUTE_KEYS` and `BRAIN_UI_COMPUTE_STATE_DIR` for this and carries them in the emitted runner environment; no scheduled job receives them.
- 8688349: Recognize numbered Claude search results verified against a single ordinary note in the strict worker's read-only checkpoint.
- 8688349: Keep active turns and their outstanding safety records intact when scheduled work opens the database.
- 8688349: Keep Claude text attachment pages small enough to show the next cursor inline.
- d1316ea: Concurrent connections and tool admissions wait up to two seconds for pending safety evidence. Dispatch uses the settled recipient policy and recording state.
- cd28299: A turn's host effects no longer refuse as lost authority while a healthy sibling connection's evidence write is still pending in the same chat (#4578). Before, Markdown application and `inbox_add`, and every effect behind the bridge's live authority check, refused at once with "This turn no longer has current principal authority" or `authority_revoked` while their principal, authorization and policy were all still valid; the hosted application refused at its share check and wrote no Activity record. Now such a write holds the turn's effects like a journal observation: the effect waits for it to settle, bounded at two seconds of one unchanged pending state as tool admission waits (#4569), and checks recording and authority again, synchronously, before it commits. Nothing commits while the write is pending. Recorder loss, a failed write and revocation still end the wait and refuse at once, a journal observation or scope pause still holds the effect under its own 60-second bound, and a write still pending past the bound refuses as before. Network taint approval cards keep their existing handling of a sibling's pending write. The hosted application now records each of its refusals in Activity, as the application does without inbox tools.
- 8c3fa56: Align causal admission's unresolved-occurrence check with the ordinary safety projection (`hasUnresolvedSafetyOccurrence` in `safety-store.ts`) so proven `not_delivered` fetch denials and trusted admission occurrences no longer keep causal admission restricted or trigger extra `outward.allow` approval cards, while preserving own-input exclusion, independent revision checks, contradictory-exposure restriction restoration, failed-collection restrictions, and recording-gap restrictions (#4610).
- e306256: Capture the root host safety snapshot after pending recording settles in `createPermissions` so `safety_admission_expired` receipts always record the root revision at card creation rather than a pre-settlement snapshot, and fail closed instead of substituting the causal view's local revision if the root snapshot is unavailable (#4612).
- ead74ba: Retain conservative unknown safety coverage when an unhooked turn receives empty or display-only search tool results (`Grep`, `Glob`, and `grep`), because display bytes cannot establish a supported complete empty search result (#4619). Ready structured hook collection continues to disable display fallback and keeps complete structured empty search results clean.
- 801259f: Account for eligible pending sibling safety evidence across the bounded host approval wait (#4636):

  - `createCausalAdmissionSafety.pendingRecording` now observes eligible in-scope sibling taint reservations throughout the active wait rather than only at yield boundaries, and verifies settlement proof under a consistent read snapshot so a second sibling reserved during an active wait and settled last does not cause a false refusal when final policy permits dispatch.
  - Claude `canUseTool` now awaits `pendingRecording` before checking a cached outward approval card, and Claude `canUseTool`, `fenced` PreToolUse hooks, and Pi `decidePiToolPermission` refresh their admission baseline to the settled post-wait snapshot when recording was already pending before the first wait.
  - Independent non-awaited revisions, authority/policy/trust/scope changes, pending evidence at the unchanged deadline, and tainted recipients rejected by final policy continue to refuse.

- ad9e01a: `BRAIN_UI_AUTONOMOUS_YIELD_AFTER_MS` now reaches the autonomous turns the inbox dispatcher starts (#4680). It was validated at boot and then dropped, so an autonomous lock holder always yielded after 20 seconds whatever was configured. Unset, the backend still receives the 20-second default. Production dispatch stays off; this applies wherever the dispatcher runs.
- 666c81a: The Activity prune keeps a finished run's span detail for a fixed seven days (#4683). An `activity.retention.detailDays` row in the settings table is no longer read; nothing ever wrote one, so a host keeps the seven days it already had. `detailRetention.days` in the runtime stats stays 7.
- ad9e01a: A module settings, enable or disable call that the `brain` CLI fails now reports `brain module settings failed …` (or `module enable`, `module disable`) instead of `brain hygiene failed …` (#4723). Only the error text changes; the module routes keep their status and body shape.
- 666c81a: Internal: the hosted stores share one write-tail helper beside the write channel (#4724). The reference-write and draft `settled()` waits now also wait for a write submitted while they wait, as every other store's already did; no route, frame or stored row changes.
- ad9e01a: Ten JSON routes now apply the documented 262,144-byte request cap and answer 413 `{ error: "Request body too large" }` when a body declares or streams past it (#4756): starting a Storage scan, chat deletion, code history revert, marking a file untrusted, dictation settings, `POST /api/voice/session`, turn revert, creating and updating a voice persona, and `PUT /api/settings/voice`. They read through the same capped reader as every other JSON route instead of buffering whatever the server-wide request limit allows. Each keeps its own 400 for malformed JSON, and `POST /api/voice/session` still accepts a request with no body and ignores a non-JSON one without reading it. `POST /api/skills/install/zip` now counts the archive upload as it streams and refuses past the archive limit plus multipart headroom before the multipart parser runs, with the same 400 `Archive exceeds 100MB.` as before.
- 93908f4: The human-owner check outside `app.ts` is one predicate, `isHumanOwner`, and the storage maintenance, attachment removal and turn revert routes share one `requireHumanOwner` middleware (#4757). A human owner is a principal of kind `owner` or `ambient` that did not authenticate by delegation, which was already the rule of the live-persona routes and the conversation host. No principal the server writes changes outcome at any route: the server never pairs kind `owner` with a delegated auth method, so the extra condition only refuses a hand-built row the schema does not forbid. Every status code, body and header stays the same.
- 93908f4: The trust settings and owner safety review routes share one exact-Origin check (#4759): an `Origin` header must be present, the expected scheme must be `http` or `https`, and the two origins must be equal. The expected origin takes its host from the `Host` header (the request URL's host only when the header is absent) and its scheme from the first trusted `X-Forwarded-Proto` value. The safety review route now reads the host from the `Host` header instead of the request URL, which under Bun name the same host. Two requests are now refused that one route accepted before: a trusted forwarded scheme other than `http` or `https` (such as `foo`) at the safety review route, and an Origin of `ws://…` with a trusted forwarded `ws` at the trust settings route. Both routes keep their refusal bodies.
- ad9e01a: The cron runner prices a gated job's provider-relay spend from the brain the job runs in (#4761). With `BRAIN_PATH` unset it used to read and write the model-pricing cache under `$HOME/brain` while the job ran in `/data/brain`; both now resolve from the cron configuration's own brain path. With `BRAIN_PATH` set nothing changes, and no environment variable or default changes.
- 93908f4: The private relay socket directory is created and verified by one module (#4764). The inference relay, the provider relay and the module GitHub relay now do what the egress proxy did: under a separate worker identity they set the directory's and the socket's owner and group to the server's explicitly instead of relying on what `mkdtemp` produced, and they remove the directory when setting the socket's mode or owner fails (the inference and provider relays left it behind before). The launcher's checks before it mounts a relay directory refuse exactly the layouts they refused before, with the same errors; a provider-relay socket beside the egress proxy that does not conform still withholds the provider relay instead of refusing the launch.
- 252de7d: Internal: the autonomous-turn checkpoint and schedule admission bound their stored text with one shared `clipUtf8` (#4773). The cut is unchanged: at the last complete UTF-8 sequence at or below the byte limit.
- ad9e01a: Six routes that carried their own capped body reader now read through the shared one (#4774): draft saves, binds and image uploads, the markup layer upload, schedule requests, saved-audio transcriptions, session and draft profile settings, and shares. Each keeps its own limit, status, error code and message. The session and draft profile routes (`PUT /api/sessions/:id/profile`, `/code-changes` and the draft equivalents) now refuse an over-declared `Content-Length` before reading the body, and accept the JSON media type in any case with parameters (`Application/JSON; charset=utf-8`), as every other JSON route does; any other media type is still 415.
- 99cda36: Lookups on the hosted server's append-only tables read through an index instead of scanning the whole table (#4798): unfinished dialogue conversations and aliases by owner, an inbox item's budget reservations, a thread's resolutions, an interactive share by run, and a run's notification intents. The `inbox_changes_thread` index, which duplicated the table's `UNIQUE(thread_id, seq)`, is dropped; the uniqueness rule is unchanged. No query result changes.
- 99cda36: The turn budget receipt reads its session and day scopes through indexes (#4799). A new migration indexes `turn_budget_usage(started_at)`, `turn_budget_days(day_start)` and `activity_run_rollups(session_id)`, so admission and every completed model response no longer scan every turn the host has ever run while holding the write worker. The day scope sums each turn's days in one grouped read instead of one query per turn, and rows reach the totals in the order they did before, so receipts are unchanged to the last bit.
- 666c81a: History replay reads every turn's journal summary and saved budget receipt with one statement per kind for the whole chat, instead of about seven statements and two receipt parses per turn (#4800). Resume, reconnect, the session route, handoff and live voice history return the same messages as before.
- 99cda36: Finding a session's previous turn for the cache-prefix comparison reads through partial indexes on root spans instead of walking every Activity span backwards (#4801), which on the first turn of every new chat covered the whole table. A root whose session id is only in its attributes is still found through its own index. The runs with open spans, read on every hourly prune and at boot, use a partial index on unfinished spans. The comparison's result is unchanged.
- 99cda36: Activity lifecycle reads fetch each turn's client timing receipt in their own statement instead of one query per lifecycle (#4802), and a lifecycle snapshot reads every run's sequence floor in one grouped query. An Activity subscribe and each pump batch that carries lifecycle changes now run a fixed number of statements however many lifecycles they return. The receipt keeps its byte cap in SQL, and the records and Activity frames are unchanged.
- 99cda36: Draft saves and uploads no longer read stored image bytes to compute byte totals (#4803). A migration replaces the draft-attachment index with one that covers each attachment's size and attached flag, so the host and pool totals read only the index, and a save reads its images' sizes without loading their BLOBs. Drafts still return their images unchanged.
- 99cda36: The one-minute inbox lifecycle sweep reads only the items that can need work instead of loading and parsing every inbox item three times inside the write transaction (#4804). One indexed query picks expired or snoozed Actions, work past its retention or schedule, failed work out of attempts, and finished work in a thread whose staging cleanup is not queued yet; each is re-read just before it is acted on, in the same order as before. Staging cleanup is enqueued once per thread instead of once per finished item on every tick, and the Actions cap reads only open decisions. Every transition, notice, suppression, dead letter and cleanup item the sweep produces is unchanged.
- 99cda36: Building the wikilink map takes each entry's type from its directory entry and calls `stat` only for symbolic links (#4806), instead of awaiting a `stat` for every file in the brain. Symlinks keep their containment check, and the map, including which file wins a shared slug, is unchanged.
- 99cda36: The temporary quarantine directory an in-memory database gets is removed when the host execution is released, on app close and on a boot that fails after it was created (#4807). Before, every boot with `DB_PATH=":memory:"` left an empty `brain-ui-quarantine-*` directory in the temporary root. A file-backed database's `brain-ui-quarantine` directory beside it is never removed.
- 38d5bb8: ui-server compiles each fixed-text SQLite statement once per connection instead of on every call (#4808). About 115 call sites, including the principal lookup every authenticated request runs and the statements of a draft save, now take their statement from `db.query`, which `bun:sqlite` caches per SQL string. The statements, their SQL text and their results are unchanged. `db.prepare` stays only where a cached statement would be wrong: a statement kept for a store's lifetime, SQL whose text varies per call, and the migration receipt insert.
- 666c81a: Internal: the draft store's outgoing-snapshot transition rules and its refusal classes move to their own modules (#4817). No route, response or stored row changes.
- 666c81a: Internal: no ui-server source file imports another in a runtime cycle any more (#4818). Five stores and their write-procedure modules now share leaf modules instead of importing each other; declarations moved unchanged and no route, response or stored row changes.
- 666c81a: Internal: run settlement and the inbox dispatcher no longer ask SQLite whether `inbox_budget_reservations` and `schedule_occurrence_items` exist before using them (#4820). Every database the package opens has run the migrations that create both.
- ad9e01a: `createApp({ dbPath })` now keeps hosted compute state beside the database it opens (#4821): `<dbPath>.compute`, or no state directory (hosted compute off) for `""` and `":memory:"`. It used to derive the directory from the environment's `DB_PATH` (or `./brain-ui.db`) before `dbPath` replaced it. An explicit `BRAIN_UI_COMPUTE_STATE_DIR` still wins. An embedder that passes `dbPath` and binds compute keys no longer sees job records it already has beside `$DB_PATH`.
- ad9e01a: A `VOICE_KEYTERM_LIMIT` that is not a number (for example `5OO`) now applies its documented default of 500 (#4822). It used to become `NaN`, which the keyterm builder read as "no terms" and cached as an empty vocabulary until the next forced rebuild. Unset or empty still means 500, and `0` still means no terms. Every other numeric setting keeps its current handling of an invalid value.
- 93908f4: The private index cache takes its clock as an internal option (#4852): `createPrivateIndexCache` accepts `now` and `timers`, defaulting to `Date.now` and the global `setTimeout` and `clearTimeout`, and reads time only through them. The production caller passes neither, so idle expiry is unchanged. Its tests pass their clock to the cache instead of replacing the process's globals and recognising the cache's timers by stack frame.
- ad9e01a: The masked `brain` CLI runs (private index builds, provider taxonomy, hosted compute) and turn data tree maintenance runs now await the worker launcher instead of blocking the server's event loop while bubblewrap sets up the sandboxed worker (#4862). Other sessions' frames, health probes and WebSocket pongs keep running during the launch. An abort that arrives while the launch is pending stops the worker as soon as it launches, and the run reports the abort as before.
- 38d5bb8: The inbox lifecycle sweep no longer probes every finished item for a missing staging cleanup on each tick (#4897). A new migration adds `inbox_cleanup_due`, kept by triggers to exactly the triage items whose thread has no cleanup for them yet, and the sweep reads finished work only from those threads. Its work no longer grows with the number of settled threads; the items it acts on, and the order, are unchanged.
- 38d5bb8: A draft save no longer rewrites the rows of images that are already attached (#4898). Updating `attached = 1` on such a row rebuilt the whole record, image bytes included, inside the save's write transaction, so every autosave of a draft with images read and rewrote each image. The first save that lists a fresh upload still attaches it, and an image a save drops is still deleted.
- 38d5bb8: The shared request body reader behaves the same for a `Request` built in process as the per-route reads it replaced (#4903). A declared `Content-Length` too long for a number is refused as over the limit instead of skipping the check; JSON bodies and share uploads copy each chunk as it arrives, so a stream that hands over one buffer twice cannot change the result; and a schedule request with no body and an over-limit declared length is answered "Request body too large." again.
- 38d5bb8: `createApp({ dbPath })` decides by value whether the compute state directory follows the database (#4904). A spread copy of resolved compute settings now moves beside the opened database (or is cleared for `":memory:"`), a resolved directory an embedder changed in place is kept, and a configuration without compute settings returns a handle whose `config.compute` is the settings compute uses.
- f940c26: The inbox lifecycle sweep no longer visits every queued staging cleanup on each tick to find work past its retention (#4993). Migration `104_inbox_work_expiry` adds a partial index of live work by status and expiry that leaves staging cleanups out, and the sweep's expired-work branch reads it, so its range ends at the sweep time. The sweep's rows, their order and the changes it makes are unchanged.
- f940c26: The draft, schedule, session-profile, voice-session, transcription, skill-archive and markup routes copy each request-body chunk as it arrives (#4996), as JSON routes and share already did. An in-process `Request` (an embedder's `app.fetch`) whose stream enqueues one buffer twice, changing it in between, now gets the answer the same bytes in separate chunks get. Requests over HTTP were not affected, and limits, statuses and messages are unchanged.
- e915641: A shared storage scan no longer refuses with `storage-scan-worker-reap-unavailable` when an inherited worker exits between its liveness probe and its `/proc` read. Before, the failed read counted the vanished worker as alive. Now the pid is probed again: a pid that no longer exists is dead, and a live pid without readable procfs still counts as alive.
- ce6a3be: A turn data tree run whose worker is already gone when its request is written no longer ends the host process. Cancelling a turn while its data-tree worker was launching, or a worker that died before reading its request, made the write fail with `EPIPE`, and that unheard stream error was an uncaught exception in the server. The run now reports the cancellation, or the worker's missing answer, as before.
- 13b0e4c: Four lookups that run on every turn or inbox tick now search an index instead of scanning a table that grows for the life of the host (#5071). The safety ledger's history-owner scope is read by every turn, every safety write and each subscribed socket's one-second poll. The session-taint join, the inbox drain's budget reconcile and the autonomous budget totals are the other three. Migration `105_hot_path_lookups.sql` adds the four indexes. The two inbox budget ones are partial, so the existing, more selective indexes keep serving their other statements. No statement, result or row order changes.
- 44b15f1: A hosted index refresh that exits 0 but leaves no readable index no longer reports complete. The host runs `brain index --json` and requires a well-formed success envelope plus a published `.brain-index/brain.db` that is a regular, non-empty file. If either is missing, it retries once, then records the update as `failed`. The cause names the failed check, the exit code and the output byte lengths, never the output itself. An application batch that publishes no index file fails the same way, without the retry. Only that update fails; the next one tries again.
- d3ad92a: Index update receipts, index warnings and application index errors no longer carry CLI or exception text. One sanitizer builds each from structured facts: the failed check, the exit code, raw output byte lengths, at most one allowlisted error code (any other code reads `unknown`), and the error's type and failure class. `index_capacity` comes only from a capacity code, or from the `worker_state_busy` or `worker_state_exceeded` class, never from text.

  A published `brain.db` must now open the way the host reads it: a supported `schema_version` in `index_metadata`, and one `documents` row read that no index can answer. A truncated, foreign or corrupt file is a miss, and a lock held by another connection is waited out briefly. An application batch succeeds only when its worker exits 0 within its deadline, answers `ok` and publishes a readable index. The success envelope must carry every documented counter as a number. The owner's own index request still returns a failed run's whole stderr.

  Maintenance worker results report the raw byte count of each output stream.

- 2050ebc: Harden `ui-server` SQLite write-worker isolation, safety consistency, shutdown draining, and asynchronous turn-worker termination:

  - Export write-proof `readSnapshot(db, fn)` and remove `Database.prototype.transaction.call` bypasses (#5130).
  - Type `procedureCaller` RPCs against each module's `setup()` and centralize wire error revival (#5133).
  - Share one safety-projection overlay reader across enforcement and safety history reads (#5134).
  - Route serving-phase automatic and owner safety recovery through the write worker with retry and zero serving-phase app writes (#5135).
  - Skip `WsHost.syncNetworkGrants` SQLite reads when no `networkGrants`-capable subscriber is connected, eliminate double reads, and scope safety-change notifications (#5131).
  - Contain malformed historical JSON columns per record in journal startup recovery, Activity orphan sweeps, and reference worktree reads/reconciliation (#5132).
  - Drain in-flight `exposing`, `withdrawals`, `revalidations`, and post-operation `settle()` work inside `referenceSources.close()` bounded by the shutdown grace signal (#5129).
  - Switch remaining turn-worker stop paths in `ui-backend-claude`, `ui-backend-pi`, and `ui-server/turn-scope` to `killAsync` (#5140).

- d51b3da: **Breaking (`@schlessera/brain-ui-sdk/schemas`):** Retyped every exported `*Schema` on `@schlessera/brain-ui-sdk/schemas` to explicit `z.ZodType<T>` annotations instead of inferred Zod builder AST types (`ZodObject`, `ZodDiscriminatedUnion`, `ZodEnum`), cutting ~12,880 lines of expanded Zod checker types from `dist/schemas.d.ts` and `api-report/ui-sdk.txt` (#5138, Option O2). Runtime validation behaviour and `.parse()` / `.safeParse()` / `.optional()` / `.nullable()` / `.refine()` are unchanged, while TypeScript access to concrete Zod builder internals (`.shape`, `.options`, `.extend`) on public `./schemas` exports is removed. Migrated first-party `@schlessera/brain-ui-server` and `@schlessera/brain-ui-react` callers off `.shape` access on public `./schemas` exports.
- bc60934: The hosted server's own SQLite connection writes nothing once its write worker opens (#5262): `createApp` makes it read-only right then, not only once it serves, so it never writes the same WAL file as the worker. The boot writes that ran after the worker opened moved: principal pruning, the scheduled-jobs principal and the recorded backend failures run before it opens; the schedule root's first insert, the invalid subscription mint date and reference-source recovery's catalog changes commit on the worker; and a governed turn abandoned between the two boot reconciliations is closed on the earlier connection. The native lease store's own connection is read-only once its writer opens too. With that, `takeTurns` (the lock the app connection and the worker took turns on, which patched `bun:sqlite`) and the app-write observer are removed. No behaviour a consumer sees changes.
- 7c4fda0: The hosted server's last writes on its own SQLite connection while serving moved off it (#5262): the compute host's job records (`compute_hosted_jobs`) commit on the write worker, the scheduled-jobs principal the journal's idle scrub uses is created while the app boots, a shared Storage scan reads its ownership from a snapshot instead of taking the write lock, and the schedule service reads its recorded root from a snapshot and creates a missing one on the write worker. No behaviour a consumer sees changes.
- cb27834: Internal hardening, no behaviour change (#5262): the Activity store, routes, digest, stats, notifier and push sender read SQLite rows through typed row mappers instead of untyped casts; every `bun:sqlite` connection outside `src/db/` now opens through one helper there; and the native lease state file records its schema in `PRAGMA user_version` instead of reading table SQL to decide what to migrate. An existing lease file migrates once on its next open and keeps every row.
- ec16d30: Long-running servers no longer accumulate per-run and per-session state that nothing will read again (#5263). The activity stream forgets an ended run's session once 256 newer runs have ended, and every run once nobody is subscribed; a live run is never forgotten while anyone listens. The stuck-run watchdog forgets a flagged run once it ends, and the stored notice still prevents a second one. A session's retry generation and invalidation are forgotten once none of its retry writes is in flight; a session whose clear failed stays invalidated. Without a capable client, a network grant change keeps a session for the next sync only while it has grants to send or a sent grant to retract. The Claude backend keeps at most 64 idle sessions' native file observations in memory, forgetting the least recently used only when their next turn restores them exactly from host storage; `NativeFileVersions.restorable()` says whether it would.
- 6ee02a5: Server shutdown and background timers no longer leave work behind (#5263). `close()` now closes the trust settings reader, which stops its policy watch and any pending recovery retry, and a closed reader starts no further reconciliation. The activity stream poll, the cron heartbeat, the brain sync keepalive, the autonomous turn principal check and the storage revocation polls no longer keep the process alive on their own. A scheduled job's tracking failures (a heartbeat, span-sink, event or `job_output` write, a database close after a failed start), a sync report that could not be written and a span sink that could not be removed are now reported on the job's stderr as `[cron-run]` lines, each once per stage and message; none of them changes the job's exit code or how its run is recorded.
- c9db936: Reference sources no longer keep an in-process authority fence for every source key ever fenced (#5398). Each key now counts what holds it: a lease, a managed GitHub acquisition, or a fence whose durable generation has not committed yet. The key is forgotten when the last of these releases. A request that captured a key before its fence is still refused. A released lease that is checked again later is refused by the durable generation it captured, and fence values are compared by order, so a key that is forgotten and fenced again is always newer than any earlier capture. If a release is missed, the only cost is a leaked entry; a fenced request is never let through.
- 36327b7: The `ui.db` write worker no longer remembers every session whose retained retry it ever cleared (#5449). It forgets a session's retry invalidation once the clear's DELETE has committed, since its procedures run in submission order and no older request can be stored behind it. A clear whose DELETE fails stays invalidated, so a later reservation is still refused and never dispatches the obsolete request.
- 41c0678: The hosted server's journal scrub resolves the principal its runs are attributed to without writing its read-only app connection (#5507). When the scheduled-jobs principal is missing or relabelled, the scrub now creates or relabels it on the write worker, where a write would otherwise fail with `SQLITE_READONLY` and leave the scrub silently stopped. A principal it cannot resolve (one that was revoked) is logged as a failed scrub with its cause. The cron runner and module discovery keep resolving it on their own connection.
- adf525d: `upsertSession` in `session-catalog-writes` now acquires an immediate SQLite write transaction (`BEGIN IMMEDIATE`) before checking whether the session row exists and inserting `chat_session_owners` (#5562). Under a deferred transaction, any concurrent writer committing between the `SELECT` and `INSERT` raised `SQLITE_BUSY` (`SQLITE_BUSY_SNAPSHOT`) immediately without waiting for `busy_timeout`, silently dropping the new session and owner binding when called via `persistSessionStub`.
- 1ea2609: An automatic index refused at maintenance admission because the temporary-storage budget is busy, for example by a turn's scratch check, now stays pending and runs once the budget frees instead of failing. A turn's scratch check and an index you request keep their current outcomes. The busy message names what holds the budget by kind (index, scratch query, git, sync, probe or command), without paths or identities.
- b16cfe2: Safety failure causes now pass one redaction and byte boundary before they are stored or logged (#5085). A credential-shaped value is redacted, every chat failure cause, brain latch, recovery record and recording-log attribute is bounded to its limit in bytes rather than UTF-16 code units, and a stored cause of any earlier JSON shape is bounded when the next failure lands. A backend result report that is refused is recorded by its field names only, never their values. One deep sanitizer now produces every stored or reported cause, keeping known keys only, and the turn teardown log passes the same boundary; cuts fall on a code point boundary. A result still owed at turn end or restart records its call count, never the tool name or call id, and a refused report records its error class and schema paths, never its message. A lost-obligation refusal is pinned on its chat in its own `pinned` field, so later failures never evict it; that holds for a retained in-process loss, a fallback to an active brain latch, and a refusal an earlier release stored in `later`.
- 7423229: The per-turn backend bridge is now composed from one factory per capability and built from a single options object. Behaviour, the bridge interface and the wire protocol are unchanged.
- 058eb0f: `SessionCatalog.submitted()` now also waits for the governance events the catalog records, a chat retirement from the moment it is requested, and the failure write a refused governance event starts, in whatever order the writes settle. It waits for each to settle (committed, failed or not recorded), not for a row to exist. The catalog's pending-write tracking now holds only the writes still outstanding.
- 81cdb77: Add a host-owned causal admission view for exact tool calls. Recheck independent evidence and trust revisions after the last approval, collection and lock waits while retaining only an exact owner-approved per-use card across that call's own recorded input and pending reservations. Standing outward.allow authority still sees the full taint state. Add optional single-use host-owned prepareDispatch tickets so invocation-time generation capture and synchronous refusal invalidation prevent asynchronous preparation from recording a dispatch that the final check refuses; legacy hosts retain conservative gaps.
- 557b01b: The UI database gains an internal, content-free ledger of retired chat identities (#3228, migration `073_chat_lifecycle.sql`). Nothing retires a chat yet: there is no endpoint, backend removal or UI, and no content is deleted. Once a later release retires a chat, its session, dialogue owners and aliases, conversations and consumed task and request identities stay refused permanently, across restarts and in operational backups taken afterwards. An operational backup taken before a retirement still restores that chat's text; the recovery documentation states this limit.
- 3715b29: Contain malformed and unreadable workspace Git markers to their own checkout candidates.
- 45fe0ec: WebSocket client messages are now dispatched through a per-message handler table. Behaviour and the wire protocol are unchanged.
- 7e8bea9: The tool-result collector now reopens a result's obligation after any terminal write that is not validly acknowledged, including a write that commits and then rejects before replying, so the result still gaps its chat (#5077). A reopen that cannot be stored, for example at the obligation limit, is no longer silent: the refusal names it and the chat's durable failure records it as its cause, while other chats keep recording. A chat that already carries a failure keeps each later cause, so a reopen failure is never hidden behind an earlier one; the stored cause leads with the reopen diagnosis and stays within its 512-byte bound, also when a reference invalidation fails beside it. When the store itself is unavailable, the brain is held restricted in process with that cause until recovery records it durably and restricts the chat. The hosted writer's `firstTaint()` judges a reply under the gap of the turn it was submitted for, even when the caller reuses its input object.
- e4a6000: A scheduled job that keeps failing now notifies again (#3354). Before, a failure notification nobody acknowledged in Activity muted every later failure of the same job, so a nightly job could fail for weeks without another push. Repeats inside a 12-hour quiet window still coalesce into one notification; a failure after it supersedes the unacknowledged one with a fresh notification that says how many runs in a row have failed and for how long, without job output or error text. Opening a push notification still does not acknowledge it, and a failure seen while someone was watching the run is still recorded without a push.
- 5d461c5: A question, tool approval, location or mask request that a backend raises after its turn's pending requests were drained (for example when the host's turn limit ran out before the question reached the bridge) is now refused at once with the drain's reason, instead of waiting forever and holding the session's turn open. A refused question is recorded as closed, so a late answer is told the question ended.
- a3395c4: Share in-flight hardlink retention within a journal observation so each sealed inode version is copied once, while an inaccessible alias still allows another path to retain its bytes. Count purged index versions without including accounting-trigger writes on Bun 1.4.2.
- 65bb1e4: Apply mechanical formatting to workspace source files.
- 445d62d: A provisional dialogue archive that binds into an existing session no longer gets a second pending-write budget while that bind is in flight (#3215). Both routes that bind it through a fresh owner — binding an inactive conversation, and adopting a provisional chat on a turn's first `session_info` — now count their pending observations and bytes against the archive they merge into. The thresholds, stored records, coverage and wire messages are unchanged; a burst that used to fit under two budgets is now refused at one, as `queue_pressure`.
- a3395c4: Keep the host available when a full journal defers startup receipt recovery. Retain unchanged recovery rows, record the cause in journal cleanup status, and retry on the next open with headroom.
- a3395c4: Clear ended turns from active journal attribution before finish writes can fail, and mark a refused finish record partial. Admit checkout receipt tables only when capturing a checkout so upgrading a nearly full journal preserves ordinary writes. Keep history, retention and operational backups usable before those tables exist.
- eec6847: A turn that began with a permanent safety recording gap no longer refuses its ordinary network traffic, or stops, when the writer tolerates a lost record (#4351). On such a turn the occurrence writer returns `{id:0, recorded:false}` by design, because the gap already shows the loss. An untrusted proxy connection now proceeds under the restricted recipient policy it already passed, without source trust, instead of refusing with 503 `egress_unavailable`. A lost terminal exposure no longer stops the turn. Such a turn raises no approval card and uses none it holds: a connection that would need a Network card (an ordinary destination or a managed GitHub fetch) or an outward card is refused without one, recorded with reason `recording_gap` and answered with a 403 naming it. The SDK proxy checks the gap before any approval callback and again at dispatch, so a card pending or answered when the gap appears is never used, and a managed GitHub fetch refused this way tells its caller to start a new turn. Allow-listed and already-contacted destinations still connect, and a new turn restores approvals. The SDK egress proxy takes the gap from a new `recordingGap()` option and asks a new synchronous `outwardCovered()` option first, so outward traffic that a call in progress already covers needs no card and still connects. The extraction classifier follows the same rule: on such a turn its `ask` verdict refuses the call without a card, its `allow` never counts a new host as contacted, and a call its card approved is refused before dispatch once a gap opens. A gap that cannot be read refuses card paths as `egress_unavailable` (503). Only the exact `{id:0, recorded:false}` acknowledgment counts as a tolerated loss; a positive id is a durable replay that keeps its evidence (the hosted writer's `firstTaint()` now answers `true` for an exact replay), and a `restricted_begin` other than 0 or 1 counts as unknown. Source-trusted connections still need a durable occurrence and refuse with 503 without one, and every other lost write, including a refused write such as a full recording queue, a lost connection audit or any loss on a turn without a permanent gap, keeps its existing containment.
- 81f1240: Gemini dictation finishes Done faster and recognizes English with a fixed language hint. Google never sends `finished` or `turnComplete` after `audioStreamEnd`, so Done waited its full 3 s every time. Done now ends as soon as Google's answer reaches the end of the stream, and otherwise after 300 ms of quiet. Voice the microphone heard that Google has not yet signalled holds Done in a 1.5 s window, so words spoken just before Done are less likely to be cut off. The 3 s cap still bounds every wait (#3768). The minted token now locks a fixed English recognition hint, `languageCodes: ["en-US"]`, and the client repeats it, matching Deepgram's fixed `en`. With automatic detection, a short English segment had come back as Spanish (#3769).
- 1725926: Fix `/geo/coastline` fetching the same geometry twice under load. A request whose cache read missed could resolve after another request had already fetched, written the cache and finished, and would then fetch again. A request now joins the in-flight fetch before it reads the cache.
- c2b42d7: The governance policy file is read through one descriptor-anchored reader (#2508). `brain policy`, the indexer, `brain stats`, the hosted server's policy reader and its policy writer now share `openGovernancePolicyAnchored` and `verifyGovernancePolicyAnchored` in `@schlessera/brain-common/internal/governance-policy`, so a hardening fix reaches all of them. Each keeps the stricter rule of the two former copies. The writer no longer loads a file that grows past the 1 MiB bound after its size check, and it refuses a short read as a change. `checkGovernancePolicy` now refuses an ancestor directory replaced during the read on Linux as well, and reports an ancestor removed during the read as invalid rather than missing. The writer's review states and messages are unchanged.
- 4e89a12: Restoring an inbox snapshot no longer follows links in the staging directory. The restore checked `.brain-ui/inbox` and each arrival directory once, then created directories, reaped leftover temporaries and published files by pathname, so a link swapped in after that check was followed. Those changes now go through directory descriptors opened without following links from the brain's canonical root, as intake already does. A staging or arrival directory that is, or becomes, a link refuses the restore with the existing `inbox_staging_symlink` code, and nothing is written to or removed from whatever the link names.
- 23dae26: Inbox staging no longer follows links. Intake reconciliation used to follow a linked `.brain-ui/inbox` and delete whatever directory the link named, together with its cleanup receipt. Inbox cleanup and the share TTL prune already refused a linked staging directory; reconciliation now refuses one too and keeps the receipt for a later retry. Staging writes, publication, compensation, cleanup and pruning now go through directory descriptors opened without following links, starting from the brain's canonical root. A link swapped in between a check and the change it guards can no longer redirect a write, rename or removal. The manifest is created exclusively. When startup reconciliation refuses the staging directory, the server logs the refusal and keeps starting.
- 2bd9041: Path-containment checks that were written inline (`path.startsWith(`${root}/`)`, `root + sep`) or as local `within`/`under`/`inside` helpers now all go through the shared `isWithin` helper (#3423). Every check keeps its previous answer, including for `/`, a root ending in a separator, sibling prefixes such as `/a/b` and `/a/bc`, and unnormalised paths. `bun run lint` now refuses a new inline check in package source.
- a3395c4: Batch changed-version storage reservations and durable pins, and maintain active journal summary and scope totals from committed deltas rather than rescanning turn history.

  Keep private-file fallback within existing reader and staging capacity, recover interrupted hardlink publication, settle failed copy scheduling, and preserve conflict choices after overlapping peers end.

- a3395c4: Keep every open scope pause answerable and report unreadable index size with optional unknown-measurement metadata while preserving older numeric schemas. Select startup release ownership from the resolved worker branch, wait outside the writer gate, and revalidate policy and peer plans after capacity returns. Store shared-path conflict relations once with point lookups, and retain readable hardlink bytes independently of permission failures at another name.
- a3395c4: Recover unpublished copy intents without quarantining healthy hashes or blocking boot under the storage cap, while preserving quarantine for genuinely missing published versions. Refuse reacquired folder plans that no longer match prepared sandbox mounts. Keep retained-consumer and failed-admission cleanup independent of ordinary release slots, transferring only failed deletions to a nonblocking retry owner. Preserve stored legacy conflict lists and the released per-row history contract, with durable conflict relations still stored once per path.
- 8862fa7: A brain without a packaged CLI (`node_modules/.bin/brain`) whose `scripts/brain-cli.ts` fallback is protected now reads its taxonomy and builds a provider-restricted turn's private index in the masked worker (#2865). The worker launcher admits only an absolute executable, so the fallback's `bun` used to be refused as an unavailable worker boundary; every `types:` provider selector then refused and the private index stayed incomplete. The masked worker now runs the fallback on the server's own Bun, the runtime it already admits, and the script still resolves inside the turn's immutable startup view with no added mount. Host CLI calls and packaged CLI selection are unchanged. A configured command whose executable is another relative name refuses by name before anything launches, and a failed run's detail no longer ends on Bun's version banner instead of the error.
- 69e4519: Undoing a media effect from hygiene review now updates the review's media count when another card is pending or the pass has ended. Before, the count kept the undone effect until the next selection, so it disagreed with `brain sync`.
- 6f1d7d9: A module now has a durable state area, `<brain>/.brain-ui/modules/<module-name>/` (#3380). Module commands get it as `ctx.stateDir()`, which creates the directory and its own `.gitignore`. `@schlessera/brain/module` exports `MODULE_STATE_DIR`, `moduleStatePath`, `moduleStateDir` and `ModuleStateError`. A scheduled module job running in a maintenance worker writes its state through the worker's data root, and the run publishes it back, so the next run reads it. A module command or cron job that writes a read-only host path now fails with a message that names the host execution boundary and the state area, instead of a bare `EROFS`.
- e2c22ad: Backends can remove one explicitly retired chat's local native history (#3229). `BackendCapabilities.historyRemoval` and the optional `AgentBackend.removeSessionHistory()` are new; the Claude and Pi backends implement them. A removal first fences the session permanently, so it is no longer listed, read, resumed, archived or restored, even after a restart. It then waits for the session's running turns and readers, and removes the live, archived, staged and conflict copies, subordinate and branch files, display and prompt metadata and file observations. Links, hard links, redirected storage and replaced files are left untouched and reported as `partial`, never as removed. Nothing exposes deletion to users yet: the endpoint and interface are separate work, and provider-held copies and backups are outside local removal.
- bb91def: Server shutdown no longer fails intermittently with "native checkpoint(s) remain retained after shutdown" (#3521). When a journal observation's signal was already aborted, for example because shutdown began while the observation was starting, the observer kept a checkpoint id that the native lease owner had refused to record. That id could never be released. The observer now checks the signal before keeping the id, so a refused checkpoint is never retained.
- 7de1d42: The bundled offline price snapshot now covers Claude Fable 5.2 and Claude Mythos 5.2, so hosts without a cached remote catalog estimate their cost instead of leaving those turns unpriced.
- c4eae98: Format `packages/ui-server/src/governance/`, `packages/ui-server/src/brain/`, and `packages/ui-sdk/src/server/` with `oxfmt` under the Stage 1 rollout (#5137). No runtime behaviour or API changes.
- 7925c3b: An approved policy change no longer fails when the turn reaches a scope cap during the check that runs just before the policy is written. Before, the request was refused with "This request no longer has current interactive authority. Nothing was written." Now nothing is written at that point and the turn's Continue or Stop choice stays available. After Continue, the host waits up to the same bound as other held changes, runs every check again (authority, validation, the policy's location and its current contents) and writes the policy once. Stop, cancellation, lost authority or the end of the wait still write nothing and record no policy update.
- 4e359a5: A policy proposal's review now splits frontmatter from body where the policy parser ends the frontmatter (#2507). Before, the review found the fences with its own pattern, which could disagree with what is enforced. A block with no closing fence, or opened by a `---` line carrying more text, was shown entirely as body even though its rules apply. A `---x` line was skipped as a closer, so the lines after it were shown as frontmatter although the parser ignores them. A `...` line ended the frontmatter, though the parser does not end it there. The approval card's frontmatter diff and body diff now show exactly the enforced block. The closing line with its trailing whitespace and line ending still counts as frontmatter. Proposals that were accepted before are still accepted.
- 3715b29: Check private-state paths independently so a confirmed exposure refuses boot even when another path cannot be scanned.
- 3715b29: Check private-state isolation once per warm turn after acquiring its startup checkpoint. Reuse the verdict only for a synchronous maintenance-cache hit, and recheck cold preparation after asynchronous work using the captured canonical brain root. Retain named turn refusal and automatic recovery.
- a3395c4: Compute retained journal hashes once when a turn ends, avoiding a reference-by-change scan while other workers are held.
- a3395c4: Prepare missing fixed Git mask targets immediately before operation checkpoints, including hosted sync, so separate-UID workers can use repositories whose metadata is not group-writable. A target preparation failure refuses that operation while capability qualification remains available. Host boot also remains available unless `versionRequirements.brainCli` is set: the startup version probe is such an operation, so a refused probe leaves the CLI version unknown and stops boot.
- 22af57c: A refused network request now says why, so the agent stops blaming the remote service or the user's account (#3431). The turn egress proxy answers every refusal with a policy cause with a status text and body naming it: a tainted session's host outside its allow-list (with what tainted the session and what the user can do), the egress deny or allow list, the turn's byte limit, or an unapproved outward host. `curl -v`, `git` and HTTP clients show the reason. A relayed provider request that the proxy refuses reports the cause in its error message and in a new `error.reason` field. `brain image` shows that message without the OpenAI "region not supported, or the org is not verified" hint, which still appears for a genuine OpenAI 403. The system prompt gains a line naming these causes. `startEgressProxy`'s `taint` option gains an optional `cause` callback.
- 40dbae0: Wait for a turn's announced session binding before relay admission, avoiding a healthy inference refusal when its identity commits between safety checks. Keep final safety and authority fences, and refuse failed or cancelled binding settlement.
- 2efaf6c: A session's turns now run through named lifecycle stages: slot setup, host and governed admission, backend entry, outcome classification and teardown. Turn behaviour, ordering and the wire protocol are unchanged.
- e40cd41: Symlink-safe path containment now has one implementation, in the new internal entry `@schlessera/brain-common/internal/safe-path` (#2506). It holds `isWithin`, the containment primitive whose equality, separator, trailing-separator and normalisation answers are explicit parameters, and one canonicalisation algorithm with a synchronous and an asynchronous variant. core's `safeResolve`, the SDK's `resolveInRepo` and the server's `safeResolve` are thin wrappers over it, and the scratch-directory copies read the shared `BRAIN_SCRATCH_DIR`. Each caller keeps its own answers, with two exceptions: the server's `safeResolve` now refuses a path through a symlink cycle, as core and the SDK already did, instead of answering a path that resolves nowhere; and the server's check that core's query entry lies inside its package no longer refuses a directory whose name starts with `..`. `safeResolve` and `SCRATCH_DIR` stay exported from `@schlessera/brain/module` with their signatures and answers unchanged. The new entry is internal and carries no compatibility promise.
- da7f39a: Every response, row and log line that carries a safety cause now comes from the one sanitizer (#5100): the owner recovery response and an owed result's rewrite of an existing chat cause included. Error classes in a stored or logged cause are limited to known classes, so a backend's writable error `name` never reaches them. Every bound is measured in the serialized UTF-8 bytes the cause is stored or logged as, JSON escapes included, and each turn-teardown log line is bounded whole. A lost-obligation refusal is pinned by its class alone, found before any older history is trimmed, and kept through recovery when a durable latch exists. A refused backend report keeps its schema field names and the host's own fixed refusal texts. The recovery endpoint's refusal, every brain-latch column and recording status's reason, trigger and actor pass the sink too; a structured rejection keeps its code, errno and reason; only a refusal the host itself raised can take the pin; a refused report keeps only the keys its host schema declares and reads an error's message once; byte bounds count the serialized string's quotes; and an array-shaped legacy cause is walked with the known-keys rule.
- 0fa5851: Retain unknown delivery when concurrent tool calls reuse one ID. Preserve exact search filenames, including colons and newlines, and recognize only complete original Pi grep empty results without creating a spurious safety trigger.

  Add optional host-only search output status to the input collector callback so failed, mixed or truncated results retain unknown evidence independently of their text.

- c147ba4: Fix hosted shares that retain a file never completing. `complete_share` now accepts a retained file's Markdown link when it resolves to the retained path from the filed note's own folder — document-relative (`../../assets/x.pdf`), brain-root-absolute (`/assets/x.pdf`) or root-relative from a root-level note, including percent-encoded spaces — and its refusal names the expected target with an example link. Links inside code and wiki-links still do not count. When a note was rewritten, the receipt matching its current content proves it, and a stale receipt is refused by name. A filing turn that ends without completing no longer spends the share's retry attempts, so a share can still complete once its filing is fixed; a share earlier turns left `failed` is recovered by its filing session. The `complete_share` description and the share skill state the accepted link forms.
- a3395c4: Release unused governed startup checkpoints in the background with bounded ownership, automatic retries, durable diagnostics and reservation waits until space is reclaimed.

  Reserve release ownership before acquiring disposable views. Native deletion retains its durable fence and physical charge while allowing unrelated checkpoint requests to proceed outside the deletion lock.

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

- 9788fb4: Three recorder-reply paths now read replies through the same strict parser as the rest of egress recording (#5038). A hosted writer that answers a terminal exposure with no reply stops the turn; only a legacy recorder may answer with nothing. The tool-result collector parses its terminal record's reply, so an `{error}` reply neither completes the result nor discharges its obligation and leaves the chat a recorded gap. Every caller reads replies through one gap-aware helper: a tolerated-loss acknowledgment counts only on a turn with a recording gap, and a reply that fails after the collector's final write committed its discharge reopens the obligation so the result still gaps its chat. Egress audit replies are awaited the same way whether they are values or promise-like objects from another realm.
- f100cc9: Keep retrying failed managed-worktree checkpoint releases after their turn ends, with retained charges visible in status until deletion succeeds. Stop retries on host shutdown while preserving unconfirmed leases for recovery.
- 6baa116: Keep turn admission independent of a running index when the verified policy hash already matches the healthy durable trust projection. Changed or unavailable policy still refreshes under the cancellable brain lock.
- 0c3b837: Closing the host now rejects every pending location and mask request and denies every pending approval or question, including ones whose turn had already stopped. Previously those requests could stay unsettled. Turn state is now owned by the coordinator; the ask-user duplicate-id rules are unchanged.
- d6a3688: Removed: the `export` keyword from 478 module-level names that no other file imported and no entry point reaches. Names that were also unused in their own file were deleted. No entry point's exports changed.
- 2f8f11d: A governed or strict turn now runs only on the turn egress proxy and the host inference relay. The server already refused to boot without managed native storage, so every supported host had the relay, but admission still had a fallback that would have run such a turn on its own network, without the proxy or the relay. Admission now refuses a turn whose startup view the native manager did not acquire on managed native storage, with an explicit error. On a brain that is not on managed native storage, worker-host status (`runtime.workerHost.governed.egress`) still reports `active: false`, and its detail now says those turns are refused. On every running server it reports `active: true`. The response shape is unchanged, and the agent-worker docs no longer describe hosts without managed native storage as supported.
- Updated dependencies [df1e105]
- Updated dependencies [5af6897]
- Updated dependencies [8e35d4c]
- Updated dependencies [087ffdd]
- Updated dependencies [be9f6f4]
- Updated dependencies [e3bf372]
- Updated dependencies [95a68ef]
- Updated dependencies [9e0e736]
- Updated dependencies [d7f8a2f]
- Updated dependencies [d64f893]
- Updated dependencies [86003b2]
- Updated dependencies [4c541ad]
- Updated dependencies [cc326cc]
- Updated dependencies [ee55de1]
- Updated dependencies [1140799]
- Updated dependencies [60d7967]
- Updated dependencies [3aadc8d]
- Updated dependencies [141c243]
- Updated dependencies [c67d588]
- Updated dependencies [ade18f3]
- Updated dependencies [969a020]
- Updated dependencies [a94e8f0]
- Updated dependencies [134c0ee]
- Updated dependencies [eef14f5]
- Updated dependencies [248db5e]
- Updated dependencies [ca9f65a]
- Updated dependencies [5270e30]
- Updated dependencies [c7717da]
- Updated dependencies [8688349]
- Updated dependencies [69b51f1]
- Updated dependencies [8688349]
- Updated dependencies [3778181]
- Updated dependencies [8688349]
- Updated dependencies [3b3c1be]
- Updated dependencies [3b3c1be]
- Updated dependencies [4563491]
- Updated dependencies [d1316ea]
- Updated dependencies [7205b47]
- Updated dependencies [b26ba78]
- Updated dependencies [e802981]
- Updated dependencies [8f56a3e]
- Updated dependencies [e802981]
- Updated dependencies [c5b1e88]
- Updated dependencies [c29fd0f]
- Updated dependencies [c29fd0f]
- Updated dependencies [e802981]
- Updated dependencies [b26ba78]
- Updated dependencies [93908f4]
- Updated dependencies [b26ba78]
- Updated dependencies [b26ba78]
- Updated dependencies [c29fd0f]
- Updated dependencies [c29fd0f]
- Updated dependencies [8f56a3e]
- Updated dependencies [8f56a3e]
- Updated dependencies [a07a36a]
- Updated dependencies [a07a36a]
- Updated dependencies [b26ba78]
- Updated dependencies [788bee7]
- Updated dependencies [788bee7]
- Updated dependencies [e70862d]
- Updated dependencies [a025c93]
- Updated dependencies [d3ad92a]
- Updated dependencies [2050ebc]
- Updated dependencies [2770d2f]
- Updated dependencies [d51b3da]
- Updated dependencies [b528a1b]
- Updated dependencies [b528a1b]
- Updated dependencies [b528a1b]
- Updated dependencies [82b4117]
- Updated dependencies [82b4117]
- Updated dependencies [9d08dc1]
- Updated dependencies [ad56343]
- Updated dependencies [14b735a]
- Updated dependencies [add6266]
- Updated dependencies [ec16d30]
- Updated dependencies [e9c58ff]
- Updated dependencies [4f1a57a]
- Updated dependencies [d726a23]
- Updated dependencies [00e9dea]
- Updated dependencies [b7b087d]
- Updated dependencies [35217d2]
- Updated dependencies [c25417e]
- Updated dependencies [2a8f7e0]
- Updated dependencies [5530438]
- Updated dependencies [7cba33a]
- Updated dependencies [2801c64]
- Updated dependencies [0b4e96f]
- Updated dependencies [248f512]
- Updated dependencies [151f910]
- Updated dependencies [76621b2]
- Updated dependencies [1ea2609]
- Updated dependencies [4e6a2d8]
- Updated dependencies [5270e30]
- Updated dependencies [81cdb77]
- Updated dependencies [d33dec3]
- Updated dependencies [8d7dd90]
- Updated dependencies [c82e30a]
- Updated dependencies [3715b29]
- Updated dependencies [00e9dea]
- Updated dependencies [d6da8bf]
- Updated dependencies [a9bcdbd]
- Updated dependencies [a3395c4]
- Updated dependencies [7e861bd]
- Updated dependencies [ec48573]
- Updated dependencies [4d37694]
- Updated dependencies [d6426a7]
- Updated dependencies [a75d54a]
- Updated dependencies [a09942a]
- Updated dependencies [f036133]
- Updated dependencies [edf1a3b]
- Updated dependencies [a7169cb]
- Updated dependencies [0ef4dff]
- Updated dependencies [65bb1e4]
- Updated dependencies [dbcab64]
- Updated dependencies [eec6847]
- Updated dependencies [f3cfcba]
- Updated dependencies [723280e]
- Updated dependencies [a3395c4]
- Updated dependencies [c2b42d7]
- Updated dependencies [00e9dea]
- Updated dependencies [571858f]
- Updated dependencies [4e65995]
- Updated dependencies [23e3288]
- Updated dependencies [c0bce42]
- Updated dependencies [e4d4ac8]
- Updated dependencies [c156dc2]
- Updated dependencies [da1f3ab]
- Updated dependencies [a3395c4]
- Updated dependencies [2bd9041]
- Updated dependencies [da1f3ab]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [00e9dea]
- Updated dependencies [a3395c4]
- Updated dependencies [33eff27]
- Updated dependencies [47a345b]
- Updated dependencies [29203c4]
- Updated dependencies [5a0ce18]
- Updated dependencies [5abac4c]
- Updated dependencies [3f8ff29]
- Updated dependencies [98a15b9]
- Updated dependencies [81c8fd1]
- Updated dependencies [8a197a1]
- Updated dependencies [f9b8dde]
- Updated dependencies [14d6986]
- Updated dependencies [dd50bf0]
- Updated dependencies [e2c22ad]
- Updated dependencies [185f04c]
- Updated dependencies [00e9dea]
- Updated dependencies [4ff63be]
- Updated dependencies [223ca15]
- Updated dependencies [0ec44c4]
- Updated dependencies [1619741]
- Updated dependencies [c4eae98]
- Updated dependencies [13f21db]
- Updated dependencies [297f6a7]
- Updated dependencies [3715b29]
- Updated dependencies [3715b29]
- Updated dependencies [eec6847]
- Updated dependencies [c648b93]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [713e956]
- Updated dependencies [132505f]
- Updated dependencies [22af57c]
- Updated dependencies [2a09d3b]
- Updated dependencies [a3395c4]
- Updated dependencies [820ee69]
- Updated dependencies [7e69bfd]
- Updated dependencies [a3395c4]
- Updated dependencies [b1843c5]
- Updated dependencies [aa95dab]
- Updated dependencies [e40cd41]
- Updated dependencies [70970e4]
- Updated dependencies [18a0ba3]
- Updated dependencies [0fa5851]
- Updated dependencies [c147ba4]
- Updated dependencies [46085b2]
- Updated dependencies [a3395c4]
- Updated dependencies [3fce93b]
- Updated dependencies [41b6221]
- Updated dependencies [0f6476d]
- Updated dependencies [524986d]
- Updated dependencies [00e9dea]
- Updated dependencies [5b00663]
- Updated dependencies [bbf4892]
- Updated dependencies [6f62b24]
- Updated dependencies [2f8f11d]
- Updated dependencies [f7eb0e4]
- Updated dependencies [86dff9e]
- Updated dependencies [a947ff1]
  - @schlessera/brain-render-template@0.45.0
  - @schlessera/brain-ui-sdk@0.45.0
  - @schlessera/brain-common@0.45.0
  - @schlessera/brain-host-runtime@0.45.0
  - @schlessera/brain-geo@0.45.0
  - @schlessera/brain-apify@0.45.0

## 0.44.0

### Minor Changes

- e1b8980: Bound unresolved roadblock waste at eligible later success and add the abandoned remedy. Breaking before 1.0, approved in #2034: the default actionable report now excludes abandoned episodes; use remedy=all to include them or a named remedy to filter explicitly over HTTP and query_activity. Historical stored evidence is preserved.
- c60f956: A hosted turn now sees the provider folders its governance policy allows for the provider that actually receives its inference (#2695). Until now every turn under a `providers` rule had those folders masked. The recipient is named only from the exact origin the turn's host inference relay forwards to, which runs for governed and strict Claude and pi turns on managed native storage. Built-in vendor origins name their vendor, for example `https://api.anthropic.com` is `anthropic` and pi's `openai-codex` is `openai`. The new server variable `BRAIN_UI_PROVIDER_RECIPIENT_ORIGINS` (`name=origin[,origin];...`) names a trusted gateway. Any other origin is unknown and sees no provider folder. That includes a custom base URL, an origin listed only in `BRAIN_UI_CLAUDE_OAUTH_ORIGINS` or `BRAIN_UI_PI_CREDENTIAL_ORIGINS`, routers, and Bedrock or Vertex.

  A turn allowed every provider folder sees them, `.git` and the real search index. A turn allowed some of them gets masks for the rest and a private index without their documents. The turn's relay then refuses any other origin.

  A conversation that showed folders to one recipient refuses a later turn, or a handoff, whose recipient may not see them, with `ProviderRecipientRefusedError`. That covers a pin that fell back to another profile, a changed route or a pi model change. A handoff summary is not drafted for such a conversation; write it by hand.

  `AgentBackend` gains optional `inferenceOrigin({ profileId, sessionId })`, which the Claude and pi backends implement. A backend without it keeps every provider folder masked.

- bddd0a4: Apply governance policy provider folders to autonomous turns (#2691). A restricted autonomous turn under a provider rule now reads each masked folder as empty and searches a private index built from the masked view, removed when the turn ends; its server-side brain tools refuse masked paths. Autonomous admission reads the same last-valid policy as hosted turns, translates path and type selectors onto folders the same way, and refuses every other selector by name.
- 20ba871: An autonomous turn whose provider rules mask a folder now starts only when the server can show that every item and checkpoint of its origin inbox thread was written without those folders (#2741): a person's arrival through the share or queue route, server-composed text, or an autonomous run that already masked them. Otherwise it refuses with `provider_masked` before its prompt is built or any provider is reached, and its `inbox_list` and `inbox_get` revalidate the same evidence and refuse after an incompatible change or a policy change. Work queued before a provider rule, or added by a conversation, is refused rather than assumed safe; it stays stored and queued. Tool names and schemas are unchanged, and turns without masked folders are unaffected.
- 3bdaa03: A hosted turn whose governance policy masks a provider folder no longer receives the brain's saved Claude auto-memory and saves no note to it (#2726). It continues an existing conversation, or a handoff from one, only when the server recorded that the conversation was born with those folders masked and kept them masked on every turn since. A conversation from before the provider rule, from a route that could see the folder, or without that record is refused before its history is copied or sent, with an actionable request to start a new conversation, and drafting its handoff summary is refused. Saved memory and transcripts are never changed. Expect existing conversations to need a fresh start the first time you add a provider rule.
- 80faf6e: An item a hosted conversation adds through `inbox_add` can now qualify a provider-masked autonomous turn (#2816). It qualifies when the conversation was born masking provider folders and kept every folder the autonomous turn masks hidden from each of its turns, up to and including the one that added the item. The server records this from its own lineage record for that turn, never from anything the model sends. Items from conversations that started before a provider rule, were shown a masked folder by a later turn, or have lost their record are still refused with `provider_masked`. Tool names, schemas and results are unchanged.
- 603a754: Complete interactive share filing through session-bound authoritative receipts and verified original-file dispositions, with durable replay and recoverable cleanup.
- 7d57849: Bound live dialogue failure drains and history/startup storage waits using a ten-second technical budget. During app shutdown, bound real outstanding native SQLite requests on both the shared UI/journal and separate lease writers throughout cleanup while preserving CLI grace, protected writers and genuine Activity errors. Indeterminate writes stop only the failed epoch and remain owned until actual settlement; late commits are historical data, never replayed live effects. Add an honest indeterminate diagnostic and an exported storage-settlement error whose cleanup promise observes continuing real cleanup.
- 4349af3: Retain successfully persisted external Claude auto-memory as attributed steering history with raw versions, taint evidence, authenticated review/revert and conflict-safe Undo. Interrupted or refused persistence remains explicitly incomplete.

  Keep expanded journal details within the viewport when long retained paths or unavailable-reason text is reviewed at 200% zoom.

- 07bf0ee: Start host-owned background tasks during Gemini and GPT-Live conversations, with exact native result binding, ordinary typed-task permissions, honest recognition and durable no-replay outcomes. Pre-1.0 breaking conversation refs and statuses follow the recorded maintainer ruling.

  Reuse a single conversation owner across concurrent durable recovery, and terminate exactly bound native refusals while retaining no-replay tombstones so repeated refusals do not exhaust voice capacity.

- 10c05ab: BREAKING: live conversation retains microphone consent through routine reply
  interruption, Stop reply and recoverable visibility/transport/resync transitions
  instead of requiring repeated Resume. Manual Mute and Leave remain authoritative.
  Local reply audio uses bounded automatic recovery with a separate manual output
  recovery action on timeout; delayed interrupted audio can occasionally pass.
  Contextual recognition uses bounded recent history rather than a growing review
  buffer. Permission authority, host serialization and no-replay guards remain.

  Preserve effective agent-profile disclosure metadata across recovery and retain
  same-entry openings while hidden, without weakening stale-capture, Mute, Leave
  or authentication fences.

  Keep bounded reply recovery active when manual Send, a question answer, Discard
  or Mute ends interrupted speech, and retire discarded recognition identities.

- d2bb3b3: A hosted application (`brain_add`, `brain_update`, `brain_archive`, `write_file`, `edit_file`, `apply_staged_changes`) returns as soon as its Markdown is committed, instead of re-indexing the brain first (#2835). On a 2,000-note brain that wait was about 4 s per write. Breaking before 1.0, ruled on #2835: a successful result now reports `indexed: false` with the new `indexStatus: "pending"` while its index update is queued, and `indexed: true` only after an update completed. The Markdown write, its durability and its refusals are unchanged.

  The changed paths are batched and indexed in one targeted update, in the same isolated maintenance worker, at the next read that needs the index or at the end of the turn. Every such read waits for it: the brain's MCP tools, pi's `brain_search`, `brain_context`, `brain_read`, `brain_list` and `brain_graph`, the shell, `brain_add` planning, and the server's `/api/brain/search`, `/list`, `/stats`, `/briefing` and `/api/graph/*` routes. When the update fails, the read is refused with the committed paths and the error instead of returning stale results, `brain_add` refuses with `index_stale`, `/api/*` answers `503` with `code: "index_stale"`, and the paths stay queued for the next try. Activity records each outcome as a `brain_application_index` event after the application it follows.

  `BackendBridge` gains optional `awaitIndex(toolName)`, which the Claude and pi backends await before admitting every tool. `indexAll` in `@schlessera/brain/internal` accepts `paths` for a targeted run that leaves the index as a fresh build would. The standalone `brain add --json` keeps its synchronous `indexed`.

- 8fc9663: BREAKING: retain recognized and generated live dialogue with its chat across reopening; draft Discard no longer erases archived discussion. Add negotiated bounded history paging with original source provenance and operational recovery, without native replay or automatic expiry.

  Preserve explicitly unsaved recognition/reply tails in observed order after real storage failure, and separate contextual correlated capture from bounded task/review caches.

  Separate saved and unsaved recognition groups, bound projection work per session, distinguish pending-write pressure from storage errors, and keep both contextual and reviewed-only archival capture independent of rolling review budgets.

  Integrate canonical reading/focus and stale-session recovery, qualify unsaved rows accessibly, preserve surviving source anchors during paging, and clear volatile evidence across principal replacement.

  Drain task-persistence failures against the exact failed epoch, reject missing-chat reads without inventing legacy history, and qualify unclosed voice history separately from incomplete backend position witnesses.

  Keep ordinary typed chats free of invented legacy-voice warnings, preserve true backend suffix offsets when voice starts mid-turn, and distinguish healthy active epochs from unclosed history after restart.

  Order same-conversation close/open transitions through device takeover and pending-open replacement, preserve owner-local observation drains, and avoid false interruption from other exact healthy live identities without hiding real failures.

  Preserve complete coverage for simultaneous healthy voice entries in one chat, fence and retire pending writer identities, and keep adopted sibling scopes aligned without masking no-close or restart gaps.

  Keep already admitted provisional voice scopes healthy when adoption precedes acknowledgement, without relaxing new-start admission or identity fences.

  Keep arbitrary remote close/storage diagnostic message text out of conversation state and UI; use fixed local reason/cause copy while preserving scoped storage recovery and continuous capture across review-cache rollover.

- cd5e8bb: Add an explicit Gemini Live conversation adapter with nonblocking host work and guarded result correlation.
- 800d965: Keep the committed generated-text caches in their own `.brain-cache/` directory: `.context-cache.jsonl` becomes `.brain-cache/contexts.jsonl` and `.asset-cache.jsonl` becomes `.brain-cache/assets.jsonl`. Breaking before 1.0, ruled in #2692 (option B, delivered in #2725): the location of committed files changes. The line format and every CLI, MCP and HTTP shape are unchanged. An existing clone keeps every cached context and asset description: reads count the old root-level files, and the next index run (or `brain doctor --fix`, new check `legacy-caches`) moves every line into the new file and deletes the old one. The move is idempotent and keeps union-merged lines, and `brain sync` treats the old names as derived caches, so a merge with a clone that still writes them keeps both sides. The template ships the empty caches in `.brain-cache/` with `merge=union` for the new paths, and `brain doctor --fix` adds those lines to an existing brain. While a governance policy names provider folders, every governed writer retains `.brain-cache/` beside `.brain-index/`, a hosted or autonomous turn that masks any provider folder sees it as an empty read-only folder, and a turn allowed every provider folder sees the real caches. A root-level cache from an earlier release keeps its file mask on every turn under a provider rule. ui-server starts one index run at boot when such a file is present.
- 18a6520: Add an explicit GPT-Live conversation adapter with asynchronous client delegation to host-owned agent work.
- aeaaf77: Pass each app's resolved exec wrapper through backend construction, runtime
  probes, Claude SDK workers and Pi tools. Explicit empty host configuration
  disables the optional wrapper; standalone callers omitting it retain the
  ambient fallback at the existing turn and tool-spawn boundaries.
  Pi workers see each configured helper file, and only that file, in ordinary and
  restricted views; a wrapper or killer that is not a regular file is refused
  before any relay or worker starts, as is a nonregular wrapper for an ordinary
  Claude worker.
- bde209b: Keep the disposable search index in its own `.brain-index/` directory: `brain.db`, its SQLite sidecars and the embedding lock move from the brain root to `.brain-index/brain.db`. Breaking before 1.0, ruled in #1668 (option B): a direct SQL reader opens the new path. The schema and every CLI, MCP and HTTP shape are unchanged. An existing brain migrates by rebuilding, never by moving: the first writable command creates the directory and `brain index` fills it. The old root-level files are ignored; `brain doctor` reports them as `legacy-index` and `--fix` deletes them. ui-server now requires a content CLI of at least 0.44.0, deletes the old root-level index at boot and starts one index run. While a governance policy names provider folders, every governed writer retains `.brain-index/` like a provider folder, and publication refuses to remove or replace it.
- a901276: Enforce provider `types` selectors and `folder/**/*` paths in hosted turns when they map exactly onto whole folders: the turn masks those folders and builds its private index without them. A type maps when its taxonomy folders are literal, hold no other type's folder, it is not the inbox type, and no Markdown document outside them declares it. Every other selector still refuses admission, now naming why.
- a4d6d8c: Hosted turns with provider folder masks now refuse admission, naming the files, when a regular file outside the masked folders is a hardlink to a file inside one; the mask hid only the name, so the turn could read the masked bytes through the other one.
- 498a601: Let the owner read a private managed-worktree finding's details from its hygiene review card. The review read says per request whether this caller may read them, and `GET /api/hygiene/review/details/:itemId` returns the recorded owner, repository, revision, starting commit and changed paths to the owner principal only; every delegated agent and ambient principal is refused, and the replicated card stays opaque. `HygieneCard` gains a `details` slot, and the full card shows an inline Private details disclosure that fetches on opening and keeps the details in memory only.
- ff70ec1: Apply governance provider selectors to core embedding eligibility, reconcile forbidden vectors while keeping keyword content, and distinguish proven built-in Google transport identity from model and cost labels. Treat linked or unreadable source paths as unproven rather than allowing an unrestricted alias to authorize a request. Keep matching content local when an enrichment route is unknown and warn about affected turns losing Git history. This does not enable inference-worker routing or history isolation.
- f3c6fdc: Acquire shared reference source through the native reference pool. Public source is resolved and fetched anonymously and shared across the host; private source needs a live owner-managed grant and stays with its principal. Only the network transport ever holds the granted credential, and checkout runs with no credential and no network. Authority validation and refresh keep separate request-only clocks (`BRAIN_UI_REFERENCE_VALIDATION_SECONDS`, `BRAIN_UI_REFERENCE_REFRESH_SECONDS`, five minutes each). A failed refresh returns the previous revision explicitly stale while its authority is still valid. At most `BRAIN_UI_REFERENCE_ACQUISITIONS` (two) operations run host-wide, and same-source requests join one. Capacity pressure evicts the least recently used source no reader holds. Revocation cancels and withdraws private source. `ServerConfig` gains optional `referenceSource`, and transport workers can run without network.
- 16b0dba: Add owner-managed reference-source grants. In password mode an owner can grant a live principal a repository prefix and a named existing host credential (`BRAIN_UI_SYNC_GITHUB_TOKEN`, `BRAIN_UI_SKILLS_GITHUB_TOKEN`, `GITHUB_TOKEN` or none) through `GET`/`POST /api/auth/principals/:id/reference-grants`, and revoke one with `DELETE /api/auth/principals/:id/reference-grants/:grantId`. Grants become the only authority for private reference acquisition. A configured host credential never grants access by itself, and revoking a grant or its principal applies to the next authority check.
- 477c8f7: Add an optional, separately qualified reference pool volume to the host-only native storage manager. It charges actual unique Btrfs allocation against a configurable 10 GiB combined and 2 GiB per-operation allowance, enforces both with simple-quota kernel limits, shares physical backing headroom through a ledger, records durable intents through reclamation, and exposes `brain-native-store pool status|recovery|release` for operators. No acquisition, worktree or worker access is enabled yet.
- 62cb35c: Publish sealed reference-pool roots through per-domain view directories. `poolPublish` moves a sealed source root into its view once and swaps a plain name to it atomically, so a worker that binds the whole view reads a refreshed source on its next path read while open files keep their revision and staging never appears. `poolUnpublish` removes a name, `poolWithdraw` moves a root out of its view so it is unreachable by name or identity, releasing a root removes its names first, and `NativePoolRecord` gains `view`. The pool's `roots` and `views` directories join the mandatory worker masks.
- 1135899: Agents on both backends can read shared reference source and use managed worktrees. Two new bridge tools, `reference_source` and `reference_worktree` (`request`, `access`, `renew`, `release`, `list`), share one strict contract in `@schlessera/brain-ui-sdk/tool-contracts` and stay in every interactive session's fixed roster; a turn without a host handler refuses the call. The host binds principal, turn and worker generation itself, and a result reports a path only where this turn's workers can reach it. Governed and strict turns now bind the public and principal's private source views read-only under `/tmp/brain-reference/`; before each bind, every source whose validation lapsed is validated again, and one that fails is withheld until a request validates it, and the app enables worktree generations whenever a reference pool exists. The native manager gains `poolView`, which opens a view's directory before its first publication.
- d6a07c4: Give workers governed access to managed reference worktrees. A governed or strict turn's workers bind one root-owned worker generation at `/tmp/brain-worktrees`, and a worktree appears there only after the turn journal covers it. Its edits are journaled from the worktree's own checkpoints under scope `reference_worktree` with logical `reference-worktree://<id>/<path>` paths, count toward scope caps and are never reverted into the brain. The generation retires before the turn's final observation and parks its worktrees afterwards. The sandbox note gains fixed worktree guidance. Generations open only when worktree access is enabled by the supported tools, and acquired source is checked out group-writable.
- dc5d3c7: Review and clean up managed reference worktrees. Release and expiry remove a worktree only when a fresh assessment shows no holder and no work. Retained unfinished work, worktrees whose holder or work cannot be established, and failed removals become host-only hygiene findings: they reuse core's finding IDs and fingerprints and join the human-started review, but never enter `context/hygiene/` or `brain hygiene list`. A private worktree's card names no repository, commit or path. The owner reviews a delegated agent's worktrees; dismissing or snoozing never removes one. A confirmed `delete-worktree` repair is revalidated immediately before it deletes, so a renewal, edit, worker start, replaced root or revoked reviewer refuses it, and capacity is credited only when the pool reports the worktree reclaimed.
- c303993: Add the host lifecycle for managed reference worktrees. A worktree is allocated from authorized shared source as a writable snapshot at a fixed reported commit, belongs to one principal and is granted only to an open worker generation of that principal after its authority, including a live grant for private source, is checked again. Only explicit access, resumption or renewal resets its three-day inactivity clock; a live worker keeps it past expiry, a provably ended holder is recovered and unknown liveness keeps ownership and charge. Release and expiry record durable cleanup eligibility facts and never delete anything. Workers cannot reach a worktree until journal coverage is wired.
- c89045b: Give the native reference pool managed-worktree storage. `poolCheckpoint` takes a read-only snapshot of a writable worktree, `poolDelta` streams metadata deltas between two checkpoints of one worktree, and `poolReadCheckpoint`, `poolStatCheckpoint` and `poolListCheckpoint` read them through the fixed worker-UID reader. Access generations (`poolAccessOpen`, `poolAccess`, `poolPark`, `poolAccessClose`) move a worktree into or out of one root-owned directory that a running worker binds whole, so a grant appears without a new mount. Pool records gain the `checkpoint` purpose and an `access` field, the pool's `access` directory joins the worker masks, and reclaimed checkpoint identities are forgotten.
- fbff319: Persist a late backend session identity on its active Activity span so session queries and run summaries include turns whose first frame preceded session identification. Refuse replacement of an established identity.
- abf5b3e: Seed new live conversations from authorized prior chat text, retained spoken evidence and exactly joined completed host facts on both voice services. Add optional frozen history and actual selection coverage to the live API; preserve native binding fences, whole-item byte bounds and no effect replay. Disclose prior-text transfer and incomplete context on Start and re-entry.

  Breaking before 1.0: voice starts must echo the exact profile disclosed on explicit Start. Legacy clients sending an undisclosed start now receive a correlated refusal before any provider or chat-history work. New clients keep voice unavailable on older hosts without the public hello profile. Enter and Cancel transfer no prior chat text. This privacy admission correction is directed on #3178; ordinary same-entry recovery retains explicit Start consent only for an unchanged effective disclosure.

  Preserve pre-journal typed prefixes and exact assistant range positions when cross-stream order is unwitnessed; qualify ambiguous omissions conservatively. Live user text requires recorded source provenance; omit unproven legacy or host-generated user items whole with partial-context gaps, preserving native answers as historical data. Exact turn joins protect duplicate text and newest running questions across page/receipt eviction and restart. Actual provenance read errors or contradictory positive identities refuse startup. Add host-only causal newest references so omission qualifiers remain truthful.

- 85873db: Add the live conversation client with reviewed semantic commits, PCM capture and playback, lifecycle resync and continued ordinary chat progress and interaction. Add advertised resumable speech pause, opening-request correlation and independent agent-profile routing while preserving final stop and phase-1 dictation.
- 07bf0ee: BREAKING: Live-conversation host work now uses the same ordinary backend,
  session and principal policy as typed work, including session worker preference,
  permitted writes and on-screen permission cards. It no longer implicitly selects
  the narrower voice posture or declares no grant surface. Hosts relying on those
  implicit restrictions must express them in their ordinary policy. Explicit
  restricted backend requests remain enforced; speech still cannot grant permission.
  Automatic conversational task admission and Gemini capture continuity remain
  separate work.
- 00a583b: Keep GPT-Live connected across missing input correlation IDs. Replace the prior close-on-missing behavior with bounded unassigned recognition carrying exact fragments and session intervals, separately reviewed without guessed input or native-work association. Add unassigned recognition/delegation events to the conversation contract. Explicit mismatches and permission guards remain enforced.
- e261d53: A turn on the egress proxy treats mail submission as outward by default, next to the GitHub API: a connection to port 25, 465 or 587 on any host, or to a built-in mail-send API such as `gmail.googleapis.com` or `api.sendgrid.com`, waits on the turn's approval card unless the call in progress was classified as a read or an approved outward action to that host. `outward.hosts` still adds the rest. Microsoft Graph and Exchange Online carry more than mail, so their reads by an opaque script also ask.
- 3f68a36: Propagate configured and runtime main-model identity into interactive and voice journal/governance attribution, preserving earlier unknown-model event snapshots and rejecting stale active-turn bindings.
- 5322d30: The turn journal records the brain's disposable search index by metadata only (#2873). `.brain-index/brain.db`, its `-wal`, `-shm` and `-journal` sidecars and an index publication copy keep their path, size and change stamp in history, so every refresh still shows as a change, but their bytes are no longer copied into retained objects. A governed turn's journal finish no longer copies a whole new index version after each automatic refresh.

  Breaking before 1.0, ruled on #2873: index versions were byte-retained, readable and restorable, and now are not. Their `JournalVersion` carries the new `metadataOnly: true` and an opaque change `stamp`, and no `hash` or symlink `target`; preview answers `reason: "metadata_only"`, raw download is 404, versions retained by earlier releases are presented the same way, and history revert and Undo exclude the index as `metadata_only` (including versions retained by earlier releases) and leave it to the following index refresh, without marking the operation partial. Rebuild the index with `brain index --force`. A metadata-only version is not a missing version and does not make a turn partial. The history reader lists these entries under "Search index · metadata only" with no review action. Every other path, including other names inside `.brain-index/`, keeps its exact retained bytes. Existing history rows are kept; the bytes earlier releases retained for them are purged (#2903).

- 69151ca: The `brain` CLI's paid providers work again in governed and strict turn workers, through a metered host relay, and the worker still holds no provider key (#1673). On a host with managed native storage, each such turn gets a relay beside its egress proxy. Gemini embeddings, Gemini completions without video, Anthropic completions, and OpenAI and Gemini images send their native requests to it. The server adds the key, records each request's usage on the turn, counts it toward the turn, conversation and day budgets, and refuses the next request with `budget_exceeded` once a budget is blocked. Nothing is reserved, so requests already in flight can take a budget slightly past its stop. `brain search` uses its vectors again instead of falling back to keyword results. The relay refuses streamed requests, caps how many requests and request bytes it holds at once, and replaces any copy of the key in a response with `[redacted]`. `brain video watch` and the `jev` reranker are not relayed and still report `provider_unavailable`.

  A relayed Claude API-key turn no longer breaks `anthropic-haiku`. The CLI used to send the turn's inference placeholder and fail authentication; it now reaches the host's `ANTHROPIC_API_KEY` through the relay.

  Credentialed maintenance (search from the UI, cron jobs, module actions) on those hosts also runs without `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or the brain's `.env*`, and uses its own relay. A run started from a turn's tool is charged to that turn; any other run counts toward the UTC day. Keys the relay does not carry, such as `TYPESAFE_API_KEY`, stay as before. Hosts without managed native storage are unchanged, and worker-host status says so.

  The budget receipt's `coverage` now reads "Built-in inference and relayed brain CLI providers; other provider and tool spend is not metered". Receipts stored earlier keep the old text, and the schema accepts both. Gemini embeddings are priced at Google's list price per input modality. Image requests stay unpriced, and their reported tokens count toward the unpriced-token stops.

  **Migration:** the relay sends a key only to its own first-party origin. If you point a built-in provider at a custom endpoint (`GOOGLE_GEMINI_BASE_URL`, `GEMINI_BASE_URL`, `OPENAI_BASE_URL`), or use a custom `apiKeyEnv`, list that key and exact origin in the new `BRAIN_UI_CLI_PROVIDER_ORIGINS`, for example `GEMINI_API_KEY=https://gateway.ithaca.invalid`. Until you do, the relay refuses those requests. Keys must be in the server's environment; a key kept only in the brain's `.env` no longer reaches relayed maintenance. A governed turn with an `allowlist` egress policy needs the provider's host on that allowlist.

- 046b6ae: Expose authoritative optional journal configuration coverage and its compact accessible disclosure badge. Keep changes ahead of complete, filterable coverage inventories, separate missing retained versions and ignored paths, and preserve inspection state on same-turn refreshes without changing counts, retention or authority.
- caae12d: Add the supported metadata-only `@schlessera/brain/storage` host reader, which never executes Git or repository configuration, and human-only bounded Storage inventory and reference inspection, with explicit store ownership, deduplicated object and capacity observations, partial coverage, configured backup roots, and backend-owned transcript metadata. This foundation does not register a Storage pane or execute cleanup.

  Provide bounded cached subtree projections and server-side search/sorting for
  Storage charts and equivalent lists, with separate object-union area and subtotal
  evidence so aliases do not inflate a chart.

- 6099bdf: Record the first main request's cache-read/write counters and hash-only assembled
  prefix fingerprints for each conversation turn. Activity detail exposes suspected
  resumed cache breaks and changed components; runtime stats aggregate retained
  diagnostic evidence with explicit unknown coverage. Helper and child usage cannot
  replace the main receipt, and fingerprints do not claim provider cache hits.
- 6470786: Add a typed per-turn egress connection event and an internal proxy recorder with durable connection/refusal facts and cancellation when recording fails. Ordinary backend activation remains unchanged.

  Honor valid zero-byte egress budgets by refusing before credential release or upstream contact.

- ce3345b: On hosts with managed native storage, governed and strict pi turns now run on the turn egress proxy and the host inference relay, like Claude turns. The worker holds only a placeholder: on each request the host asks pi's own credential store, so refresh and its writeback happen on the host. Every connection is a governance event, and outward hosts wait for approval. Variables that name or feed the provider's credential stay on the host, so the `brain` CLI inside that worker no longer sees them either, until its own providers are relayed (#1673).

  The relay carries API keys on Anthropic Messages and OpenAI-compatible models, and the `openai-codex` (SSE) and `anthropic` logins. A credential can reach only its provider's built-in origins and any exact origins listed for that provider in the new server variable `BRAIN_UI_PI_CREDENTIAL_ORIGINS` (`provider=origin[,origin];...`).

  **Reduced capability, by maintainer ruling:** on those hosts, a pi turn is refused before its worker starts, with the reason, when its key or a header runs a command (`!command`), when it uses another provider login (such as GitHub Copilot), a login implementation configured in `models.json` (`oauth`) or another provider API, when pi's `auth.json` is linked into the brain, or when a `models.json` linked into the brain holds a literal key for any provider. Before this change those turns ran with the credential inside the worker.

  **Migration:** if pi's `models.json` points a provider at a custom origin, add that origin to `BRAIN_UI_PI_CREDENTIAL_ORIGINS`, for example `anthropic=https://gateway.ithaca.invalid`. Replace a command-sourced key with a literal, an environment variable or a stored key.

- 2eaa310: Changed (breaking supported input, #2876): the host writers a turn drives outside its worker now refuse the turn's protected paths. An autonomous turn's exactly approved application uses the protection of the governance policy it was admitted under, as a hosted turn's application already did, so an approved autonomous write to a protected path (the built-in tiers or anything in the policy's `protect` list) no longer applies and returns `policy_denied`. A hosted conversation's `inbox_add` refuses the same way when its staging directory `.brain-ui/inbox`, an ancestor, or the arrival it would stage, publish or compensate is protected; nothing is staged and no inbox item is created. A protected path that is itself a link, or a `.env*` name that is one, now also protects where it leads, for every host writer including the hosted application route and image masks (`policy_denied`), and an image mask's scratch prune keeps those files. A target reached through a link keeps the application route's `alias_denied` refusal; inbox staging, which follows links, refuses a link into a protected path or a `.env*` name as protected. To let an autonomous turn or `inbox_add` write there again, remove the path from the policy's `protect` list, or for a built-in tier B path add it to `release`.
- d9f4405: Changed (breaking supported input, #2699): a hosted or autonomous turn whose governance policy has a `providers` rule with `types:` now reads the brain's taxonomy only from the policy's protected paths. The `brain config check` worker that translates a type into folder masks sees `brain.config.ts`, `node_modules`, `package.json` and the other protected paths, and nothing else of the brain. A configuration that imports a helper, loads a local module or runs a CLI script outside those paths no longer loads there, so every type selector refuses with `ProviderPolicyRefusedError`, naming the file it could not load. The same refusal follows when the taxonomy changes once only the protected paths are visible (the configuration reads or probes another file), when a governed turn created a protected name such as `brain.config.ts` and has not been reconciled, when the policy releases `brain.config.ts`, `brain.config.json`, `package.json`, `bun.lock` or `node_modules`, when the configured brain path is not canonical, and when the brain has no packaged CLI, since its `scripts/brain-cli.ts` fallback cannot start in the taxonomy worker. Previously those configurations translated, trusting code a governed turn could rewrite to decide which assets the masks hide. To keep translating, add every file the configuration loads or reads to the policy's `protect` list (for example `protect: [modules, lib/odysseus-types.ts]`). Configurations whose taxonomy loads only from protected paths, such as the template's, are unaffected.

  Added: `WorkerProviderMasks.visible`, the only brain paths a worker sees, each read-only over an empty brain.

- 918b34a: Enforce governance policy provider folders in hosted interactive and voice turns (#1668). No turn has a proven inference recipient yet, so a provider rule denies every turn: each `folder/**` root reads as an empty read-only directory, `.git` is hidden, and `.brain-index/` is a private, writable index the brain's own CLI builds before the turn from the masked view, so it never holds the masked documents. A provider rule that names a document type, a non-literal glob or a single path refuses turn admission by name instead of staying unenforced. `brain index` without `--embeddings` now runs where only `.brain-index/` is writable.
- 3c07eae: Host bridge tools now refuse provider-masked folders (#2690). While a provider rule masks a folder for a hosted interactive or voice turn, `brain_read_base`, the application tools, share completion, image masks, `inbox_add` and policy proposals refuse any path at or below that folder with the named `provider_masked` refusal, before reading or writing anything, and record one `provider_mask_refusal` governance event per refused call.
- d1d7c9f: A hosted interactive or voice turn whose provider rules mask a folder can no longer read the activity record or the inbox (#2698). `query_activity` in every scope, `inbox_list` and `inbox_get` refuse with the named `provider_masked` refusal before reading anything, because those records keep text from earlier runs that may quote a masked document. The tools stay registered; turns without masked folders, and the app itself, read them as before.
- 4c97b68: The turn journal purges the search-index bytes earlier releases retained (#2903). The first journal open after the upgrade (or a later one, if a capacity or storage refusal defers it) rewrites every stored `.brain-index/` family version, in turn history and in revert records, to the metadata-only entry history already showed, without its hash or symlink target, drops the pins only those versions explained and collects the objects left unpinned; a full index copy was about 120 MB per version. An object that any other record also names (another path's version, a memory note or an attachment removal's retained original) is kept, as is any pin of a turn that has not ended. The purge is one-time, runs in at most two commits on the journal's write worker, resumes after a crash, and returns the freed bytes to the journal's capacity. Object collection reads the pinned hashes once instead of searching every pin per object, so the purge stays under a second on a large journal.

  Breaking before 1.0, under the #2873 ruling as confirmed on #2903: retained index bytes are now removed instead of expiring with ordinary retention, and the embeddings lock database `.brain-index/brain.db.embedding-lock.db` and its `-journal`, `-wal` and `-shm` sidecars join the metadata-only index family, so their versions are no longer retained, previewed, downloaded or restored. A similarly named file elsewhere keeps its bytes.

- 35e25b9: Cancel queued module metadata when its HTTP caller disconnects or as soon as the app starts closing, so `/api/status` no longer holds `close()` open behind a busy output lock. Admitted metadata drains within the close grace period, like other shared runs, with database ownership retained until handlers settle. Add an optional admission-cancellation signal to `BrainClient.modules`.
- caae12d: Add human-owner attachment review, journal-backed removal and version-checked Undo with durable per-item receipts. Originals are verified and retained before effects; changed, protected, ignored and uncovered files are refused. Interrupted requests never replay, replacements are never overwritten, and retention expiry removes the Undo offer. Add the bounded core primitives and protocol contracts used by this application boundary.

  Read-only attachment inspection exposes the same bounded current facts without consuming a durable operation identity; confirmation still requires a fresh review.

- f62ce30: Expose trusted build-time content-renderer pack registration and authenticated
  module renderer metadata. Missing bundled packs retain source with an explanatory
  note; development roots report known module version skew once.
- cb5db6e: Retain bounded completed host results across live conversation replacement and durable recovery for both voice engines.
- 790d593: Retain literal provider-policy folder topology in newly admitted governed workers and in native host publication. Shared writers inherit active peer folder plans across policy removal. Existing roots and ancestors resist rename or replacement while contents and permitted siblings stay writable. These primitives do not activate inference routing or establish complete protected-data isolation.
- 8f7430c: A session that ingests untrusted content now runs under tighter rules for the rest of the session. WebFetch/WebSearch and pi web results, reads under `.brain-ui/inbox/` or `workspaces/`, results from any MCP server other than brain-kit's own, and fetching or unclassified Bash calls record the session's first `taint` governance event. While tainted, every outward action asks for approval even when `outward.allow` matches, and its `outward_action` event says `tainted: true`. On the turn egress proxy, any connection other than the inference relay also taints the session, and a tainted session's new connections reach only `taint.egress.allow` and hosts the session already contacted; refusals are `egress_denial` events with reason `taint_allowlist`. Turns without the proxy keep their network, and the capabilities note says tainted egress is not enforced there.
- b192ca0: Changed: the hosted server commits turn-journal, Activity and native-lease SQLite writes on a write worker thread at `synchronous=FULL`, in submission order; the event loop awaits each commit instead of blocking in its fsync (#2814).
  Changed (breaking for direct `TurnJournal` callers): journal writes that callers wait on (`bindSession`, `writeOperation`, Claude memory persistence, revert reservation, retained-version leases and retained streams) are asynchronous; `writeOperation` takes statements, and the journal exposes `ready` for its startup recovery.
  Added: `StartTurnRequest.persistClaudeMemory` may return a promise; the Claude backend awaits it before persisting the next note or ending the turn.
- 8822aed: Keep interactive tool schemas stable across posture, strict fallback and temporary host capability changes. Refuse unavailable calls before privileged handlers or approval cards, preserving voice and sandbox authority.
- b7d1dfd: Validate retained chat identities before session recovery or live voice admission. Missing chats report a scoped SESSION_NOT_FOUND error and offer explicit New conversation recovery while preserving unsent drafts. Known chats and imported-history recovery remain supported, with no implicit replacement or replay of failed work. Live-opening rejections retain request correlation, while independent history failures still retire late provider openings before explicit retry. A rejection for a retired opening releases an explicitly entered replacement without changing its selection or microphone consent.
- 8476426: Render configured module fences through trusted static entries using the print theme in CLI and API exports. Failed or unsafe entries retain their code with diagnostics. CLI markdown embeds contained local SVG images for offline PDF/PNG rendering.
- caae12d: Keep bounded Recent, Daily and Weekly Storage observations, qualified seven-day and 30-day capacity scenarios and independent pressure causes. Retain warning and notification evidence across restart, use existing owner-authorized push subscriptions, and suppress ambiguous or restored delivery attempts.
- caae12d: Expose explicit owner-only Storage housekeeping with durable operation receipts,
  qualified before/after observations and bounded credential-free workers. Add
  non-destructive `brain storage pack --json`; retain scratch pins, inbox settlement,
  recovery evidence and existing retention policy across failures and cancellation.
- 79bab30: A strict, voice or autonomous turn now sees its own applications in the same turn (#2848). Its worker reads a turn data tree at `/tmp/brain-worker-data`: the documents as the turn started plus every change the turn's host applications committed, with a search index the server brings up to date before the next search. `brain` commands in either shell, Claude's `brain` MCP server and pi's brain tools, `read_file`, `grep`, `brain_read` and shell use it as their data root, while `brain.config.ts`, modules and module settings still load from the frozen view at the brain path. A peer's change made during the turn does not enter it. Admission copies the startup documents into the tree and seeds its index (about 0.1-0.4 s on 2,000 notes).

  Claude's `Read`, `Grep` and `Glob`, and shell commands that name the brain path, still see the turn-start bytes. A Claude `Read` of a file the turn changed is refused and names `mcp__brain__brain_read`, which reads the current version.

  A provider-restricted turn's own applications now reach its private search index too (#2846), and no masked document does: a change enters only if its path is outside the masked folders, neither its result nor its base declares a type the recipient may not see, and its base is what the turn could already see, never a peer's. Such a turn's `brain_add` plans on its own data tree and index, in a masked worker. The private index is now read-only to the agent: `brain index` and `brain` CLI captures inside a masked turn fail, and the server keeps it current instead.

  Core maps a worker's `BRAIN_WORKER_CONFIG_ROOT` back to its `BRAIN_WORKER_DATA_ROOT` during root discovery, and readers there retry `SQLITE_READONLY_RECOVERY` and `SQLITE_BUSY_RECOVERY` a bounded number of times. `@schlessera/brain/module` exports `configurationRoot(root)`; jobs scoring reads `settings/jobs.json` and its criteria document through it. `BackendBridge.awaitIndex` takes the tool's input as an optional second argument.

- 086db5b: On hosts with managed native storage, run governed and strict Claude turns on their own turn egress proxy and the host inference relay by default. Every connection becomes a governance event, policy limits apply, and a connection to an outward host waits for approval unless the tool call in progress was classified as a read or an approved outward action to that host. The capabilities note states recorded egress only for a worker actually routed through the proxy. Elsewhere those turns keep their current network, and `runtime.workerHost.governed.egress` on `GET /api/status` says which applies.

  The relay forwards to the server-selected route (a profile's `baseUrl`, else `ANTHROPIC_BASE_URL`). A custom origin may receive the host's Claude login only when `BRAIN_UI_CLAUDE_OAUTH_ORIGINS` lists it exactly. **Migration:** if a subscription profile or `ANTHROPIC_BASE_URL` points Claude at a custom origin on a host with managed native storage, add that origin to `BRAIN_UI_CLAUDE_OAUTH_ORIGINS`, or those turns are refused before their prompt is sent.

  A model-discovery cache entry in the brain no longer supplies a profile's `baseUrl`, credential variable names, model aliases or tools; only the fields discovery itself writes are read back.

- 9b8239d: Record and show host turn lifecycle, admission and first-frame timing alongside unchanged backend-run durations.
- 8344571: A strict, voice or autonomous turn that applies an image mask now reads the new PNG in its own data tree before its next read, and the scratch files the mask's prune removed are gone from it; a Claude `Read` of the mask at the brain path is refused like any other path the turn applied. In a provider-masked turn the PNG enters the tree only under the provenance rule, compared byte for byte. `AppliedEffect` accepts `Uint8Array` content and base (additive).
- 9423920: Negotiate host permission outcomes in the client and add scoped voice refusals with an earcon and visual fallback when exact permission speech is unproven. Keep approval controls, original-input attribution, once-only cues, terminal and reconnect receipts tied to the host's actual result. Publish posture-denied outcomes without raising a grant card.
- 1faf79c: Governed and strict turn workers no longer receive the `brain` CLI's provider keys (#1666). A worker keeps only its own inference credential where the host does not relay it, plus any name an operator admits through `BRAIN_UI_SUBPROCESS_ENV_EXTRA`. `GEMINI_API_KEY`, `OPENAI_API_KEY`, `TYPESAFE_API_KEY` and the other provider credentials stay on the host. The brain's `.env*` files were already unreadable in these workers, and now there is a test for that.

  A `brain` command that needs a withheld key names the provider and the key, and falls back where it can. `brain search` returns keyword results, `brain index --embeddings` builds a keyword index, and an enabled `jev` reranker keeps lifecycle order. `brain process`, `brain image` and `brain video watch` refuse, because the built-in providers' own missing-key errors name a withheld key too. Each notice ends in a `[provider_unavailable …]` token. The worker learns which keys it lacks from the new `BRAIN_WITHHELD_KEYS` variable, which holds names only. The server records each token in a tool's result as a `provider_unavailable` governance event, at most 20 per turn. The capabilities note now says that secrets are hidden and names the keys a worker keeps.

  To keep the old behaviour for a key until the metered relays land (#1673), admit it explicitly with `BRAIN_UI_SUBPROCESS_ENV_EXTRA`. Outside a worker, a brain without keys behaves as before.

- 7d1a31d: Run qualified workers under a distinct host identity with authenticated supervision, retained bounded mounts and cancellable private-file recovery.

### Patch Changes

- 2f10e04: Commit account and security administration, passkeys, reference grants and push registration on the SQLite write worker at FULL durability, so their fsyncs do not block requests. Revocation responses await the durable revocation, and concurrent VAPID first uses share one stored key pair.
- 07fbce8: Commit Action notice enrollment, digests, delivery attempts and zone preferences off the server event loop.
- bd4eba3: Governed and strict Claude turns on an API-billed profile now run on the turn egress proxy and the host inference relay too, on hosts with managed native storage. The relay sends the profile's `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` to the profile's own route; the worker holds only a placeholder, and neither the variable the profile names nor a host `CLAUDE_CODE_OAUTH_TOKEN` reaches it. Billing is unchanged. The `brain` CLI inside such a worker no longer sees that key either, until its own providers are relayed (#1673). Only the credential the profile declares is sent: an ambient `ANTHROPIC_AUTH_TOKEN` no longer rides along to the profile's route. Project or managed settings that move the route, set a credential variable or configure an `apiKeyHelper` refuse the turn before its prompt is sent, as a transport failure. A host Claude login file linked into the brain refuses relayed turns. `runtime.workerHost.governed.egress` no longer lists API-key profiles as unrouted.
- f2b91c5: Changed: the hosted server commits local exchanges, a turn's classified blocks and classifier confidence, and a saved worker preference (`PUT …/profile`) on its SQLite write worker at `synchronous=FULL` instead of on the event loop (#2850). A local exchange is still carried by the next prompt while it commits, and is answered once stored; a replayed history waits for the classified blocks submitted before it.
- 0539931: Keep admitted HTTP handlers alive until they finish before closing server operational state. Refuse new requests during shutdown and cancel stalled request bodies without waiting for an unresponsive body producer.
- 1ede8ab: Exclude shell calls ended by the user's Stop from governance roadblocks on both backends, while retaining genuine nonzero exits and failures completed before cancellation. Pi reports an aborted shell execution as an abort error instead of an ordinary nonzero result.
- caae12d: Revalidate Storage maintenance authority after asynchronous worker preparation
  and record command entry only when preparation and authorization succeed.
- cf70a33: Retain Claude-generated session titles while attributing measured title-helper usage separately from main-conversation and cache diagnostics. Reconcile supported OTLP receipts within the existing cumulative accounting transaction so helper spend appears once, preserve unmatched usage as unattributed, and respect configured operator telemetry and opt-outs.
- b17e349: `app.close()` no longer waits indefinitely for brain CLI reads or a plain index run. In-flight runs get a 10 s grace period; then shared runs (reads and plain `index`, whose outputs are disposable) are cancelled. Runs that write Markdown or git are never cancelled by this; every other run keeps its existing shutdown behaviour.
- 04a6595: Refuse unsupported frontmatter languages before parser engine dispatch in data-only governance, skills, schedules and content workflows. Preserve supported YAML, jobs' legacy JSON scoring input, policy last-valid fallback, approval checks, cache independence and travel's custom YAML date parser.
- 15a5a3b: Count the brain's disposable search index once per turn at its largest observed size, and stop counting its publication copies once they are gone, so a strict pi turn's host-applied edits no longer pause on the `turn_bytes` scope cap because each index refresh was charged in full.
- 64af9b5: Changed: the hosted server commits composer drafts, voice transcription claims and settings on its SQLite write worker at FULL durability. Draft reads wait for accepted-message tombstones, providers dispatch only after their transcription claim commits, and settings replies see committed preferences while standalone and cron callers keep their inline behavior.
- 9d1e078: Keep history-load diagnostics private while preserving voice-opening cleanup and draft recovery.
- 8cb0fdb: Require actual headroom below the existing finite scope continuation ceiling, including a fresh eligibility check before accepting Continue. Explain exhausted recovery with Stop only, preserve exact observed counts, and remove stale Continue retries and announcements.
- e1ab485: The first provider-policy turn after the server starts is no longer refused with "An active peer did not retain the requested provider folders". A writer started with the server, such as the boot-time scratch prune, plans its retained folders before any turn has translated a type selector, so its plan lacks those folders. Admission now waits up to 30 seconds for such an earlier writer to finish instead of refusing at once. A peer still active at that bound refuses as before, and peers that are unsafe whatever they do next (unaccounted, unverified or unpinned host plans) still refuse immediately.
- b90d60d: Keep queued voice work stopped while its epoch drains a storage failure, then cancel it when the epoch ends.
- 5b476a7: Accept bounded UTF-8 binary JSON frames from Gemini Live without changing host-owned conversation authority.
- 880f005: Keep Gemini Live connections open for empty JSON object envelopes after setup while retaining rejection of unknown-only nonempty payloads and existing input attribution guards.
- 8351c98: Changed: the hosted server commits governance events raised outside a journal transaction, the session's first taint, roadblock records and turn scope rows on its SQLite write worker at `synchronous=FULL`, in submission order with journal and Activity writes, instead of on the event loop (#2850). A turn's egress connection sends its first byte only after its taint has committed, and admission counts that taint from the moment it is submitted.
  Changed: the egress proxy awaits a promise returned from its `admitted` hook before the connection's first upstream byte.
- caf5ee0: Changed: the hosted server commits a governed turn's admission records (the policy it was admitted under, provider exposures, masked lineage and its protected-path manifest) on its SQLite write worker at `synchronous=FULL` instead of on the event loop (#2850). Admission still waits for each record before the turn goes on.
- 9a3af9b: Resolve inference credentials per dispatch and serialize host OAuth access with credentialed maintenance through a crash-safe kernel lock.
- c888781: Honor declared writer gates in legacy asynchronous host execution, retaining admission through command and output cleanup before governed transitions.
- 4ba50d8: Keep host GitHub credentials, including the skills installer token, out of maintenance and agent workers. Share the credential names across environment boundaries while preserving the mirror transport and skills installer's dedicated tokens and generic fallback.
- f1f3ad7: Count ignored-file observed bytes once per turn per path using the largest observed size, preserving hashed-version accounting, and display session-profile scope byte caps in readable binary units.
- 9f893b5: A hosted turn refused for a hardlink out of a masked provider folder now names the same masked file on every host. The check reads each directory in a fixed order instead of the filesystem's own.
- ae6b804: A provider policy that selects a folder inside another selected folder, such as `me/**` beside `me/sub/**`, no longer fails every hosted turn at worker launch. The nested folder is hidden by its ancestor's mask, and the masks, retention, private index and hardlink check share that one set.
- c696f99: Changed: the turn journal keeps its tables in its own SQLite file, `DB_PATH.journal.db`, attached to the UI database; they move there on the first start. Its capacity is that file's page count and WAL, with no b-tree walk on a journal write (#2789).
  Changed: a steering change's governance event that did not commit with it is recorded again on start, from the journal.
- ab746a4: A host-applied write that overlapped a journal observation or a scope pause was refused as `authority_revoked` even though the turn's principal was still valid (#2853). With quick applications the window was easy to hit: one write in a turn failed and the next succeeded. An observation or pause now holds the write instead. The write waits outside the shared brain lock, each wait for at most 60 seconds, then commits once the hold clears. Nothing commits while a hold is active. Image masks, policy publication and the other host bridge calls wait the same way. A principal that really lost authority still refuses with `authority_revoked` at once, even mid-wait. A write still held when the 60 seconds run out refuses with `application_failed` and changes nothing, so `authority_revoked` keeps its meaning.
- b2f2f25: Changed: a journal write no longer truncates the SQLite WAL first; admission charges the WAL as it stands and truncates only when that would refuse. Commits stay `synchronous=FULL` (#2789).
  Changed: journal capacity measurement walks only the journal's own SQLite b-trees, not the whole database.
  Changed: a journal row changed outside capacity accounting on the server's connection is refused.
  Changed: the server's maintenance temporary-storage ledger stays open between reservations instead of opening and closing its database each time.
- 34b08d1: Speed up ordinary turn-journal object collection by indexing object pins by hash. The index is built only after reserving its database and WAL growth within the existing journal cap, with sorting in memory and foreign-key enforcement enabled. A near-cap journal defers the upgrade, keeps its existing integrity-checked expiry and collection path, and retries after collection frees enough capacity or on restart. Retention and pin/reservation ownership rules are unchanged.

  Operational backups preserve their canonical schema by omitting this derived index. A restored journal admits and rebuilds it only when capacity allows.

- 66c370b: Keep queued replies visible when a reconnect history read overlaps turn completion. Re-read an invalidated snapshot once and refuse a second invalidated snapshot instead of replacing newer delivered messages.

  Preserve the live assistant message when refreshed history inserts its missing user row.

- 404a98f: Bound the historical host outcomes that the Gemini Live and GPT Live adapters send when a replacement epoch opens. The limit is in exact UTF-8 bytes: 24,000 for Gemini and 7,500 for GPT, of which at most 16,000 and 5,000 may be result text. Selection is newest first. A result that does not fit whole is replaced by its request and state marked `resultOmitted`, and when older outcomes are dropped the block starts with an explicit marker. Gemini now seeds this history in its documented ordered-history mode before any audio. Context that the previous formatter already produced within both limits is sent unchanged; otherwise no joined result is dropped without being marked. The GPT limit is estimated headroom under its documented 8,192-token startup input, not a proven token bound.
- 9bebef7: Clarify maintenance completion and sync-mirror validation: namespace init retains output pipes after the outer monitor can exit, and a teardown artifact must still be refused before transport. Runtime behavior is unchanged.
- 14fd04f: Close masked CLI stdin after worker exit and wait for masked CLI and turn-tree maintenance stdio to be released before settling, within the existing 5 second bound.
- 6814f2c: Record a Claude memory note saved during a turn before that turn's journal closes, now that journal commits run off the event loop. A save still committing when the turn finished was refused after the note had already been written, and the turn ended partial with the note unconfirmed. A save requested after the turn finishes is refused before it writes, and a memory record no longer reuses the sequence of an observation that is still committing (#2893).
- 6c5a4f4: Refuse the legacy host fallback while a provider folder policy is active (#2284). A host process's descendants cannot be bounded, so on a never-governed host a command that would run brain code on the host now throws before any process starts: `HostFallbackRefusedError` naming the folders, or an existing peer refusal that is checked first. This covers complete, streaming and synchronous commands, gated or not, and folders a running writer still retains after the policy changes. A policy file that cannot be read or parsed counts as unknown and refuses too. Without provider folders host fallback still runs, except that an ungated command now also refuses beside a running writer whose folder provenance is unknown.
- e69ade4: Changed: the hosted server commits the Activity notifier's tick, intent delivery status, acknowledgements and retention, and push delivery's subscription bookkeeping on its SQLite write worker at `synchronous=FULL` instead of on the event loop (#2850). A delivery pass settles only once its writes have committed, so the next pass never resends an intent.
- dca0e34: Isolate login failure buckets, passkey challenges, sync admission and message receipt ordering between app instances.
- 498270f: Prepare protected maintenance metadata through the retained native manager and use the verified separate-UID launcher for credential-free helper maintenance. Bind command preparation and cleanup to the owned stage, reject stale or foreign plans, and retain concrete frozen Git inputs read-only inside the existing staging allowance with their writable alias concealed and private control excluded from publication. Preserve directory setgid modes during native output publication. Register only validated, originally absent Git mask scaffolds inside the owned stage, preserving live absence and refusing protected-path changes or incomplete preparation. Credentialed and no-helper paths retain their existing behavior. Native Git qualification covers the documented shared-group metadata envelope; private, non-shared lower Git metadata remains unsupported.
- 066107c: Put the brain's installed CLI first on governed and strict interactive workers' PATH, matching maintenance workers, and explain installation in the sandbox note when it is missing. Restricted autonomous environments retain their fixed PATH.
- cb86cb7: Keep ordinary maintenance working after a strict worker publishes private output. With a separate worker identity, Git input preparation used to refuse once a published `0700` directory existed, so the authenticated index returned HTTP 500. The worker collector now withholds directories its identity cannot search. The server then reads only the nested `.gitattributes` of withheld directories it owns, from the retained checkpoint. Modes and ownership stay unchanged, and aliases, foreign owners and replaced identities still refuse.
- d01fa34: Keep host-owned policy-publication staging inside the approved synchronous journal boundary so history retains the user policy change without temporary agent-attributed noise. Similarly named real agent changes remain recorded; exact bytes, approval checks and partial/unknown failure receipts are preserved.
- 047a1cb: Name the offending hidden path segment when the server application route refuses a write, preserving the Markdown diagnostic for non-Markdown paths and all existing path restrictions.
- 048b686: Record completed fetching and opaque shell calls as the first untrusted input in an interactive session. This supplies pre-proxy command detection only; complete taint enforcement and ordinary egress activation remain separate.
- 0125555: Preserve runtime-written provider transcript entries across turns. Store promoted
  answer-link display mappings and authoritative Pi application receipts in host-owned
  replay metadata so history retains promoted links and receipts without changing
  prior model text or tool results. Recover only missing results for runtime-written
  Pi calls after the worker exits; direct server applications create no provider entry.
- 7150354: Changed: the hosted server commits authentication's per-request principal writes (the `last_seen_at` touch, terminal-principal pruning, ambient principal resolution and a login's new principal) on its SQLite write worker at `synchronous=FULL` instead of on the event loop (#2850). A request never waits for its touch; a login answers once its principal has committed.
- 344ab3a: A provider-restricted hosted turn after one that added or edited notes no longer updates its private search index before it starts (#2833). After each turn's index refresh, the server brings its kept build up to a fresh checkpoint of the brain, off the turn path, under the same rules as before: new notes are added, a changed, removed or newly masked note is rebuilt from nothing, and anything it cannot prove drops the build so the next turn makes a clean one.
- 58b70e8: A provider-restricted hosted turn no longer rebuilds its private search index from scratch on every turn (#2833). The server keeps one host-owned build per policy, mask set and recipient, bound to the native checkpoint it was built from, and reuses it when the turn's checkpoint provably indexes to the same thing: unchanged, or only new notes outside the masked folders, which the incremental index adds. Any other change, such as a note edited, removed or moved into a masked folder, still builds the index from nothing, so no removed or masked text survives in it.
- 19b43c6: Support disjoint private server-state masks below inaccessible server-owned parent directories for separate-identity workers, without exposing their contents or covering required brain and runtime paths.
- 1c5666e: A governed or strict pi turn no longer waits for a full journal observation after a call that is proven read-only (#2834). The host observes after every tool result unless the backend reported, from what the call actually did, that it ran a host bridge read (`brain_read_base`, `query_activity`, `inbox_list`, `inbox_get`, `show_block`, `ask_user*`, `get_current_location`) or pi's own `read_file`, no other call is still running, and no call in the turn could still be writing in the background. `bash`, `grep`, `brain_search` and the other index tools, extension tools, unknown tools and every Claude tool are observed as before, and after one of them every later result in that turn is observed too. Writers are observed after their own result. Only a pi worker that loads no extensions (`loadExtensions: false`, or a restricted autonomous turn) reports this evidence: with extensions loaded, the default, every result is observed as before. Turn begin and finish, the 15-second observation and scope-limit enforcement are unchanged.
- b99489b: Move hosted inbox lifecycle commits off the event loop at FULL durability. Correct the public declaration drift by marking `WsHost.inboxTools` and `WsHostOptions.inboxTools` internal under the #1053 narrowing ruling; these concrete inbox helpers are supplied by `createApp`.
- 7487b90: Stop adding routine inference-budget totals to governed provider prompts. Repair legacy history replay so local commands retain their position and user messages regain voice, thinking and file metadata, without rewriting provider transcripts.
- 37c8629: Close the app-owned SQLite write worker during ordinary shutdown after its consumers and independent push deliveries drain, preserving accepted notification outcomes and retaining bounded diagnostics and counts for settled persistence failures through unconditional cleanup.
- 20a5fc1: Keep successful Activity runs free of run-level failure reasons when a child tool failed and recovered. Child errors remain visible in the trace, and existing rollups are corrected when rolled up again.
- ec05e4e: Seed steering configuration from supported startup and module consumers, excluding incidental dependency and cloned-project manifests.
- 1de1239: Refuse protected folder admission beside an unpinned host writer even when its advisory plan names every protected root. Record host provenance before process creation and refuse the inverse unsafe admission while preserving shared host concurrency.
- fd51cad: Commit schedule proposals, approvals, publication, cancellation and reconciliation off the server's event loop while retaining FULL SQLite durability.
- 6a73a59: Fix Gemini Live setup by omitting the parameter schema for the parameterless host delegation function.
- cb56a71: Accept documented Gemini Live voice activity metadata without closing the audio session. Metadata does not establish input attribution, transcript finalization or permission authority; malformed frames still fail closed.
- abe5086: Apply the existing SQLite busy timeout before enabling WAL so server and cron startup can wait for a transient database lock instead of exiting immediately.
- da1ec5f: Changed: the hosted server commits reference-source, managed-worktree and hygiene writes on its SQLite write worker at full durability, including periodic checkpoint observations, while keeping lease, generation and cleanup effects ordered before their callers continue.
- 2235ab4: Refuse a new governed provider-folder admission while an active peer has an unaccounted or insufficient folder plan. Preserve existing writers, nested shared maintenance and strict consumers; successful plans do not attest mounted privacy.
- 965578d: Use completed response receipts for resumed Claude turns instead of the runtime's session-cumulative cost and model usage. Retain newly observed unstreamed usage separately and once in Activity and session totals, with explicit unknown attribution and partial coverage after missing history or counter rollback. Model identifiers retain their own counters across response snapshots and persisted reconciliation, including names that match inherited JavaScript properties.
- 64af9b5: Changed: the hosted server commits retained retry requests, retry receipts and policy proposal inserts and review saves on its SQLite write worker at FULL durability. Retry invalidation remains fail closed while queued or failed, reservations commit before dispatch, and policy publication waits for its writing review to commit.
- d1e9dba: Admit schedule Git ignore probes through the shared writer gate so native publication retains active peers’ protected folders and waits for exclusive maintenance.
- 335ee04: Apply scratch image masks through an asynchronously prepared native ignore query, and distinguish a missing ignore rule from unavailable verification.

  Keep construction-only clients usable for missing brain paths; validate the canonical brain directory when the query executes under its maintenance lock.

- bb7b5d1: Changed: the hosted server commits the session catalog on its SQLite write worker at `synchronous=FULL`, in submission order, instead of on the event loop (#2850): the session row, accepted work and turn boundaries, message sources, turn failures, the state room, Claude usage accounting, handoff links, labels and session costs, and the worker-profile and policy-proposal binds a new session makes. Reads on the turn path see a write from its submission; the session list, history replays and retry reads wait for the writes submitted before them.
- 88012cf: A Claude or pi agent turn, a pi worker whose initialization or start callback was refused, and a streaming maintenance launch now finish only once every descriptor on their worker's stdio FIFOs is closed in the server, or after the 5 second bound of the worker's `released()` (#2863). Bun closes its own duplicates of those descriptors later, on its thread pool, so on a busy host a finished turn could report itself done with them still open. A streaming launch keeps its output slot and writer gate until then, but reports the worker's exit as before: a caller that reads the streams only after the exit is not held up. A scheduled job run through the host boundary ends only once its launch has settled, so the writer gate is free before the job's host closes its database. The worker's stdin is now closed once it has exited.
- a19ce13: Cut a native journal observation's own cost (#2872). The native brain manager runs its root and loop-device identity checks in one long-lived `python3 -I -S` interpreter instead of a fresh launch per check, with the same programs, paths and refusals. The journal releases the previous native checkpoint after the observation that superseded it is recorded, outside the hold that freezes the turn's workers, at most two pending per observed root; a commit past that waits as before. A release that fails there still stops every active turn and leaves its record partial, and shutdown drains pending releases and reports any checkpoint it could not release.
- 4d3c58d: Freeze a maintenance command's Git attributes in one worker launch instead of one launch per object, which cut each hosted maintenance run's Git preparation by about two thirds on a loaded host.
- 55dbf1c: Retain session-stable prompt appends and deliver changed host facts in owned new tail context, preserving user history and unknown device capabilities.
- ac61ecf: Keep pending dialogue write accounting attached to its stable owner across provisional chat adoption, preserving count and byte bounds and retiring drained bookkeeping.
- ab61774: Changed: the hosted server commits shared storage scan leases and storage maintenance receipts on its SQLite write worker at `synchronous=FULL` instead of on the event loop (#3028). A scan's collector starts only after its lease commits, a maintenance route answers once its receipt has committed, and a cancellation takes effect once it is durable.
- eefed8b: Changed: the hosted server commits its storage history flush and storage notice bookkeeping (the 20-second sweep, and a delivery's begin and finish) on its SQLite write worker at `synchronous=FULL` instead of on the event loop (#2850). Buffered observations are kept until their flush commits, and shutdown waits for the final one.
- 6c16711: Record failed handoff preparation and ordinary chat result messages in Activity, including empty summaries and backend startup failures. Keep successful and cancelled runs free of failure reasons.
- 482ebd1: Group shell compound commands by their body program so a successful plain command can resolve a failed loop in roadblock reports.
- bbb5a41: Send the final session recovery notification after Activity commits so work finished in the background reaches its tracker with the host's completion time.
- 498270f: Keep worker identity probe sentinels in validated server state outside the brain, including memory-backed apps with native lease state, so concurrent checkpoints cannot capture private probe inputs.
- a268b3d: Classify journal steering references by supported input roles instead of arbitrary quoted filenames. Exclude the resolved disposable index and its SQLite sidecars while retaining genuine startup inputs and explicit coverage limitations.
- 1411f0c: Changed: the hosted server commits every turn-budget ledger write (admission, session binding, completed-response and relayed-provider usage, warnings and the SDK backstop) on its SQLite write worker at `synchronous=FULL`, in submission order, instead of on the event loop (#2850). A relayed provider request is admitted only once every earlier budget write has committed.
  Changed: the provider relay awaits a promise returned from its `admit` hook.
- c670449: A strict, voice or autonomous turn's data tree is built faster: admission copies its files and the index seed sixteen at a time off the event loop, requesting a reflink, instead of one file after another, and an aborted admission stops the copy and removes it. On the native fixture this halves the copy (2,000 notes 100 ms to 51 ms, 10,000 notes 471 ms to 245 ms).
- d0697d9: A provider-policy turn whose rules select document types is no longer held for 30 seconds and then refused with "An active peer did not retain the requested provider folders" while a cron job, or a writer started after a server restart, is running. The folders a turn translates those types to are now recorded in the UI database under the policy's hash, so writers in every process, and after a restart, plan them while the policy is unchanged. A record from another policy version or another brain, or one that cannot be read, plans nothing. Admission still translates the types itself and still refuses a writer lacking what it masks. The first turn under a new policy version still waits for writers admitted before it, as before.
- c452cf1: Keep the hosted server answering while the remaining worker checks run. A Claude turn now claims its session at once and then awaits its worker host probe, and a Claude worker's probe and bubblewrap launch are awaited behind the deferred spawn instead of inside the SDK's synchronous callback. A separate-UID worker's exit is polled without blocking, and so are the separate-UID maintenance launch and the scratch mask's git ignore check. The checks, their order and their refusals are unchanged: a refused probe still rejects the turn and leaves no turn behind, and a worker that does not start still names the turn's failure with its own error.
- 6492291: Keep the hosted server answering while a turn's worker checks run. The per-turn worker host probe, the sandbox's scratch git check and the pi worker launch now wait on their bubblewrap workers without blocking the event loop, so `/health` and WebSocket pings no longer stall while a loaded host starts a worker. The checks, their order and their refusals are unchanged; the synchronous forms remain for callers that cannot await.
- 498270f: Collect frozen Git attributes and repository hook inputs under the qualified worker identity so intentional private file modes remain usable without widening host access.
- 5f27615: Retain imported-history lookup failure causes and exactly-once failure metrics in host diagnostics, while keeping resume errors safe for clients.
- 9eb6c83: Preview SVG files as images with a raw-source toggle, and select light SVG image palettes when printing the app.
- 2577504: Changed: the hosted server commits the brain's writer gate on its SQLite write worker at `synchronous=FULL` instead of on the event loop (#2850). Each gate transaction keeps its `BEGIN IMMEDIATE`, so it stays serialized against the cron runner's. A release is submitted at once and settles once it has committed; a host process spawns only after its downgrade has committed and the boundary is still the host fallback; a type folder translation that cannot be recorded refuses the turn.
- Updated dependencies [e1b8980]
- Updated dependencies [c60f956]
- Updated dependencies [bddd0a4]
- Updated dependencies [1f032f9]
- Updated dependencies [2d21e91]
- Updated dependencies [2fe4005]
- Updated dependencies [603a754]
- Updated dependencies [caae12d]
- Updated dependencies [4349af3]
- Updated dependencies [cf70a33]
- Updated dependencies [3b3485e]
- Updated dependencies [b63276f]
- Updated dependencies [7eedceb]
- Updated dependencies [07bf0ee]
- Updated dependencies [04a6595]
- Updated dependencies [d2bb3b3]
- Updated dependencies [11239d6]
- Updated dependencies [8fc9663]
- Updated dependencies [fb219e0]
- Updated dependencies [39d16cb]
- Updated dependencies [0316ccf]
- Updated dependencies [1977f52]
- Updated dependencies [d3a49c1]
- Updated dependencies [498270f]
- Updated dependencies [800d965]
- Updated dependencies [3fb5199]
- Updated dependencies [8351c98]
- Updated dependencies [aeaaf77]
- Updated dependencies [9a3af9b]
- Updated dependencies [4ba50d8]
- Updated dependencies [bde209b]
- Updated dependencies [5e6446a]
- Updated dependencies [cf25c12]
- Updated dependencies [498a601]
- Updated dependencies [ff70ec1]
- Updated dependencies [f3c6fdc]
- Updated dependencies [477c8f7]
- Updated dependencies [62cb35c]
- Updated dependencies [1135899]
- Updated dependencies [ea4c76c]
- Updated dependencies [c06dbb4]
- Updated dependencies [d6a07c4]
- Updated dependencies [c89045b]
- Updated dependencies [b2f2f25]
- Updated dependencies [abf5b3e]
- Updated dependencies [85873db]
- Updated dependencies [07bf0ee]
- Updated dependencies [00a583b]
- Updated dependencies [e261d53]
- Updated dependencies [3f68a36]
- Updated dependencies [9bebef7]
- Updated dependencies [5322d30]
- Updated dependencies [69151ca]
- Updated dependencies [b70d422]
- Updated dependencies [1794e72]
- Updated dependencies [d9ac37b]
- Updated dependencies [9f930f6]
- Updated dependencies [046b6ae]
- Updated dependencies [5b34b6f]
- Updated dependencies [498270f]
- Updated dependencies [49c8b1d]
- Updated dependencies [5600c72]
- Updated dependencies [caae12d]
- Updated dependencies [066107c]
- Updated dependencies [6099bdf]
- Updated dependencies [d85a649]
- Updated dependencies [6470786]
- Updated dependencies [ce3345b]
- Updated dependencies [a90490e]
- Updated dependencies [b9805a4]
- Updated dependencies [0125555]
- Updated dependencies [19b43c6]
- Updated dependencies [8823a28]
- Updated dependencies [d9f4405]
- Updated dependencies [1c5666e]
- Updated dependencies [918b34a]
- Updated dependencies [c164899]
- Updated dependencies [61399d1]
- Updated dependencies [775cd1b]
- Updated dependencies [613f1bd]
- Updated dependencies [498270f]
- Updated dependencies [3cc0a60]
- Updated dependencies [caae12d]
- Updated dependencies [650caaf]
- Updated dependencies [f62ce30]
- Updated dependencies [9c52e8c]
- Updated dependencies [e7c037b]
- Updated dependencies [965578d]
- Updated dependencies [cb5db6e]
- Updated dependencies [790d593]
- Updated dependencies [335ee04]
- Updated dependencies [02c74a3]
- Updated dependencies [1ba7673]
- Updated dependencies [8f7430c]
- Updated dependencies [a19ce13]
- Updated dependencies [8d06beb]
- Updated dependencies [b192ca0]
- Updated dependencies [8822aed]
- Updated dependencies [55dbf1c]
- Updated dependencies [8476426]
- Updated dependencies [25a97da]
- Updated dependencies [caae12d]
- Updated dependencies [caae12d]
- Updated dependencies [2d86dc5]
- Updated dependencies [d6ad60a]
- Updated dependencies [1411f0c]
- Updated dependencies [79bab30]
- Updated dependencies [086db5b]
- Updated dependencies [9b8239d]
- Updated dependencies [c452cf1]
- Updated dependencies [6492291]
- Updated dependencies [9423920]
- Updated dependencies [1faf79c]
- Updated dependencies [7d1a31d]
  - @schlessera/brain-ui-sdk@0.44.0
  - @schlessera/brain-common@0.44.0
  - @schlessera/brain-geo@0.44.0
  - @schlessera/brain-render-template@0.44.0

## 0.43.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.43.1
- @schlessera/brain-render-template@0.43.1
- @schlessera/brain-geo@0.43.1
- @schlessera/brain-common@0.43.1

## 0.43.0

### Minor Changes

- 4af7b2f: Replace repeated whole-brain journal and worker input copies with managed Btrfs checkpoints and changed-only retained history. Hosted apps now require a qualified native storage service and explicit finite volume capacity; unsupported storage refuses with setup guidance instead of a copy fallback. The retained history limit remains 10 GiB and staged worker outputs keep their existing allowance.

### Patch Changes

- b0c4a82: Notify session recovery clients after asynchronous turn finalization so trackers receive committed terminal timestamps.
- Updated dependencies [4af7b2f]
  - @schlessera/brain-ui-sdk@0.43.0
  - @schlessera/brain-render-template@0.43.0
  - @schlessera/brain-geo@0.43.0
  - @schlessera/brain-common@0.43.0

## 0.42.1

### Patch Changes

- b6f9060: Keep complete immutable startup inputs outside the bounded staged-write allowance. Private copy-on-write output workspaces retain the 256 MiB default and aggregate admission, including after lower-only deletions. Release input copies and output namespaces on abrupt server exit, qualify actual writable staging before reporting host availability, and report named input-capacity refusals through boot/status without host execution fallback.
- Updated dependencies [b6f9060]
  - @schlessera/brain-ui-sdk@0.42.1
  - @schlessera/brain-render-template@0.42.1
  - @schlessera/brain-geo@0.42.1
  - @schlessera/brain-common@0.42.1

## 0.42.0

### Minor Changes

- 52cbd1d: Enforce admitted command deny and confirmation policies in both interactive adapters, recheck approved edits, and retain attributed rule receipts after Activity detail pruning.
- 8b4fbdc: Give each hosted worker a private, filesystem-limited turn-temp tmpfs,
  defaulting to 256 MiB, with whole-lifetime aggregate admission shared by both
  backends. Keep XDG writes inside it and real HOME read-only; retain a directory
  descriptor so linked deliverables can still be promoted after exit.

  Add the `turn_temp` tool for usage and scoped purge, preserving output-linked
  files unless named paths explicitly force their removal. Record purge governance
  events and explain the allowance, 80% warning and out-of-space recovery in the
  sandbox note. Add host overrides `BRAIN_UI_TURN_TEMP_BYTES` and
  `BRAIN_UI_TURN_TEMP_BUDGET_BYTES`; unavailable capacity refuses as
  `worker_state_busy` with Retry.

- 857ab01: Enforce per-turn tool-call, wall-time, observed changed-path and write caps through the existing worker lifecycle and shared journal observations. Interactive turns freeze for a finite, once-per-dimension Continue or Stop decision; the free-space floor and true voice remain Stop-only. Retain scoped decisions, interruption/recovery receipts and truthful observation coverage in the existing turn disclosure and expose actual limits in This chat. Independent host deadlines and resource/storage limits remain binding.
- 810ae6f: The server now keeps a machine-readable record of sandbox and governance interventions with each session's history (#1651). A new `governance_events` table holds one versioned, schema-validated record per event: promotions, policy blocks and confirmations, read-only refusals, quarantines, budget and scope limits, egress denials, `strict` fallbacks, revert conflicts, outward actions, taint, unavailable providers, worker resource limits and roadblocks. Records survive the 7-day Activity span-detail prune and are deleted with their session. The new authenticated `GET /api/governance/events` reads them, filtered by session, turn and kind. Nothing is shown to the user, and nothing is written to `brain.db` or the brain. This release adds the record and its reader; the features that write each kind land separately.
- 5876df6: Restore direct writes for ordinary hosted turns with the governed profile while keeping policy and runtime configuration protected. Strict remains opt-in and autonomous workers retain their restricted permissions. Snapshot consumers run configuration from immutable startup views, with validated maintenance output publication and separate persistent write areas. Report the profile, protected paths and shared-uid limits in host status and the agent context; reconcile and incrementally index governed turns on completion.

  Bound immutable inputs and publication copies in a separate admitted 256 MiB output-staging tmpfs by default, with validated host overrides, Retry on busy admission and ENOSPC on overflow. Capture file-browser ignore bytes without copying unrelated repository data.

  Require the operational database and private server state outside the brain for every hosted profile. Refuse invalid layouts at boot with named migration guidance and matching status diagnostics, preserving the worker masks. Hosts must install util-linux nsenter and allow setns in the namespace seccomp profile for bounded staging.

  Revalidate complete startup inputs, retain native-write path locks through staged publication, preserve peer-created output names, and handle publication refusals without unhandled worker lifecycle rejections.

  Refuse database, WAL/SHM and private-state aliases exposed inside the brain by hardlinks or bind mounts, including new database paths beneath mounted state parents. Preserve valid outside-only aliases and mask resolved database, token and quarantine targets.

  Release staging and writer-gate admission even when private output modes prevent publication. Finalize directory permissions after children, rechecking held/visible identity and temporary mode while retaining peer updates and processing remaining directories after an error. Keep host Git transport free of brain mounts; local sync uses frozen inputs and validated output publication.

  Preserve private turn-temp capacity for in-memory hosts, reject private-state descendant inode aliases, and retain publication parent handles so peer permission changes do not strand unaffected child modes.

- bdb1d6d: The server no longer runs the brain's own code, the `brain` CLI or git against the brain in a host process wherever a governed turn could have changed it (#1648). Capture planning and the index refresh behind `brain_add`, every server-spawned `brain` command, the streamed sync, cron jobs and git's ignore checks run in a maintenance worker instead: the same bubblewrap launcher, with the brain writable, the host read-only, and `/run`, `/var/lib`, the home directories and the UI database's directory masked. A malicious `brain.config.ts` import, `bunfig.toml` preload, `.env`, git include or symlinked ref therefore runs only inside that sandbox. Work a turn waits for runs without credentials or network and holds the brain's new writer gate shared; credentialed work (sync, reindex, capture, module actions) holds it exclusively and waits for running writers. Boot, and the cron runner before each job, quarantine any protected file a governed turn left behind after an unclean stop, beside the UI database.

  `GET /api/status` gains `runtime.workerHost.governed`: whether the `governed` profile can run, why not (`server_cwd_in_brain`, `database_in_brain`, `worker_host_unavailable`), and whether the brain's code runs in workers or on the host. A server started from inside the brain reports `governed` unavailable. The generated crontab now starts every line with `cd /` and the cron runner gives each job the brain as its working directory; regenerate the crontab on upgrade. The brain's CLI must be installed inside the brain (`node_modules/.bin/brain`), not linked from a home directory. The Claude runtime version probe now runs outside the brain.

- dd3bf90: Route hosted Git sync through a private host mirror. Brain configuration, Git includes, commits and merges run without Git credentials; a separate transport mounts only host-selected storage, checks objects before pushing, and never reads the brain.
- 6f74aaa: An answer whose turn-temp link was promoted into scratch now shows the link to the copy in the open conversation as soon as the turn has ended, with no reload and no marker (#1698). The server sends the turn's clients a new `message_links` frame (`{ sessionId, turnId, links: [{ from, to }] }`) for each promoted file, and the client rewrites those link destinations in that turn's answer, outside code, exactly as the saved answer was rewritten. A turn with no promotion sends nothing. For backend authors, the `promotion` activity event gains optional `aliases` listing other spellings of a link to the same file.
- 966bed8: Bound maintenance temporary storage separately from agent turn temp and output staging. Add validated command and aggregate limits, cross-process admission and maintenance-only nested-usernamespace enforcement while preserving the separate Git transport boundary.
- 2151826: Show a dismissible saved-state warning at the existing 75% threshold using the
  backend's actual admission measurement. Preserve its age, dismissal across
  reloads, changed-allowance invalidation, quiet history, voice and focus behavior,
  and the existing reviewed continuation. Add optional result/history observations
  and provider allowance metadata without changing capacity or admission.
- 857ab01: Enforce admitted turn, conversation and UTC-day list-price inference budgets using completed response receipts, retained Activity usage and unknown-price token fallback. Share measured limits and once-only warnings with the existing turn disclosure; preserve partial work and reviewed conversation handoff on a named budget stop.
- f5433b3: Require existing per-use approval for visible outward commands in interactive turns, preserve force-push and voice refusals, and retain irreversible admission receipts in the turn journal. Explicitly disclose opaque HTTPS-script and unavailable outward MCP descriptor coverage.
- 185803c: Read a strict, versioned governance policy as host data, with a read-only
  `brain policy check --json` command, content-index exclusion, last-valid
  fallback, immutable per-turn identity and interactive/voice profile and
  protected-path selection. Autonomous authority and sibling enforcement remain
  unchanged. Approved budget and scope defaults resolve without enforcing them.
  Authoritative agent Markdown and submitted PNG applications share admitted
  protection, including planned destinations and protected scratch retention.

  The CLI and server share the data-only policy reader through the internal common
  package, preserving server imports and declarations without the optional core peer.

- f5433b3: Add validated hosted policy proposals with explicit exact-base approval, retained same-request receipts and read-only policy settings. Voice and autonomous tools and worker policy-write restrictions remain unchanged.
- c41f173: Each Claude worker now gets its own private, size-limited tmpfs for its runtime state (#1625), so parallel sessions no longer share, and run out of, the host's `/dev/shm`. The allowance is 64 MiB per worker by default (`BRAIN_UI_WORKER_STATE_BYTES`). Before a worker launches, its whole allowance is reserved against a server budget, which defaults to the allowance times `MAX_CONCURRENT_SESSIONS` and can be set with `BRAIN_UI_WORKER_STATE_BUDGET_BYTES`. Invalid values stop the boot with the variable's name. The server copies the conversation in before the runtime starts and copies validated transcripts and memory out after the worker's namespace is gone. Nothing is left behind if the server dies.

  Two new first-party failure classes, both registered in `FIRST_PARTY_FAILURE_CLASSES`, get their own cards. `worker_state_busy`: the budget is held by running conversations; the turn is refused before launch, nothing is sent, and Retry runs it. `worker_state_exceeded`: the turn filled its allowance; it ends as this failure even if the runtime finished its answer, because the rest was not saved. A conversation whose saved state does not fit the allowance stays `session_too_large`; the old 128 MiB bound is gone. Claude workers need bubblewrap 0.7 or later.

  Agent memory written during a turn is now kept (#1626): new or changed `memory/*.md` notes are persisted with the same alias, size and concurrent-change checks as transcripts. A note another conversation changed meanwhile is refused alone and named, and nothing is deleted.

- f5433b3: Add authenticated user history revert and quarantine restoration with raw-byte
  stale-state checks, journaled Undo, and original-operation receipts. Running
  turns finish before revert while new turns queue behind it. Existing retained
  change readers expose single-file actions and one whole-turn review dialog;
  partial, conflicting and unknown outcomes remain beneath the original turn.
- 857ab01: Classify retained steering inputs separately from content and approved policy changes. Show their count and first history group through existing diff/revert controls, preserving recorded taint source IDs and shared observation limits.
- 52cbd1d: Add host-owned raw journal snapshots and private content objects with bounded
  storage accounting, independent of the brain's Git objects and executable
  configuration.
- 703a922: Preserve scratch files linked from retained conversations across age and size pruning, backfill session pins, and report pinned overage or unavailable pin data. The server requires CLI 0.42.0 for the additive scratch pin input.
- 3070884: Add an authenticated host-local roadblock report and the `query_activity` roadblocks scope. Rank retained episodes by frequency and measured token, cost and time waste, preserving unknown coverage, remedy counts and example turns.
- 67a48ca: A server running as root now says so (#1638). Its agent workers run as root too, and although they have no capabilities and a read-only `/proc`, they can still read root-owned files and connect to root-owned and abstract Unix sockets. The server still boots. It logs that warning once at boot, reports it on `GET /api/status` as `runtime.workerHost.rootServer` (typed on `WorkerHostStatus` in `@schlessera/brain-ui-sdk/protocol`), and the app shows a standing notice above the composer that links the hosting guide's section on running the server as a non-root user.
- 3212c7d: Allow reviewed handoffs to any available profile, including the source conversation's own backend. Every handoff starts a distinct linked conversation. Preselect the source profile when recovering from `session_too_large`, closing the single-backend dead end while preserving review, reference checks, recording and idempotency. This is an additive contract behavior change: the same-backend refusal is removed.
- 52cbd1d: Add authenticated per-chat governed or strict preferences in the model picker's This chat section. Successful saves affect the next interactive turn, preserve the policy lower bound, and bind first-turn choices through the existing draft identity. Show voice facts read-only and unavailable limits as unknown.
- f5433b3: Render the governed worker note from actual admitted journal and user history
  availability, preserving the resolved protected paths and their reasons.
  Standalone or incomplete hosts cannot promise restoration, and genuine voice
  turns retain journal guidance without granting agent revert or Undo authority.
- 857ab01: Retain explicit shared-window conflict versions and let authenticated users keep a selected observed version or both through the existing history operation, with raw-state checks, numbered exclusive siblings and journaled Undo.
- 5c4ee70: The server now records every roadblock an agent hits in a turn (#1671). This covers tool errors, nonzero shell exits, `EROFS` and `EACCES` refusals, permission and policy denials, budget and scope limits, network refusals and repeated attempts. At turn end, the server groups each turn's failed steps into episodes, for Claude and pi alike. Each episode records the call that finally worked, the time, tokens and cost the detour wasted, and whether better guidance or a new capability would remove it. Episodes are stored as `roadblock` governance events in the session's kept history and read through `GET /api/governance/events`. Nothing is shown to the user. Token and cost waste stay unknown, never zero, for interactive turns until those turns report usage as they run. The pi `bash` tool now ends a long, clipped failing output with its `[exit N]` line too.
- 6377291: A file the agent links in turn temp (`$BRAIN_WORKER_SCRATCH`, `/tmp` or a write under `$HOME`) no longer becomes a dead link when the turn ends (#1655). Once the worker has exited, the backend copies each linked file into `.brain/scratch/turns/<turnId>/` and the saved answer links the copy, with nothing shown in the chat. The copy follows no symlink, refuses hard-linked files and directories, and is bounded at 128 MiB per file, 256 MiB and 64 files per turn; a refused file keeps its original link. Every copy and refusal is stored as a `promotion` or `promotion_refused` governance event (`GET /api/governance/events`). Turn temp is the worker's private, size-limited `/tmp` tmpfs. The server retains a directory descriptor into that filesystem so linked files can be promoted after the worker exits; this does not use a host-created `/dev/shm` staging directory. For backend authors, `StartTurnRequest.turnId` passes the host's turn id, and `BackendActivityEvent` gains the `promotion` and `promotion_refused` variants.
- 1c20df8: The server now learns at boot whether its host can run agent workers, instead of finding out on every turn (#1632). Boot probes the agent worker boundary (the restricted envelope too while autonomous work is enabled), logs a failure once with its named requirement, and keeps running. `GET /api/status` reports the latest probe as `runtime.workerHost` (typed as `WorkerHostStatus` in `@schlessera/brain-ui-sdk/protocol`), every turn's own probe re-records it, and the new authenticated `POST /api/status/worker-host` re-runs the probe. While the host is unavailable, the app shows a notice above the composer that names the requirement, links the hosting guide's container section and offers "Check again". The composer stays usable. A turn sent anyway is still refused by its own probe, and its failure card now says the server can't run agent turns and shows the requirement, without offering a retry. Every turn still runs the probe: a passing result is never cached.
- 2b196b3: Every agent worker now runs under resource limits, so one runaway turn cannot exhaust the host (#1660). `prlimit` sets the process, per-process memory (`RLIMIT_DATA`), file size and open file limits inside the worker before the agent starts. Where the server runs alone in a delegated cgroup v2 subtree, such as a systemd unit with `Delegate=yes`, each worker also gets its own cgroup with `memory.max`, `pids.max` and `cpu.max`. The defaults are far above normal use: 4096 tasks, half the memory the server has (physical memory, or a lower cgroup cap above it), 16 GiB per file, 65536 open files and all CPUs but one. `BRAIN_UI_WORKER_LIMITS` overrides them, for example `memory=8GiB,pids=2048,cpu=2`. A host without `prlimit` (util-linux) now refuses agent turns and names that requirement. `GET /api/status` reports each limit as enforced or absent, with the reason, under `runtime.workerHost.limits` (`WorkerLimitsStatus` in `@schlessera/brain-ui-sdk/protocol`). The agent is told the same limits before it starts. A cgroup limit hit is recorded in the run's Activity next to the step that caused it. A limit that ends the worker fails the turn with the new first-party class `worker_resource_limit`, which names the limit. Backends report hits through the new `resource_limit` activity event.

### Patch Changes

- 3b408f8: Require brain CLI 0.42.0 or newer before startup. Hygiene review introduced the 0.41.0 prerequisite; this release's additive scratch pin input raises the effective floor to 0.42.0 so every server-invoked command and flag is available. Update the content repository's `@schlessera/brain` pin and lockfile with the server before deploying.
- ea12d65: Keep classified answer blocks after reloading a conversation whose temporary
  artifact links were promoted to persistent scratch. Saved blocks follow the
  rewritten text and retain correct spans regardless of classification timing.
- 0d97149: Complete the bundled offline Claude pricing snapshot with the active model IDs verified for this release, while retaining historical prices and explicit estimate provenance.
- f5433b3: Allow the server to start before its brain root is provisioned. Policy proposals still require an existing root and explicit approval before the checked writer publishes bytes.
- acec591: Preserve all first-party failure classes in reviewed failed-turn reports through the shared FIRST_PARTY_FAILURE_CLASSES SDK registry. Unregistered third-party classes still report as unknown. The additive SDK export ships in a minor release (#1619).
- b8862b3: Give hosted agent turns verified persistent scratch and workspace areas (#1626), now integrated with the 0.42.0 profiles. Governed is the interactive/voice default: ordinary brain files are writable except protected paths, and scratch/workspaces use their canonical destinations. Strict keeps an immutable read-only execution view and writes private copies at `/tmp/brain-worker-areas/scratch` and `/tmp/brain-worker-areas/workspaces`, with validated publication after exit; links use the canonical brain destinations. Scratch is created when missing and refused when redirected by a symlink or not gitignored; an existing workspace remains unavailable when its boundary cannot be verified.

  There is no agent HOME overlay. Host home is read-only and may be masked by the resolved profile; fresh XDG directories live in size-limited turn temp. The generated note states the actual profile, writable paths and output-link rules. CLI read-only refusals name the scratch route, and scratch serving/pruning uses descriptor-safe operations on Linux. Autonomous turns retain their restricted envelope.

- 4914236: A write into the scratch area no longer deletes its own output when files linked from retained conversations already exceed the 1 GB cap. `brain render`, `brain geo map`, `brain okf export`, `brain image` and the chat UI's scratch mask now protect the files they just wrote during the prune that follows, so a successful report always names files that exist. Later prunes treat that output like any other unlinked file; the seven-day and 1 GB defaults are unchanged and pinned overage is still reported.
- Updated dependencies [f58ef21]
- Updated dependencies [52cbd1d]
- Updated dependencies [8b4fbdc]
- Updated dependencies [857ab01]
- Updated dependencies [5876df6]
- Updated dependencies [a8fbaa3]
- Updated dependencies [bdb1d6d]
- Updated dependencies [dd3bf90]
- Updated dependencies [6f74aaa]
- Updated dependencies [966bed8]
- Updated dependencies [a948934]
- Updated dependencies [2151826]
- Updated dependencies [857ab01]
- Updated dependencies [857ab01]
- Updated dependencies [f5433b3]
- Updated dependencies [185803c]
- Updated dependencies [f5433b3]
- Updated dependencies [c41f173]
- Updated dependencies [ea12d65]
- Updated dependencies [f5433b3]
- Updated dependencies [857ab01]
- Updated dependencies [08b45c4]
- Updated dependencies [52cbd1d]
- Updated dependencies [02d4eb0]
- Updated dependencies [3070884]
- Updated dependencies [67a48ca]
- Updated dependencies [1283ca4]
- Updated dependencies [52cbd1d]
- Updated dependencies [3212c7d]
- Updated dependencies [f5433b3]
- Updated dependencies [857ab01]
- Updated dependencies [acec591]
- Updated dependencies [6377291]
- Updated dependencies [aa4e0f0]
- Updated dependencies [1c20df8]
- Updated dependencies [acec591]
- Updated dependencies [2b196b3]
- Updated dependencies [8da5c42]
- Updated dependencies [b8862b3]
  - @schlessera/brain-ui-sdk@0.42.0
  - @schlessera/brain-common@0.42.0
  - @schlessera/brain-render-template@0.42.0
  - @schlessera/brain-geo@0.42.0

## 0.41.0

### Minor Changes

- 45326b1: Show follow-ups that are still waiting for the agent, and keep them through a reload. A message sent while a session is busy no longer appears in the chat until the agent takes it: it waits as a `pending` pill in the right half of the row above the composer, and its full text opens on hover, keyboard focus or a tap. Three or more show the oldest pill and a `+N pending` summary that opens a read-only `Pending follow-ups` sheet. When the agent takes one, its pill goes and the message appears in the chat once, where it entered the conversation; a dropped one leaves with its reason. The host reports each session's queue in a new `session_queue` frame (`server_hello.capabilities.followUpQueue`, sent only to clients that declare the same flag in `client_hello`) after a reconnect, after `session_resume` and on every change, so a reloaded or second client rebuilds the same stack. The kit adds `PendingFollowUps` and `followUpLabel`, and `ListRow` gains `describedBy` for pills.
- 637d2c4: Label pending follow-up and working-session pills with a few words from a small, fast model. A host that passes `createApp({ labeller: { provider } })`, with any value of core's `CompletionProvider` shape, gets a 2–4 word label for each queued follow-up (on `QueuedFollowUpView.label`, sent again in `session_queue` when it arrives) and for each session's latest request (on `ChatSession.label` in `GET /api/sessions`, stored so a reload or restart reuses it). Labels are plain text of at most `PILL_LABEL_MAX_CHARS` (32) characters. Pills render at once with their fallback, the session title or the start of the prompt, and keep it when the labeller is off, which is the default, or fails. With a labeller set, the text of every queued follow-up and turn request goes to its provider, which may be a different vendor from the session's backend. Calls are counted in `brain.labeller.calls`. The app's pending follow-up pills print the host's label when there is one.
- f508e27: Keep the composer's drafts on this device across a reload. The authenticated `GET /api/vpn-check` probe now also returns `accountKey`, an opaque name for the signed-in account on this host and brain root that stays the same across sign-out and sign-in as the same owner, differs between hosts and roots, and is never given to an agent principal. The client writes every draft (text and images), the voice review text, the selection, the focused element and the transcript position to IndexedDB in that account's partition a moment after each change, and opens the partition only while it holds the same key. After an authenticated boot as the same account they come back: the text, images and review text, the selection and focus, then the place in the transcript. Another account restores nothing. A write the browser refuses shows `Couldn't save your draft on this device.` in the composer's hint and is never reported as kept, while editing goes on. Staged track files still live in this tab only. The stored drafts are not encrypted and are not protection against someone with access to the device.
- 9a89d4a: Show configured profiles that cannot run now, with their reason, in the handoff sheet. `AgentBackend` gains an optional `listUnavailableProfiles()` returning `{ id, label, reason }`, with `reason` from the closed `PROFILE_UNAVAILABLE_REASONS` enum (`needs-credentials`). The Claude backend reports a profile whose required environment key is missing; pi lists every configured profile and omits the member. `GET /api/providers` gains an optional `unavailable` list beside `providers`, absent when empty: the runnable roster, routing and handoff resolution are unchanged, and the host drops any entry whose reason is not in the enum, so no key name or other backend text reaches a client. The handoff sheet's To list shows these profiles on other backends after the runnable ones, disabled and reading `needs credentials`; they cannot be chosen.
- b0815ec: **Breaking (pre-1.0, ruled on #1053):** narrow the public surfaces that were public only because a public declaration reached them, and move the names whose classification was uncertain.

  - `@schlessera/brain-ui-server`: `WsHost` keeps its configuration fields, `registry` and `close()`. Its connection, client-set, catalog, turn, activity, inbox, draft, label and classification members are `@internal`, as are the matching `WsHostOptions` fields. `SessionCatalog` and `createSessionCatalog` move to `@schlessera/brain-ui-server/internal`; a custom session catalog is no longer supported, so build the host with `createApp`.
  - `@schlessera/brain-ui-react`: `useChatStore`, `useFileStore`, `useShareStore`, `useUIStore` and `useVoiceStore` are typed as `ShellStoreHook<View>` over the new `ChatShellState`, `FileShellState`, `ShareShellState`, `UIShellState` and `VoiceShellState`, which hold the fields a shell reads and calls. The selector form and the `getState()`/`subscribe()` statics remain; `setState` is no longer typed. `activeChat`, `anyStreaming` and `hasPendingShare` take the views. `ShareIntakeState` is no longer exported, the full store state types leave the public surface, and `BrainUiRoot.stores` is `@internal`.
  - Moved to `/internal`, with no compatibility promise: `collectStats` and `CollectStatsOptions` (`@schlessera/brain/internal`); `MAX_ROUTE_BYTES` (the new `@schlessera/brain-geo/internal`); `applyExportLinkPolicy` and `protectExportLinkDestinations` (`@schlessera/brain-render-template/internal`); `TOKENS`, `LIGHT_TOKENS`, `canvas` and `TokenName` (`@schlessera/brain-ui-kit/internal`); the SDK's bridge-tool handlers (`handleAskUser`, `handleAskUserForm`, `handleAskUserList`, `handleAskUserRank`, `handleGetCurrentLocation`, `handleQueryActivity`, `handleRequestImageMask`, `handleShowBlock`, with `ImageMaskHandlerOptions` and `LocationHandlerOptions`), `wrapCommand` and `execWrapperSpawnOptions` (`@schlessera/brain-ui-sdk/internal`); `describeRetry`, `canonicalModelId` and `resolveThinkingLevel`, from every SDK entry (`/internal` and `/internal/client`); `createToolRendererRegistry`, `pruneStoredShares`, `ShareTargetError`, `isShareTargetRequest` and `handleShareTargetRequest` (`@schlessera/brain-ui-sdk/internal/client`). `registerShareTarget` and `readShareLaunchParams` stay on `/share-target`.
  - Kept and documented: `repoRelativePathSchema` (module config schemas), `MEASURED_RUNTIME` and `runScrape`.

  The migration list is in `docs/decisions/public-export-boundary.md`.

- 755e567: Record what the pill labeller spends. Every label call that reaches the host's label model is now an Activity run named `pill label` (`LABEL_RUN_NAME`) on the session whose pill it labels. A provider can report the call's usage and model through a new optional `LabelCompletionProvider.completeWithUsage`, which the labeller prefers to `complete()`, and the host declares how those calls are billed with `createApp({ labeller: { provider, billing: "api" | "subscription" } })`. A run is priced only when the call reported usage and a model and `billing` is set. Every other run counts as unpriced and is never shown as $0; that includes every call from a core `CompletionProvider`, which still satisfies the interface unchanged.
- daf4546: Run the scripts of HTML files in the file viewer, isolated from the app. A new authenticated `GET /api/files/html?path=…` serves an `.html`/`.htm` file under the same path, auth and size rules as `?raw=1`. Its CSP `sandbox allow-scripts` directive gives the document an opaque origin, and `connect-src 'none'` and `form-action 'none'` keep it off the network. It is the only response sent with `X-Frame-Options: SAMEORIGIN`; every other response keeps `DENY`. The viewer's preview now loads that route in an `allow-scripts` iframe, and an "Open in new tab" link opens it full-screen with the same isolation. A previewed page cannot read the app's DOM, cookies or storage, call `/api/*`, open popups, submit forms, download files or navigate the app. It can still navigate itself to another site, carrying what it can read, and a tab shows it under the app's host: both are accepted residual risks (#1084). The SDK's default service-worker policy never answers an `/api` navigation from the app shell.
- 21f146d: Spawn every brain CLI and repository script through the exec wrapper of the app's own configuration. An app created with an explicit `config` used to launch the brain CLI, `whatsup` and the streaming sync under whatever `BRAIN_UI_EXEC_WRAPPER` the process environment named, so two apps in one process shared one privilege boundary. `ServerConfig` gains optional `exec`, which `resolveServerConfig()` always sets, and `createBrainClient` accepts `exec`. A configuration or client without it keeps the process environment's wrapper, resolved once, and never spawns unwrapped. A relative `BRAIN_UI_EXEC_WRAPPER` now refuses at configuration time instead of failing each spawn, and the cron bin resolves the wrapper once at its entry point.
- 825cd04: Breaking (pre-1.0, ruled on #343 question 1): package entry points now export only the supported API. Names that only brain-kit's own packages used moved to `/internal` entry points, which have no compatibility guarantee and need the same lockstep version: `@schlessera/brain/internal` (path-safety, scratch, generated-region, taxonomy, context and write helpers, in addition to the existing native-handle helpers), and the new `@schlessera/brain-scrape/internal`, `@schlessera/brain-render-template/internal`, `@schlessera/brain-ui-kit/internal`, `@schlessera/brain-ui-server/internal` and `@schlessera/brain-ui-sdk/internal/client`; `@schlessera/brain-ui-sdk/internal` and `@schlessera/brain-backend-pi/internal` gain entries. Other incidental exports were removed: core's database, indexing, ingestion, search, archive, audit, validation, skills-discovery and config-loading functions (use `@schlessera/brain/queries` for content-index reads), the modules' ledger, scoring, routing and database helpers, pi's runtime building blocks, Claude's model-discovery helpers, ui-sdk's per-kind block schemas, tone tables, classification and web-search internals, ui-server's route, cron, staging and keyterm helpers, ui-react's URL helpers and default-root singletons, and the link-policy duplicates on the ui-kit root (use `@schlessera/brain-ui-kit/links`). Every removed or moved name, with its migration path, is listed in `docs/decisions/public-export-boundary.md`. The supported surface includes every type reachable through a public signature; from 1.0, breaking it needs a major version.
- 5416a22: Notify recipients about waiting Actions. Push-eligible decisions (score 12 or
  more) collect in a fixed 60-second window per recipient and leave as one
  counted notice that opens Actions. Each device is evaluated on its own:
  strict local quiet hours from 22:00 to 08:00, at most one known successful
  push per waiting episode, and bounded retries that resend only what is still
  waiting and unsent. Lower-priority decisions and FYIs join the in-app digest
  at the client's local 09:00 and 17:00, listing only work not already reported
  to that client. Clients report their IANA zone on registration, rebind,
  reconnection, foreground return and zone change; without a usable zone,
  timed notices stay pending instead of using server time. Additive: optional
  `timeZone` on `POST /api/push/subscribe`, `timeZone` in subscription
  summaries, the SDK worker renewal sends its zone, and the
  `ActionDigestEntry`/`ActionDigestSummary`/`ActionDigestState` protocol types.
- 98baa4c: Interactive answers are delivered with receipts (breaking for ask answers,
  #910). A host now settles an `ask_user`, `ask_user_list`, `ask_user_rank` or
  `ask_user_form` answer only when it carries a `submissionId`, and tells the
  sender what happened with an `ask_answer_receipt`. **Compatibility break:**
  an older client's answer, which carries no `submissionId`, is refused with an
  `ASK_ANSWER_UPDATE_REQUIRED` error and the question stays waiting. An updated
  client shows "Update needed" instead of answering a host that does not
  advertise `askReceipts`. Update the client and the host together. Tool
  approvals, dismissals, location and mask replies are unchanged.

  The wire protocol is revision 5. It adds `ask_answer_status`, `ping`/`pong`
  liveness probes, `server_hello.principalKey`, and the `askReceipts` and
  `liveness` capabilities. After `session_resume` the host re-sends that
  session's pending questions. On the Claude backend an ask's request id is
  now the model's `tool_use` id, so a card rebuilt from history answers the
  same request as the live one.

  `BrainUiClient` probes a foreground socket after 15 seconds without traffic
  and replaces it if no `pong` arrives within 5 seconds. It also abandons a
  connection attempt that has delivered nothing after 10 seconds, and exposes
  `checkLiveness()`, `setForeground()`, `supportsAskReceipts` and `hello`.

  In the chat UI, a request delivered twice, or after history, is one card.
  A submitted answer is saved on the device (IndexedDB), then sent. It shows
  as answered only on the host's receipt, and it is retried automatically after
  a reconnect or a reload. The queue holds up to 16 answers and 16 MiB for up
  to 24 hours. It is coordinated across tabs, and it is cleared at sign-out.
  Each card shows where its answer stands, with Cancel sending, Copy answer,
  Send as message, Edit and Try again where they apply. After Submit, focus
  moves to that status rather than to the composer.

- 75e79b6: Let a client that reloads, reconnects or comes back to a session learn from
  the host what that session's latest work actually is. A host now advertises
  `server_hello.capabilities.sessionRecovery` and answers
  `GET /api/sessions/:id/recovery` with the latest accepted request (its
  `requestId`, the `turnId` that runs it, and whether it is queued, running,
  terminal with its Activity outcome, or unknown), a persisted revision that
  orders acceptance, and the approvals and questions still waiting in the
  session. A newer queued request is never reported as an older success, a
  restart never resurrects a lost queue or turn, and whatever the host cannot
  prove reads `unknown`. Replayed history may carry a host-proven `turnId` on
  the answer that ended each turn. A `session_resume` now re-sends the
  session's pending approvals, and the transcript draws a turn shell holding
  the card, marked `restored`, when the replay ends on the user's message, so a
  reload no longer loses a pending approval. Additive: the `SessionRecovery*`
  types, `sessionRecoverySchema`, `classifySessionRecoveryResponse`, the
  optional `SessionHistoryMessage.turnId`, and the React API client's
  `sessionRecovery()`.
- 18d5dde: Keep each session's unsent composer draft on the host, so its text and images
  survive a reload, a closed tab or a host restart and come back on the same
  operator's other devices. The host stores drafts in its own operational
  database (never `brain.db`) behind six authenticated routes under
  `/api/drafts`: list, read, save with `If-Match` and `Idempotency-Key`, upload
  an image, delete (leaving a tombstone) and bind an unbound draft to the
  session its accepted first message started. Concurrent saves of one revision
  get one success and a `DRAFT_CONFLICT` carrying the host's version; nothing
  is merged, evicted or expired. Limits are 64 KB of text, 8 MB per draft, 100
  drafts and 256 MB per host. Additive: `server_hello.capabilities.sessionDrafts`
  with `server_hello.sessionDraftLimits`, the optional `chat_message.draftRef`
  (an accepted message consumes exactly that revision), the `Draft*` protocol
  types and response schemas, and `If-Match`/`Idempotency-Key` in the
  configured CORS allow-list.
- 6f06be8: Expose shared durable inbox tool contracts and eagerly attached first-party bridge executors. Reuse authorized store reads and compensated trusted intake, enforce current turn and budget-admitted origin scope, and require an exact approved session/Action binding for deterministic resolution. Voice and restricted turns refuse mutations; deferred discuss sessions remain disabled.
- 84b8e00: Run autonomous Claude and pi turns inside a restricted envelope. The worker gets a private network namespace with only loopback and an explicit read envelope instead of the host root, so it cannot read the host home, stored logins or the server's environment, and cannot reach the network, DNS or host Unix sockets. Inference leaves only through a server-owned relay socket that forwards the provider's inference routes to the profile's upstream and injects the server-held credential; the worker holds a placeholder. Restricted turns load no project settings, instructions, skills, hooks, MCP servers or pi extensions, and use only the server's instruction snapshot and enforced tool roster.

  Additive SDK surface: `AutonomousTurnOptions.containment: "restricted"`, `BackendCapabilities.restrictedAutonomous`, and an optional `supportsRestricted` argument to `assertTurnPosture`. `runAutonomousTurn` always requests containment and refuses a backend without the capability. A restricted turn refuses before any worker starts when the host cannot establish the envelope, when a Claude subscription profile has no `CLAUDE_CODE_OAUTH_TOKEN` (a stored login is never copied into the envelope), or when a pi profile has no API key for an Anthropic Messages or OpenAI-compatible provider. Interactive, voice and handoff-summary turns are unchanged. Nothing dispatches autonomous work in production yet.

- 9d33857: Allow server-marked decisions blocking autonomous work from share or CLI intake
  to produce counted push notices below the ordinary priority cutoff. Preserve
  quiet hours, fixed batching and delivery receipts; ordinary decisions retain
  their existing score policy, and pushed blocking episodes do not join the digest.
- 0fff240: Add bounded T0/T1 triage using pinned Jev Choice, independent answer recovery,
  per-request budget admission and usage accounting, durable review escalation,
  and diversion telemetry. Production dispatch remains gated on the autonomous
  system proof. Missing pricing or usage cannot become a free paid operation.
- 90d83d8: Run every Claude turn inside the isolated worker and apply hosted PNG masks through the bounded server operation.
- d2436b8: Continue a conversation on another backend (#61). The locked model picker, a session row's overflow and the ⌘K palette open a review sheet that drafts a handoff summary with the source's own model (falling back to a draft from the last six messages), lets you edit it and pick references, and starts a new linked chat on the chosen backend. The source keeps its history, backend and accounting and shows a forward marker; the new chat opens with a handoff card linking back. Additive wire: `chat_message.handoff`, `handoff_prepare`/`handoff_prepare_cancel`/`handoff_status`, `handoff_draft`/`handoff_receipt`, message source `handoff` and `ChatSession.handoffFrom`. A repeated handoff key never creates a second session. `ModelPicker` gains an optional `lockedAction`.
- 33af7e2: Support external dictation providers through `createApp({ speechProvider })`,
  with explicit-selection mismatch errors, session validation and no silent
  fallback. Publish `runSpeechProviderContract` and `runAsrClientContract` with
  keyless transport harnesses, and document the matching public client registry
  and authoring types. Dictation interfaces remain experimental until 1.0;
  live conversation and permission authority retain their separate boundaries.
- b04f98b: Pause hygiene review with a durable Actions-limit retirement reason and let explicit Resume admit a fresh card under the shared hard cap. Retain confirmed operation receipts across retirement and recovery.
- 978031a: Add a deterministic human-started hygiene review backed by durable Actions, with pause/resume, confirmed CLI previews, persisted failure outcomes and check-only interrupted-write recovery. Extend the inbox contract with bounded handler input and hygiene effects. Existing generic cards display the new effect as unavailable until the separate hygiene surface is implemented.
- e632b50: Add explicit human-started hygiene finding refresh. Refresh replaces an obsolete
  Action with current CLI evidence and previews, retains a superseded receipt,
  and refuses old confirmations without changing Markdown or review position.
  The CLI supports read-only targeted `hygiene next --finding <id> --dry-run`.
- 533c0a7: Add the live-conversation host contract (#957). `@schlessera/brain-ui-sdk/server`
  exports the experimental `LiveConversationProvider` seam with runtime
  validation, and the protocol gains the additive, negotiated `conversation_*`
  frames and `tool_resolution`. `createApp({ conversationProvider })` registers a
  provider beside dictation: the host admits work only on a client's semantic
  commit, runs it through the ordinary backend with the voice posture
  (new `StartTurnRequest.posture: "voice"`: Claude selects `VOICE_ALLOWED_TOOLS`,
  pi refuses the turn), never
  publishes a result for a cancelled, withdrawn or replaced request, and keeps a
  once-only permission announcement ledger across epochs. Clients that declare
  `toolResolution` learn whether a permission request was granted, denied,
  expired with its turn, or unknown. Legacy and rev-3 clients see no change.
  No provider adapter ships.
- ae61e82: BREAKING: correct public `SearchResult.tags` to `string | null` and optional
  `RerankCandidate.tags` to `string | null`, matching existing untagged results.
  TypeScript clients and external rerankers must handle null (for local text,
  use `tags ?? ""`). CLI/MCP/HTTP values, reranker inputs, built-in provider
  requests and rankings stay unchanged. Correct the server's private list mirror
  to the existing nullable/string fields, without an invented created field.
- fdd31e7: Run hosted pi sessions, extensions and shell tools in isolated workers before any writer initializes. Permission and bridge requests use bounded protocol pipes; exact Markdown edits use the server-owned application route with existing approvals. Masks reuse the shared server-owned PNG operation with Pi’s existing filenames and result paths. Cancellation ends the process tree and preserves committed edit receipts.

  Breaking pre-1.0 migration approved by the isolated-writer ruling: shell writes now stay in scratch, while the brain is read-only. Session JSONL defaults to `~/.local/state/brain-kit/pi/<SHA-256 of canonical brain path>/sessions`; configured session and native agent directories must be outside the brain and its ancestors, without aliases. Move existing transcripts to an external directory to resume their unchanged ids/history. Unsupported worker hosts visibly refuse. Credential/egress containment and autonomous enablement remain separate work.

- 8d966cf: Transcribe retained recordings only after explicit upload consent through the server. Add optional saved-audio speech support, read-only capability/status discovery, durable account-owned receipts and tombstones, and at most three explicit retries for definitive transient provider failures. Deepgram supports saved containers; Web Speech remains unavailable. Retain local audio through failures and durable transcript review, coordinate tabs, and never upload automatically on reconnect or reload.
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
- ed9c94a: Installation migration (breaking): the knowledge graph and the index-derived
  voice vocabulary now read the brain index through core's supported
  `@schlessera/brain/queries` entry instead of the server's own SQL, and
  `@schlessera/brain` is a new **optional peer**. A host that serves the graph
  view or keyterm-capable dictation must now add `@schlessera/brain` (same
  lockstep version; `>=0.40.0 <1.0.0` is accepted) to its own dependencies.
  Without it the server still boots: the five `/api/graph/*` endpoints answer
  503 `graph_unavailable`/`core_unavailable`, keyterms degrade to an empty
  vocabulary while pronunciation overrides keep working, and every other
  feature is unaffected. The peer is resolved once per app and checked for
  package identity, version range and required operations; there is no SQL,
  PATH-CLI or subprocess fallback. Graph 500 bodies are now a sanitized
  `internal_error`, a locked index answers 503 `index_busy`, an index claiming
  the graph layout without its tables also refuses neighborhoods, and
  `writeCache` (including the post-sync rebuild) never persists a degraded
  vocabulary.
- 96ad470: Add the shared read-only bubblewrap worker launcher and refuse interactive,
  voice, autonomous and handoff-summary turns before runtime initialization when
  the actual host boundary probe fails. Native macOS and Windows hosts refuse.
  Expose the SDK's environment descriptors at the root export; the worker payload
  is internal transport, required only by the trusted bootstrap.

### Patch Changes

- d36cca7: Queue a message sent to a session whose turn has already streamed its result, instead of handing it to the backend's live `followUp()`. Between the result and the turn's end the backend has nothing left to deliver into, so the message was refused with `FOLLOWUP_FAILED` and lost; it now becomes the session's next turn.
- 7286b2f: Stop losing a follow-up sent while a resumed or queued turn is still starting. The host handed such a message to the backend's `followUp()` as soon as the turn was registered as running, before the turn had reached the backend, so the Claude backend refused it and the message was dropped with `FOLLOWUP_FAILED`. The host now injects a follow-up natively only once the turn has been handed to `startTurn`, and queues it as the session's next turn before that. A follow-up that the backend still refuses with its "no running turn" `BackendRequestError` is queued the same way instead of being discarded, and keeps the local exchanges its refused prompt carried.
- f341317: After a reload, the chat no longer shows the welcome screen while the next message would go into the previously selected conversation. Until that conversation's history arrives, Chat says "Restoring conversation", the composer keeps the draft and explains why sending waits, and no message can be sent into it from any surface. The history request is confirmed rather than fire-and-forget: it is asked for again on the next connection, and once on the session's next idle status, and a request nothing answers ends after 20 seconds in "Couldn't restore this conversation" with Retry and New chat, as does a load error. Retry only reads the history again; New chat starts a new conversation without the old session id. Nothing is sent automatically once the history arrives. The host logs one `session resume` line per `session_resume`, with the session id and its outcome (`loaded`, `error` or `unauthorized`).
- 2c3e5bd: The Daily briefing panel now shows the keyless `brain briefing` output from `GET /api/brain/briefing`, the selected root's existing briefing route, with loading, empty, failure and Retry states. The internal `POST /api/brain/whatsup` route is gone, and with it the repo-local script lookup at `private/whatsup.ts` and `scripts/whatsup.ts` and its forced `--gemini` flag: opening the briefing runs no script and no agent turn. Because the briefing cannot spend, the rail, palette, More sheet and welcome chip no longer print `spends` beside it.

  `SuggestionChips` now sets its chip gaps as longhands, so a chip whose reason comes and goes on a rerender no longer makes React report a conflicting `gap`/`rowGap` style.

- 1caadca: Add `@schlessera/brain-common`, an internal-only package with no compatibility promise. Its `./internal/env` entry holds the environment descriptor core and `./internal/frontmatter` holds the cache-free `parseFrontmatter`. The packages that carried byte-identical copies of these files now depend on it instead. Environment and frontmatter parsing behave exactly as before, and every public export is unchanged. module-finance, module-jobs, module-travel and ui-server no longer depend on `gray-matter` directly.
- 02fd0b9: `@schlessera/brain-ui-sdk/server` now exports the helpers both shipped backends use, so a third-party backend can give the host the same behavior and security posture without reaching into `/internal`. The new names, all `@experimental` until 1.0: the bridge-tool handlers (`handleAskUser`, `handleAskUserForm`, `handleAskUserList`, `handleAskUserRank`, `handleGetCurrentLocation`, `handleQueryActivity`, `handleRequestImageMask`, `handleShowBlock`, with `ImageMaskHandlerOptions` and `LocationHandlerOptions`) and `BRIDGE_TOOL_POSTURE`; the exec wrapper (`wrapCommand`, `validateExecWrapper`, `EXEC_WRAPPER_ENV`, `EXEC_KILLER_ENV`); the subprocess environment filter (`filterSubprocessEnv`, `parseSubprocessEnvExtra`, `SubprocessEnvAudience`); the lock keys (`BRAIN_LOCK_KEY`, `bashLockKey`); `describeRetry`, `resolveThinkingLevel`, `assertLoadedSdk`, `rtkRewriteCommand`; and the bundled `DEFAULT_CONFIRM_BASH_PATTERNS`, whose entries may still change between releases. Their behavior is unchanged. They are no longer exported from the unsupported `@schlessera/brain-ui-sdk/internal` entry; first-party code imports them from `/server`.
- 9f0df49: Gated dispatcher decisions that approve an exact change now offer `apply` and `dismiss`, the one-commit shape the Actions card renders, instead of `apply` and `cancel`. With two commits the card treated the answer as ambiguous and showed a bare "Resolved" instead of the exact "Approved · queued …" receipt. Choices without an approvable operation keep their explicit cancel. Autonomous dispatch stays disabled in `createApp`.
- ba7e6fe: Internal only: the repository's dispatch fixture host can stop staging compensation between removal and acknowledgement, so a crash there can be proven through the gated dispatcher. Nothing a consumer can configure or import changes, and no autonomous dispatch is enabled.
- edb97e1: Internal only: the repository's dispatch fixture host can supply its own clock, so crash, lease-recovery and restore tests can drive the gated production dispatcher through elapsed lease and backoff time. No configuration, environment variable or default enables autonomous dispatch, and nothing a consumer can import changes.
- 4229675: Add the production Queue dispatcher behind the autonomous enablement gate. It routes arrivals through T0/T1 triage, runs agent-tier work and validated follow-ups in the restricted autonomous envelope, turns an exact Markdown proposal into a durable decision, and lets a follow-up apply exactly the approved tool, input and target once; any other change escalates and writes nothing. `createApp` still enables no dispatcher: no configuration, environment variable or default activates autonomous work, the internal poke keeps reporting `dispatchEnabled: false`, and operation-bearing approvals keep failing closed.
- da41eb6: Reserve one Jev breaker probe after backoff so concurrent classification calls skip until it completes.
- 16f9a8d: Refresh offline Claude price estimates for current models and correct Opus 4.6 base rates.
- 1a943d8: Document completion fallback credential names and existing inherited/filtered
  environment transport families in package metadata and generated READMEs.
  Descriptor types, public exports, runtime reads and forwarding policies are unchanged.
- 56cf3e3: Retain completed-response usage when restricted autonomous turns escalate or yield. Settle successful checkpoints using observed spend and a conservative allowance for any uncertain request, while preserving whole reservations for crashes and missing receipts.
- 95752cc: Preserve full raw-file responses for ignored conditional and HEAD ranges across Bun's native HTTP server.
- 30b5c20: Give operational backup export the server's five-second SQLite busy timeout so a temporary database lock does not immediately fail the recovery command.
- b300bb3: Repair packaged documentation links to the integration contract's authoritative surface files. Runtime behavior is unchanged.
- b5c30c1: Clarify the repository-only triage evaluator script documentation: success requires every repetition and full requested coverage, while observed failures take precedence over unavailable evidence.
- Updated dependencies [45326b1]
- Updated dependencies [637d2c4]
- Updated dependencies [9a89d4a]
- Updated dependencies [b0815ec]
- Updated dependencies [daf4546]
- Updated dependencies [1caadca]
- Updated dependencies [02fd0b9]
- Updated dependencies [825cd04]
- Updated dependencies [543231e]
- Updated dependencies [5416a22]
- Updated dependencies [98baa4c]
- Updated dependencies [75e79b6]
- Updated dependencies [18d5dde]
- Updated dependencies [6f06be8]
- Updated dependencies [84b8e00]
- Updated dependencies [368c318]
- Updated dependencies [90d83d8]
- Updated dependencies [ef479fd]
- Updated dependencies [d2436b8]
- Updated dependencies [56cf3e3]
- Updated dependencies [33af7e2]
- Updated dependencies [b04f98b]
- Updated dependencies [978031a]
- Updated dependencies [e632b50]
- Updated dependencies [d89e175]
- Updated dependencies [533c0a7]
- Updated dependencies [b180a2f]
- Updated dependencies [8d966cf]
- Updated dependencies [2a7de32]
- Updated dependencies [83585eb]
- Updated dependencies [0e4290f]
- Updated dependencies [70275b9]
- Updated dependencies [7b4f62a]
- Updated dependencies [b05d556]
- Updated dependencies [96ad470]
  - @schlessera/brain-ui-sdk@0.41.0
  - @schlessera/brain-geo@0.41.0
  - @schlessera/brain-render-template@0.41.0
  - @schlessera/brain-common@0.41.0

## 0.40.0

### Minor Changes

- 0575b1b: Add `ask_user_list`, a bridge tool that asks the user to place up to 30 items on one shared scale of 2–8 options in a single card, for rating, triage and sorting. The result maps item ids to the chosen option, lists the skipped ids, and carries optional per-item notes. It ships as new `ask_user_list_request` / `ask_user_list_response` protocol frames, a kit `AskUserListCard` (inline chip grid, "set the rest to …" with undo, a Submit that states what it will send and never silently does nothing), and a transcript binding that replays the answered summary after a reload. Both backends expose it, and withhold it from turns that have no one to show a card to. `ask_user` is unchanged.
- dee9b10: BREAKING: `createApp`, `probeClaudeRuntime` and `BackendModule.probeRuntime` now return promises; migrate callers to `await`.

  Boot version probes now cancel at their five-second deadline with bounded cleanup.

- 1ffb27b: Add atomic autonomous spend and operation admission budgets with durable reservations, conservative recovery and frozen settlement.
- 6267d4f: Add explicit nonpersistent autonomous turns and synchronous escalation capture.
  Both backends preserve ordinary session behavior while headless attempts keep
  runtime identity and usage in Activity without saving interactive history. This
  supplies turn plumbing; autonomous dispatch remains gated on containment,
  budgets, admission and system verification.
- 0aaabdd: Enforce each backend's actual imported SDK copies against its owning manifest constraints and optional host minima. Direct factories accept `versionRequirements`; Claude holds constrained start/resume prompts until its selected executable probe and SDK handshake pass. Pi reports its primary SDK at boot without a separate executable identity. Preserve measured-pair warnings, provenance, numeric defaults and terminal frames.
- 0c0c9df: Add `ask_user_form` for conditional questions answered in one card, with shared scale and ranking controls, configurable depth/node/options limits, visible-answer validation and history replay. Keep the existing ask tools available.
- 4656bfe: Persist escalation checkpoints, Actions and blocked work atomically. Resolve stored v1 decisions exactly once without inference, with authenticated WebSocket handling, deterministic snooze, the 60-decision cap, bounded retries and recoverable staging compensation. Exact-operation approval stays fail-closed until the autonomous engine supplies current server authority.
- cac8d11: Stream durable Queue and Actions on the authenticated WebSocket with per-subscription snapshots, foreign-write deltas, lossless bounded chunks, and principal revocation checks.
- f19da8b: Add authenticated `brain queue add` intake with explicit replay keys and scoped
  principal-cookie transport. Shares now create durable untrusted triage work,
  deduplicate normalized content, preserve server-owned provenance, and reconcile
  failed staging/database writes. Queueing does not file content or enable
  autonomous execution.
- b333db6: Add internal durable Queue and Action storage with guarded atomic transitions,
  immutable provenance, append-only checkpoints, cursor replay, lazy projection
  compaction and recoverable budget, suppression and scheduler records.
- c1a1595: Render recoverable failed-turn cards with reviewed diagnostics, subscription auth instructions, and a latest-turn Retry that retains original inputs and checks delivery after reconnect.
- 95865d1: Add optional host SDK/runtime/content-CLI minima, strict shared SemVer constraint composition, descriptor report verification, and explicit content-CLI rechecks before invocation. Preserve package bounds, default unknown-CLI warnings, and existing runtime report meanings.
- 48c87e1: Reserve interactive capacity while limiting autonomous operations to two by
  default. Shared locks prioritize interactive waiters and cooperatively yield
  long autonomous holders after a configurable 20-second wait. Yield checkpoints
  before abort, drains writers before recovering work, retains completed-call
  receipts and incurred costs, and bounds repeated interruption with a single
  dead-letter Action. Production autonomous dispatch remains disabled.
- 60d9690: The host keeps locally answered commands as part of the session (#582). A `local_exchange` frame, or a draft conversation's `localExchanges` on its first `chat_message`, is stored in a new `local_exchanges` table (migration `018_local_exchanges.sql`) and answered with `local_exchange_result`. The next prompt handed to the backend in that session (a new turn, a queued follow-up or an injected one) carries each pending exchange's `context` in a `<local-answer>` block after the user's text, once. `WsHost.prepareHistory` strips that block from the prompt that carried it, joins sources and blocks as before, and replays the exchange in front of it (or at the end when no prompt has carried it yet). A session without exchanges replays exactly as before. `SessionCatalog` gains optional `recordLocalExchange`, `takePendingLocalExchanges` and `loadLocalExchanges`.
- 4503591: Add schema-driven module Settings with per-module JSON overrides, validated revision-guarded saves, explicit source-preserving migrations and separate lifecycle/actions. Jobs exposes its complete scoring format, adapter choices and execution settings, preserving legacy scoring representation during migration and edits.
- a01c389: Add per-message reasoning effort with saved profile defaults for Claude and Pi.
  Claude defaults to Opus 5.5 at medium; each resumed turn re-reads its default,
  unsupported levels resolve downward, and retries retain the original override.
  Expose supported levels and honest requested/confirmed effort metadata. The
  existing model chip opens a model/effort picker; overrides clear on correlated
  start or queue acceptance and remain with refused drafts. Older hosts retain
  their existing send behavior.
- bcdd3d4: Ship `brain-ui-inbox export/restore` for complete operational database and share-staging backups. Empty-target restoration preserves Activity spend, principal identities, decisions and completion receipts, then atomically reconciles lost workers before opening dispatch. Interrupted restores resume from the same checksummed artifact; the documented host recovery-point objective is 24 hours.
- 35fb78d: Add ask_user_rank: one list ordered by handle drag, taps or keyboard, with explicit kept-order results, optional top-N cutoff, and answered transcript replay.
- 10235a5: Breaking change before 1.0: keep cron and other activity rollups unclassified when the root span has no valid recorded billing mode. Server credentials no longer supply a billing guess: billing mode, effective cost and its estimate flag stay unknown, while available list-price accounting remains visible. Explicit subscription/API billing and frozen historical costs retain their existing behavior.

  Consumers that previously relied on environment-derived cron billing must treat missing recorded billing as unknown. Available list-price cost remains a reference rather than an effective spend estimate; no historical backfill is performed.

- a270c46: Add the Queue recovery lifecycle and protected local HTTP poke with atomically rotated runtime tokens; production autonomous dispatch remains gated.
- 49bc6b2: Pre-1.0 breaking tightening: nonempty `confirmBashPatterns` / `BRAIN_UI_CONFIRM_BASH`
  lists with no valid regex now fail backend initialization instead of silently
  disabling confirmation. Repair the reported invalid entries, or explicitly set
  `[]` to disable confirmation. Missing configuration still uses defaults; mixed
  lists keep valid patterns and effects while reporting invalid entries. Malformed
  JSON and structurally unusable environment values retain their existing fallback.
- 878e6cf: Record `brain stats` over time (#581). `brain maintain` gains a `stats` step, run after the index and audit, that keeps the day's figures as one line of `.stats-history.jsonl` at the brain root: the counts, the health figures and the size totals, one snapshot per UTC day (a second run the same day replaces it), every day for 90 days and then one per week. The file is committed with the brain, so `brain index --force` and a fresh clone keep it; nothing indexes, validates or audits it. `brain stats --record` records on demand, and `brain stats --history [--since YYYY-MM-DD] [--json]` reads the snapshots back oldest first, one array per field, with `null` where a snapshot has no figure. `brain stats --json` is unchanged.

  `GET /api/brain/stats/history` passes the history through, and the PWA's /stats answer draws trend charts for documents, orphans, stale documents, embedding coverage and the broken-link rate once two snapshots exist, and nothing with fewer.

- e977423: **Breaking:** `brain sync` with no verb now prints one JSON result in machine mode (`--json`, or stdout not a TTY), where it used to print its text report whatever the output mode (#290). The result is `{ run, agent }`: `run` is the envelope `brain sync run --json` prints, report included, and `agent` says whether the `/sync` agent was invoked — `{ invoked: false, reason: "not-needed" | "no-runner" }`, or `{ invoked: true, runner, outcome, runtime, text, error? }`, where `runtime` is what that run reported about itself (`{ name, version }`, `version` null when it gave none) and null when it reported nothing. The built-in `claude` runner reports the Claude Code version from the session's `init` event; nothing is ever probed. Human mode (`--human`, or a terminal) is unchanged, and so are the exit codes and when the agent is called. A machine-mode agent failure prints the result as well as its error, and still exits `2`. Migration: a caller that read bare `brain sync` stdout as text passes `--human`, or reads `run.report` and `agent.text` from the result.

  `AgentRunner.run` and `runStreaming` accept an optional `onRuntime` callback, which a runner calls with what executed the run (experimental seam; runners that do not call it keep working).

  The server's sync paths ask for the result and record it on their own run's root span with the attributes chat's `runtime_observed` writes (`brain.runtime.name`/`version`), plus `brain.sync.agent`: the in-process scheduler now writes a root span for each of its runs, and the container cron wrapper reads the result of the base `sync` job only — the crontab line becomes `sh -c 'brain sync --json && brain index >&2'`, and the log still gets the readable report. `/api/status` adds `runtime.sync`: the latest sync run's own invocation state and runtime, and the last run that observed a version, with its run id and times. The UI's manual sync passes `--human`.

- 3f0870d: Attach validated GPX, KML and supported GeoJSON originals in chat, preserving incoming names and MIME separately from detected staged names. Keep server-derived file evidence on queued turns and replay. Draw static track blocks with complete metrics, waypoint evidence, explicit unknown and partial values, separate gaps and original references; resolve assets before PNG/PDF export. Generic share intake remains compatible.

### Patch Changes

- a408a0f: Restore the documented four-decimal list and effective cost sums in activity rollup responses for day, job and session groups. Round only after aggregation; stored costs, run detail and runtime stats retain their original precision.
- 96b2339: Define the supported backend permission toolkit and record its signatures and reachable types. Permission behavior and runtime policy values are unchanged.

  Breaking before 1.0: SDK `/server` no longer exports `DEFAULT_CONFIRM_BASH_PATTERNS`, `ARCHIVING_UPDATE_REASON`, `archivesDocument`, `bashCommand`, `SubprocessEnvAudience`, `SUBPROCESS_ENV`, `filterSubprocessEnv` or `parseSubprocessEnvExtra`. Claude's root no longer exports `DEFAULT_CONFIRM_BASH_PATTERNS` or `VOICE_ALLOWED_TOOLS`; pi's root no longer exports `DEFAULT_PI_ALLOWED_TOOLS` or `TOOL_RISK`. First-party consumers use the owning package's explicit `/internal` entry at the same lockstep version; those paths have no compatibility guarantee. External authors use the documented `/server` permission operations and configurable policy formats. Subscription-auth helpers remain public protocol API.

- 9c830e4: Frontmatter parsing no longer goes through gray-matter's process-wide cache. Two byte-identical documents parsed in one process now get independent data, so changing one can no longer change what is read for the other. Broken frontmatter is reported as invalid on every parse, not only the first; before, a second parse of the same bytes in a long-lived process read as an empty success. The cache also kept every distinct document string in memory for the life of the process, and that is gone. Frontmatter semantics and formatting are unchanged.
- 95ed68f: Preserve live turn failure classification, status and authentication actions when replaying recorded session history.
- a22b04d: Keep Inbox staging and budget reservations intact until the originating backend
  has finished unwinding. Recover killed attempts conservatively without leaving
  cleanup or expired Queue leases permanently blocked.
- 67c7403: Add the shared geo library with explicit GPX recovery and unit-bearing track summaries, normalized-track recovery and directional proximity measurements while retaining strict travel parsing and measurements.

  Add configured Nominatim geocoding with qualified candidates, explicit service failures, disk cache/source age and shared operator admission across CLI/server processes.

  Add configured prepared-dataset routing and explicit eligible FOSSGIS fallback, with honest source/transfer/cache metadata and nullable provider estimates.

  Add bounded Overpass POI queries near points or along retained track sections, mapped opening-hours unknowns, ordered fallback and persistent admission refusal handling.

  Share the existing SDK coastline/land/road geometry through geo, keeping compatibility exports/result-or-empty behavior while adding canonical configuration, cached layer sources and shared admission.

  Route SDK reverse geocoding through the shared client while retaining its nullable address result. Public Nominatim now requires explicit informed eligibility; the location tool keeps raw coordinates when eligibility is absent. Both first-party backends expose the opt-in setting.

  Add canonical geo configuration to brain config and the UI server adapter, preserving legacy endpoint/privacy switches and keeping disposable response caches separate from permanent geometry caches and global operator admission.

  Add deterministic vector static PNG maps with bundled fonts, preserved track gaps, numbered stops, complete legends and source/attribution evidence. Wide or unavailable backgrounds yield plain maps; unsupported projection, glyphs or image budgets retain complete text without changing source geometry.

  Add brain geo geocode, route, poi, track and map with one-document JSON contracts and qualified human output. Commands share canonical service configuration and cache/admission, retain original track evidence and protect local map writes through brain/scratch containment.

- 976c791: Reject malformed object-only HTTP request bodies before authentication field access, passkey updates or capture CLI dispatch.
- 6280c38: Register interactive requests before emitting their cards and waiting status, so refused duplicate ids leave the original request intact.
- 4c1a424: Add an opt-in visible-destination policy for PNG/PDF exports and enable it
  server-side for all app render requests. Accepted links keep canonical
  navigation with a validated visible host or mail address; refused links and
  unavailable repo paths stay inert. Raw/full/bare HTML, SVG targets, shadow
  content and embedded documents cannot bypass it. Chrome checks final disclosure,
  and the renderer lazily loads PDF.js to check each finished PDF annotation's own
  complete destination and print legibility,
  and refuses an export that still conceals or crops a destination. CLI defaults,
  classification rules and render isolation stay unchanged. UI-kit link imports
  re-export the same pure classifier from the template's dependency-safe leaf.
- Updated dependencies [0575b1b]
- Updated dependencies [dee9b10]
- Updated dependencies [6267d4f]
- Updated dependencies [96b2339]
- Updated dependencies [f0b84c0]
- Updated dependencies [0aaabdd]
- Updated dependencies [c849bf2]
- Updated dependencies [0c0c9df]
- Updated dependencies [cbc683a]
- Updated dependencies [f19da8b]
- Updated dependencies [c1a1595]
- Updated dependencies [95865d1]
- Updated dependencies [48c87e1]
- Updated dependencies [60d9690]
- Updated dependencies [4503591]
- Updated dependencies [a01c389]
- Updated dependencies [35fb78d]
- Updated dependencies [49bc6b2]
- Updated dependencies [cf6fee6]
- Updated dependencies [67c7403]
- Updated dependencies [d9e64c9]
- Updated dependencies [3f0870d]
- Updated dependencies [efafbb3]
- Updated dependencies [4c1a424]
  - @schlessera/brain-ui-sdk@0.40.0
  - @schlessera/brain-geo@0.40.0
  - @schlessera/brain-render-template@0.40.0

## 0.39.0

### Minor Changes

- e5d3cc0: The host keeps the `source` a client sends on `chat_message` and joins it back onto the user messages a backend replays, on `session_resume` and on the snapshot sent to a reconnecting client, whether or not a classifier is configured (#549). Sources live in a new `message_sources` table (migration `017_message_sources.sql`), keyed by session, a hash of the message's exact text, and its ordinal among identical texts. A message is recorded when its text is handed to the backend, so a message that is queued and then dropped is never counted. `SessionCatalog` gains optional `recordMessageSource` and `attachMessageSources` (a catalog without them replays every message as typed), and `WsHost.prepareHistory` joins sources and then classified blocks; `WsHost.attachMessageBlocks` is unchanged.
- 4f43158: Show client and server releases and application revisions in stats, including mismatched and unavailable identities.

### Patch Changes

- ba23fcc: Search can order results by relevance judgment. A new `Reranker` seam (`defineReranker`, `RerankCandidate`, `Ranked`, and `runRerankerContract` in `@schlessera/brain/testing`) has one built-in, `jev`: one TypeSafe System One Choice over the candidates per search, with each candidate's title, type, tags, summary, matched excerpt and lifecycle fields (status, relevance, updated) as evidence. It is the default rerank mode when `TYPESAFE_API_KEY` is set; without the key, search keeps the `heuristic` ordering. Measured with `brain eval` on a 1,133-document brain, hybrid hit@1 went from 0.407 (heuristic) and 0.556 (none) to 0.741 on 27 hand-written queries.

  `rerank` accepts `none | heuristic | jev` on `brain search`, `brain eval`, the MCP `brain_search` tool and `BRAIN_RERANK_MODE`. `heuristic` and `none` keep their meaning. The MCP input's default of `heuristic` is gone: an omitted `rerank` now follows the brain's `reranker.provider`. `jev` does not apply the lifecycle multipliers after its order. Applied there, they undid most of its gain.

  A new `reranker` config block sets `provider`, `model` (pinned to `jev-1.13.0`), `apiKeyEnv`, `exclude` (paths never sent, which keep their retrieval rank), `timeoutMs`, `depth` and an opt-in `skipMargin`. A reranker that fails, times out, or returns anything but a permutation leaves the retrieval order and says so in `warnings`. `brain search --rerank-dry-run` prints the outbound request and sends nothing. `brain eval` records `meta.reranker` and refuses a `--rerank jev` it cannot run. `brain doctor` gains a `reranker` check. `TYPESAFE_API_KEY` is forwarded to brain subprocesses and cron jobs.

  The helpers a search fanning out over several sources needs to rerank the union are exported: `partitionForRerank`, `mergeWithheld`, `assertPermutation`, `buildPathMatcher`, `candidateKey`, `selectReranker` and `rerankSetup`.

- 0c19962: `BrainClient.sync()` still runs bare `brain sync`, which now runs `brain sync run` and starts the agent only for what needs judgment. A sync that stops for judgment without an agent (exit 3) rejects with its report as the message.
- Updated dependencies [f5a8f81]
- Updated dependencies [ba23fcc]
- Updated dependencies [cf94a81]
- Updated dependencies [e5d3cc0]
- Updated dependencies [b8c355d]
- Updated dependencies [9342cd2]
  - @schlessera/brain-ui-sdk@0.39.0
  - @schlessera/brain-render-template@0.39.0

## 0.38.0

### Minor Changes

- 0230c6c: The file viewer previews PDFs, audio and video inline instead of offering only a download. A PDF is drawn by pdf.js, one page per canvas down the panel, and tapping a page opens it in the zoom viewer. MP3 and WAV play in a native `<audio>` element, and MP4 and WebM in an inline `<video>`. A PDF, audio or video file the browser cannot open, or a PDF page it cannot draw, falls back to the "Preview not available" card, which any other binary still gets. The binary viewer picks its previewer from a table keyed by MIME type.

  New config field `pdfWorkerUrl`: the URL of pdf.js's worker script, `pdfjs-dist/legacy/build/pdf.worker.min.mjs`, imported by the shell (with Vite, `?url`). Without it, or when it does not start a worker of the bundled pdf.js version, PDFs are parsed on the main thread. `@schlessera/brain-ui-react` now depends on `pdfjs-dist`.

  The raw file route (`/api/files/content?raw=1`) answers a single byte range on a GET with `206 Partial Content`, and a range past the end with `416`. Every raw file response carries `Accept-Ranges: bytes`. iOS Safari plays video and audio only from a server that does this. `/api/files/content` now reports `.pdf`, `.mp3`, `.wav`, `.mp4` and `.webm` files as `binary` whatever their bytes: an uncompressed PDF is plain ASCII, and used to come back as `text`, with its source as the content.

- 0b4f955: The generated crontab gains a weekly base job, `hygiene` (Mondays 06:00). It runs `brain hygiene reconcile` through the same wrapper and `cron_runs` recording as `sync`, `validate` and `maintain`, so the content-hygiene log's backlog and last-run date keep moving without anyone running the skill. It edits no content. Set `BRAIN_UI_CRON_HYGIENE=off` to leave it out.
- 564d7a1: A cron `sync` run whose `brain sync` exits non-zero is now recorded as an error in the run history and the job log, instead of as a success. `BrainClient.sync()` throws on a failed sync, like the client's other commands, and on success returns `{ message }` holding what `brain sync` printed. The `success`, `commits` and `conflicts` fields are gone: `brain sync` prints the agent's text, so nothing could fill them.
- d350daa: Transient output now has a place inside the brain: the scratch area, `.brain/scratch/`. `brain render --scratch` and `brain image --scratch` write there, under a name unique to each run, and so does `brain render -` without `--out`. The chat UI can open anything written there, it is never committed, indexed or exported, and it is pruned after 7 days or past 1 GB (after each of these writes, by `brain maintain`, hourly by the chat server, and by the new `brain scratch clean|prune`). Nothing writes there until git excludes the directory itself (`brain doctor --fix` adds the line, new brains have it from the template, and outside a git repository the line is required all the same, read by git), nothing is written to or pruned from a `.brain` or `.brain/scratch` that is a symlink, and every write goes to a temporary sibling renamed onto its name, so it never writes through a planted link. That covers every one of brain's own transient writers, wherever it is pointed: `brain render --out`, `brain image --out`, `brain okf export --out`, and a mask requested beside a draft in scratch, which now prunes like the others.

  Behaviour change: `brain render --out`, `brain image --out` and `brain okf export` never write through a symlink any more: a target whose entry is a link is refused, and every write goes to a temporary sibling renamed onto the name. `brain render` and `brain image` no longer accept paths under the system temp directory. A file there could not be opened from the UI. Use `--scratch` instead. `resolveWritable` now returns the path or `null`.

  `brain scratch clean|prune --json` reports `failed: [{ path, reason }]` (additive) for files the OS would not remove, and exits 2 when there are any; `brain maintain` reports its scratch step as failed the same way. A replaced output file keeps its mode. `BrainUiApp.close()` now returns a promise that resolves once the scratch prune pass in flight, if any, has been killed and has exited; await it before tearing down.

### Patch Changes

- 4224247: Source comments, the `BRAIN_UI_CHROME_NO_SANDBOX` description, and the `generate-pdf` and `image-gen` skills no longer describe one particular deployment. They say what a deployment may or may not have instead.
- Updated dependencies [8c1daaa]
- Updated dependencies [aec3dd8]
- Updated dependencies [a9094fb]
- Updated dependencies [1c30db2]
- Updated dependencies [1d29fcd]
- Updated dependencies [94fd8c9]
- Updated dependencies [70a5502]
- Updated dependencies [2d985ba]
- Updated dependencies [d350daa]
- Updated dependencies [e4b5251]
- Updated dependencies [4224247]
  - @schlessera/brain-ui-sdk@0.38.0
  - @schlessera/brain-render-template@0.38.0

## 0.37.0

### Minor Changes

- 7fe9bc0: An approval decision records the channel it was made on. `tool_approval` and
  `tool_denial` gain an optional `channel` (`card` | `voice`), stored on the
  `approval_decision` activity event; the host refuses a voice-attributed grant
  and leaves the request pending; the web client's approval cards send `card`;
  and a resolved approval in Actions reads as the decision and its channel
  ("Denied by voice").
- 5f7dbb5: `CLAUDE_CODE_PATH` no longer defaults to `/usr/local/bin/claude`. Unset, a chat turn runs the Agent SDK's built-in Claude Code binary, so the lockfile decides the version. A host that relied on the old default without setting the variable now runs the SDK's binary. That version may differ from the one the host had installed; set `CLAUDE_CODE_PATH` to keep the old binary.

  The core Claude runner behind `brain sync` resolves its binary the way chat does: `CLAUDE_CODE_PATH` first, then the Agent SDK's built-in binary when the SDK is installed next to `@schlessera/brain` (a new optional peer dependency), then `claude` on `PATH`. It no longer needs a separate `claude` install. The server still keeps `CLAUDE_CODE_PATH` to itself. A brain repo that runs `brain sync` on a host without `claude` needs the SDK installed alongside `@schlessera/brain`.

- 6ae12e7: A destructive-command approval card now says what the command will do.

  - Added: each default confirm pattern carries an `effect` phrase ("delete a directory and everything inside it"). A `command` approval's reason is that phrase, and both approval cards show it.
  - Changed: `DEFAULT_CONFIRM_BASH_PATTERNS` entries are `{ pattern, effect }`. `confirmBashPatterns` and `compileConfirmPatterns` accept that form or a bare regex source; a bare source keeps the old generic sentence.
  - Changed: `BRAIN_UI_CONFIRM_BASH` accepts the object form too. A non-empty list with no entry of a usable shape now means the defaults rather than "no confirmation". A list whose patterns are all invalid regexes still compiles to none (#251).

- 5099196: The built-in Claude profile now defaults to `claude-opus-5-5` (Claude Opus 5.5)
  when `BRAIN_UI_CLAUDE_DEFAULT_MODEL` is unset; it was `claude-sonnet-4-6`.
  Setting the variable still overrides it. The default is now written once, so
  the documented default and the one a deployment actually gets cannot drift
  apart again. Opus 5.5 is priced at $4 / $20 per million input / output tokens
  in the current litellm catalog; offline, before the catalog has been fetched,
  its runs count as unpriced rather than as $0.
- ecc93b9: A turn can declare `enforceAllowedTools`, and a tool its allowlist leaves out
  is then no longer re-admitted without a decision.

  Several things used to re-admit it, which is the point rather than the number.
  The Claude backend's input-rewrite hooks answered `permissionDecision: "allow"`
  so their `updatedInput` would apply, which makes the runtime skip `canUseTool`
  entirely — an rtk-rewritten shell command ran in a turn whose allowlist had no
  `Bash` in it, with no card and no record. The ws host answered from its
  remembered "always allow" grants before any card existed, so a grant given
  under a wide posture was honoured under a narrow one. And the runtime admits
  some calls on its own before the callback is reached at all — by the shape of a
  shell command, by the tool being a built-in, or because a hook declared in the
  project settings said so.

  Under the declaration the rewrites still rewrite — `updatedInput` applies
  without a decision attached, so the rewrite was never what the grant was for —
  a PreToolUse hook answers "ask" for every off-list tool, which overrides the
  runtime's own auto-approval, and the host neither answers from nor adds to its
  grant store for a tool outside the turn's allowlist. Backends mark such
  requests `outsideEnforcedAllowlist` so the host does not have to guess, and it
  records both halves of the refusal — a grant it declines to apply, and an
  "always allow" it declines to keep. A turn
  that declares nothing is unchanged, and existing grants keep working on the
  postures that can honour them.

- d33492e: The server now knows which Claude Code ran.

  - **At boot**, `createApp()` probes the binary a turn would spawn: the one the Agent SDK selects, run through the exec wrapper with a turn's environment. It refuses to start when that binary is missing or will not answer `--version`, instead of failing the first turn. It warns, naming both pairs, when the runtime is not the Claude Code / Agent SDK pair the backend was measured against (`MEASURED_RUNTIME`).
  - **Per turn**, each run's root span records the Claude Code version that ran and the SDK version. It also records the credential the CLI selected and the billing mode that credential implies. That mode is checked against the profile's policy: a profile without its own credential requires the subscription, and a run that contradicts it is flagged, with a WARN log.
  - **Auth failures** (`authentication_failed`, `oauth_org_not_allowed`, `account_on_hold`, `billing_error`, and a turn the subscription check refused) are recorded as their own failure class.
  - **Model discovery** now reports a refused credential as an auth failure instead of returning an empty roster.
  - **`/api/status`** (behind the auth guard) gains `runtime`: what boot found, what the last turn ran on, and the last auth failure.

  `BackendActivityEvent` gains `runtime_observed` and `auth_failure`. `BackendModule` gains the optional `probeRuntime`.

  **Host impact:** a host whose `CLAUDE_CODE_PATH` (default `/usr/local/bin/claude`) names no working binary now fails at boot rather than on the first turn.

- 54eea05: `BRAIN_UI_EXEC_WRAPPER`: an absolute path to an executable that agent and brain
  CLI subprocesses are launched through, as `<wrapper> <program> <args…>`. It lets
  a host run those children as another user without the packages knowing how. The
  wrapper is an argv[0], never a command line — no shell parses it, so a value
  full of metacharacters is a filename rather than a command. A wrapped child
  leads its own process group and an abort signals the group, because a uid drop
  otherwise makes `kill(2)` fail with EPERM and leaves an aborted turn running.

  Every brain CLI launch is covered too, not only the agent's tool spawns — and
  scheduled cron jobs with them: the CLI imports the repository's
  `brain.config.ts`, so a search executes repository code exactly as a tool call
  does. When a wrapper is configured the program is resolved to an absolute path,
  because a wrapper execs its target directly and because `PATH` must not get to
  choose which `bash` runs.

  `BRAIN_UI_EXEC_KILLER` is the companion seam. `kill(2)` matches uids and group
  membership grants no exception, so once a wrapper has dropped privileges the
  server can signal nothing at all; a host that drops uid supplies an authorised
  helper, invoked as `<killer> <pgid> <TERM|KILL|INT>`. With neither configured,
  and with a wrapper that has not changed uid, the group signal is used directly.
  A cancellation that fails entirely is reported rather than swallowed.

  Unset — which is every existing deployment — every spawn is exactly what it was.

- 1de4d6c: A turn can declare `noGrantSurface`, and a permission request it cannot put to
  anyone is then denied instead of parked. `enforceAllowedTools` removed the ways
  a tool got admitted without a decision; what it left was the decision itself —
  an off-posture tool raises an approval card, and in a turn nobody is looking at
  (a spoken one, an unattended one) that is a card nobody can answer, held until
  the turn budget expires.

  Under the declaration both backends refuse the request where it is raised, with
  a message that names the tool and is written to be read aloud, and report it on
  the activity side channel so the record shows a denied span rather than a call
  that errored. Both request kinds are covered, including the confirm-pattern
  `command` request a destructive shell command raises for an allowlisted `Bash`
  — on the Claude backend that one never reaches `canUseTool` at all. The mask
  editor, which opens a window and then blocks on a region someone has to paint,
  is withheld from such a turn rather than offered and blocked on.

  The `ask` the Claude backend's enforcement hook answers is unchanged: it is
  what beats the runtime's own shortcuts, and this changes the decision it
  forces, not the ask. A turn that declares nothing is unchanged, and so is one
  that declares only `enforceAllowedTools`.

- 4d409c0: A run's effective cost is now priced by the route its inference actually took,
  not by model id alone. The two pricing catalogs carry some of the same ids at
  different rates — OpenRouter resells models their vendors also sell directly —
  so a run that went straight to the vendor was being priced at OpenRouter's
  resale rate whenever both catalogs listed its model. On
  `deepseek/deepseek-chat`, live today, that overstates output cost by 2.1x.

  Backends now classify a profile's route (`classifyRoute`, beside
  `classifyBilling`); it is resolved once at run start, rides the root span like
  the billing mode, and selects the catalog inside the rollup. Nothing became
  async: `resolve()` is still synchronous and still never touches the network.

  Coverage does not narrow. A run whose route is unknown — everything recorded
  before this change, or a profile behind a proxy no backend recognises — prices
  exactly as it did before rather than going unpriced. A rate borrowed from the
  catalog a run did not go through still prices the run, flagged as an estimate.
  Unknown cost remains unknown and never renders as `$0`.

- 146d5a9: `GET /api/activity/stats?days=N` — the runtime half of a stats page. It
  reports what the server's own database holds: lifetime session, turn and cost
  figures from the session catalog; a windowed run, token and cost summary from
  the activity rollups, labelled with the days it actually covers, where detail
  pruning starts and how many runs in the window are already rollup-only; the
  averages a caller would otherwise recompute; and the database's size.

  Each cost sum stays a sum of known values carrying **its own** excluded count,
  because the two columns are independently nullable: `costUsd` excludes
  `unpricedListCostRuns`, `effectiveCostUsd` excludes `unpricedRuns`, and a
  subscription-billed run with no backend-reported cost lands in the first and
  not the second. An average is `null` rather than `0` whenever its own sum is
  incomplete or its denominator is zero, and no clock-derived denominator is
  invented from a timestamp that lies in the future. `GET /api/brain/stats` is
  unchanged and stays the corpus channel. The shape is `ActivityRuntimeStats` in
  `@schlessera/brain-ui-sdk/protocol`.

- 09d9f4e: The Claude subscription token is minted off the host and rotated by redeploy. The procedure is in `docs/hosting/README.md`, "Claude subscription login". The server's side of it:

  - `BRAIN_UI_CLAUDE_TOKEN_MINTED_AT` records the date the token was minted. It is server-only and set next to the token. From 30 days before the one-year expiry, the server logs a WARN at boot and at most once a day. A token without the date gets one WARN at boot saying the server cannot warn. A date the server cannot read refuses the boot.
  - `/api/status` gains a `subscription` object: `tokenSet` (never the token itself), `mintedAt`, `expiresAt`, and `lastProvenAt` / `provenBy`. The last proof is either the latest successful turn on the subscription, read from the activity store, or a successful model-discovery call with the token. The object also carries `lastAuthFailure` with an `action`.
  - Every auth failure on the subscription logs one WARN with the instruction for it. `relogin` covers a rejected token or a 401 from model discovery. `check_account` covers `oauth_org_not_allowed`, `account_on_hold` and `billing_error`, which a new token will not fix. `check_config` covers `subscription_required`, a turn the backend refused before sending it. `runtime.lastAuthFailure` carries the same `action`. A failure on a profile with its own credential gets no action, and its WARN points at that profile. Credential-shaped text in a runtime message is redacted.
  - `@schlessera/brain-ui-sdk` exports `subscriptionAuthAction`, `SUBSCRIPTION_AUTH_INSTRUCTIONS` and `SUBSCRIPTION_RELOGIN_PROCEDURE`. `BackendModelSourceState` gains `subscriptionProvenAt` and `subscriptionRefused`.
  - The server README's `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` rows now say what those variables do.

- f489482: An approval card no longer offers "Always allow" for a grant the host will not
  keep. `tool_approval_request` gains an optional `rememberable: false`, sent for
  a request outside the turn's enforced allowlist (or by a host with no grant
  store) and again when the card is re-delivered on reconnect; both approval surfaces hide the button for it, and
  the Actions receipt no longer prints "Always allowed" for a decision that was
  not remembered.
- 3e2010c: `ServerConfig.agent` no longer carries `ambientBilling`. Nothing read it after #253, when turns started clearing the API key. Cron rollups still classify billing exactly as before; #293 decides what replaces that rule.
- 1bf00b8: The classification pass now records what the classifier was confident about,
  per question, so the swap thresholds can be moved on a distribution instead of
  on a guess.

  An answered pass writes one row per answered question to a new
  `classification_confidence` table (migration 016, additive): the candidate it
  was asked about, its kind, the question, the answer, its confidence, the line
  that confidence had to clear, and whether the candidate ended up drawn as a
  block or left as markdown. One pass's rows share a `pass_id`, so
  `(pass_id, candidate_id)` names one candidate and a question can be read
  conditioned on another answer about the same candidate — which some of them must be, since the catalogue asks
  `criteria_first` of every table including the ones the shape answer calls
  `data`.
  The write happens after the classifier call has resolved, so it takes none of
  the call's 2 s budget, and a write that fails is a log line rather than a block
  the reader does not get. Rows age out after 30 days.

  `confidenceDistribution` (exported from `@schlessera/brain-ui-server`) reads it
  back bucketed per candidate kind and question. `observeClassification`,
  `thresholdOf`, `ClassificationQuestions` and `AskedQuestion` are new in
  `@schlessera/brain-ui-sdk/server`.

  Every catalogue question now declares the line its answer has to clear, next to
  the question itself, and the transforms compare against the line of the
  question that was actually asked. A recorded confidence and the line it was
  gated by therefore cannot drift apart — including for a question whose id is
  generated per row, which a lookup keyed by question name could not cover at
  all. `ClassificationRequest.questions` is the same set with the lines stripped:
  where the surface acts on a probability is not something the classifier is
  asked.

  No threshold changed, and nothing leaves the machine.

### Patch Changes

- 9d79a7a: A refused "always allow" now leaves a record. The host already logged a
  remembered grant it declined to apply to a turn whose enforced allowlist left
  the tool out; the other direction — the user pressing "Always allow" on such a
  card and the host declining to keep it — was silent, which is the half somebody
  actually notices, because they pressed the button. It is logged with the tool
  and the reason, including for a per-use `command` confirmation, where an
  `always` arriving on the wire also says a client sent an option its own UI does
  not offer. The decisions themselves are unchanged: the call the user approved
  still runs, and nothing new is remembered.
- 39c1c02: The generated crontab refuses a module cron job whose name the cron runner
  trusts to run outside the exec wrapper (today only `digest`, the server's own
  job). Module jobs are already named `<module>-<entry>`, so none could carry
  that name; this keeps it true if the naming ever changes, using the same set
  the runner checks.
- 18eba2a: `GET /api/activity/rollups` now floors its `days` parameter at one whole day,
  as `/api/activity/stats` already did. A negative `days` used to push the window
  start into the future and answer an empty rollup; it now covers the last day.
  Fractions truncate to whole days. The default (7) and ceiling (90) are
  unchanged.
- 002c0cc: The sync and briefing panels no longer spin forever on a stream that ends
  without a `done` frame. `POST /api/brain/whatsup` now ends on a failed `done`
  frame carrying the error when anything throws before its last send, such as a
  spawn that cannot start (`POST /api/brain/sync` already did). On the client,
  `StreamingPanel` and `WhatsupPanel` treat a stream that closes without `done`
  as failed: they keep the output that arrived, say the connection closed before
  the job reported a result, and offer Close instead of Cancel.
- 6fd0b66: The triage eval gate (`eval:triage`) is now an exit code, so a wrapper can
  enforce it: 0 when every selected configuration passes, 1 when one fails the
  gate, 3 when one was selected and never judged (`NO DATA`, a rejected effort,
  a crashed job), 2 when the runner refuses to start. Before, every run exited 0
  and the verdict lived only in the printed table. `EVAL_BENCHMARKS=<path>`
  redirects the results file for a scratch run.
- Updated dependencies [7fe9bc0]
- Updated dependencies [907e8bc]
- Updated dependencies [e77ab6f]
- Updated dependencies [6ae12e7]
- Updated dependencies [d9d4061]
- Updated dependencies [4ed02fb]
- Updated dependencies [7b6b2b0]
- Updated dependencies [ecc93b9]
- Updated dependencies [d33492e]
- Updated dependencies [54eea05]
- Updated dependencies [97837c1]
- Updated dependencies [1de4d6c]
- Updated dependencies [fa09aaa]
- Updated dependencies [08d4ed2]
- Updated dependencies [4d409c0]
- Updated dependencies [146d5a9]
- Updated dependencies [92a599d]
- Updated dependencies [09d9f4e]
- Updated dependencies [f489482]
- Updated dependencies [f7b46d3]
- Updated dependencies [1bf00b8]
  - @schlessera/brain-ui-sdk@0.37.0
  - @schlessera/brain-render-template@0.37.0

## 0.36.0

### Minor Changes

- 804c94a: The classification pass (D42): with `TYPESAFE_API_KEY` set, one call to
  TypeSafe AI's Jev per finished turn, and only when the assistant text holds
  a candidate, decides which of the kit's answer blocks each markdown table,
  list, quote or key-value run is. The result is one `message_blocks` frame
  after the turn's `result`, persisted per text part so history replays it.

  Progressive enhancement is a hard rule: the whole call, one retry on
  429/529 included, runs inside a 2 s budget, and a timeout, an error, a
  missing key, or a low-confidence answer all leave the markdown exactly as
  it streamed. No turn waits on the pass. Outcomes and latency are metered.
  A classifier that keeps failing is not asked: after three consecutive
  failures a breaker opens and the pass is skipped for 30 s, doubling on
  each failed probe up to 30 minutes, so a dead vendor or a bad link costs
  one probe per window rather than a budget's worth of waiting per answer.

  Persisted blocks are keyed by the exact text of the part, never a
  whitespace-normalised form: the spans are offsets into that text, and a
  differently laid-out part must not inherit them.

- bbc90ab: Map geometry for anywhere, not just the five fixture locations.

  `MapView` draws whatever `[lon, lat]` paths it is handed and fetches nothing —
  that is D13 and it stays that way. What was missing was the other half: a
  server that can produce those paths for an arbitrary place. Without it the kit
  had real coastline for five Mediterranean islands and a bare graticule
  everywhere else, which is a demo rather than a feature.

  `@schlessera/brain-ui-sdk/server` gains `fetchCoastline` and the pure geometry
  behind it — `clipLine` (Liang-Barsky), `simplify` (Douglas-Peucker),
  `toleranceMetres` and `prepare`. The build-time fixture pipeline shells out to
  mapshaper, which is 15 MB and 31 dependencies for exactly two operations;
  pulling that into a server to run per request would be the wrong trade. What
  must NOT be hand-rolled is polygon ring closure, which D25 measured getting
  three of five locations wrong — that is fill, and this does not attempt it.

  Validated against the tool it replaces rather than assumed: the same Overpass
  response through both pipelines gives **identical extents to four decimal
  places**, with 16% more vertices and more separate polylines because mapshaper
  joins contiguous ways.

  `@schlessera/brain-ui-server` gains `GET /api/geo/coastline?bbox=w,s,e,n`,
  fetched once and cached on disk forever. The cache is not an optimisation, it
  is what makes using a free shared service defensible: Overpass's usage policy
  is written for light interactive use, and one request per place ever is that.
  Coastlines do not move, so there is deliberately no TTL. Keys are quantised to
  ~110 m and bucketed by render width so near-identical views share an entry, and
  concurrent requests for one place collapse to a single fetch.

  It cannot return a 500. Every failure path is empty geometry with a 200,
  because a map without coastline is still a correct locator and a 500 is a chat
  message that will not render. An empty result is never cached, so an outage
  does not become permanent.

  Four new environment variables, all optional: `BRAIN_UI_COASTLINE`,
  `OVERPASS_URL`, `OVERPASS_USER_AGENT`, `COASTLINE_CACHE_DIR`.

### Patch Changes

- Updated dependencies [9827a47]
- Updated dependencies [bbc90ab]
- Updated dependencies [6b57843]
- Updated dependencies [b3a3ffd]
- Updated dependencies [2c9e5d3]
- Updated dependencies [edb547b]
- Updated dependencies [f5512f7]
  - @schlessera/brain-ui-sdk@0.36.0
  - @schlessera/brain-render-template@0.36.0

## 0.35.0

### Minor Changes

- ca6b0b2: Create bounded, attributable owner principals for password and passkey logins, preserving passkey credential lineage and refusing deleted credentials or excess live sessions.
- f89897b: Attribute activity spans, append-only approval decisions, and durable run rollups to principals, with historical label and kind snapshots that survive retention pruning.
- b9a924d: Make every WebSocket authorization context registered by construction and retain it across all asynchronous work through one refcounted registry.
- 9b3411d: Add owner-only routes to list, mint, and individually revoke delegated agent principals.
- 0de6ac9: Document principal routes and the operator procedure for agent credentials,
  revocation, and cookie-format transitions. The public `isWsAuthorized` helper
  now returns a resolved `Principal` or null, and `revokeAllSessions` replaces the
  removed `bumpSessionsEpoch` export.
- 0acd22d: Resolve authorized HTTP and WebSocket requests to stable principals and attribute authenticated request logs. Ambient identities are retained safely with boot-time and throttled pruning, without consuming credential admission; their display labels are bounded and sanitized independently from identity. Console string attributes are quoted and escaped. `isWsAuthorized` now returns the resolved principal or null.
- 48348df: Make principal revocation race-safe across WebSocket admission and turn startup, discard only that principal's queued work and activity subscriptions, record revocation on continuing turns, and narrow passkey deletion to sessions created by that credential.
- 23a99d0: Bind push subscriptions to the authenticated principal and stop future delivery after revocation or expiry. Legacy subscriptions are inert until the client re-registers them after login; notifications already delivered to a device cannot be recalled.
- dd93981: Add persistent, individually revocable principals and their database store.
- 5300960: Export `resolveCookiePrincipal` with its resolved `Principal`, replace epoch
  session cookies with signed principal ids, and replace `bumpSessionsEpoch` with
  the durable `revokeAllSessions` primitive.

  Require an owner principal for passkey management, limit agent logout to its
  own principal, and expire live WebSocket authorization through the complete
  revocation boundary.

  Rename route revocation dependencies from `clients` to `revoker`, remove the
  partial `ClientSet.revokePrincipals` method, and add `expiresAt` to
  `AuthorizationContext`.

  Derive principal kinds in the store, reject non-cookie principals during cookie
  authentication, tolerate stale ambient labels, close the passkey deletion race
  inside principal creation, and move the rollback guard into the upgrade
  migration.

### Patch Changes

- 3161d89: Cancel abandoned search subprocesses and return a clear timeout after 15 seconds.
- 545f2f9: Preserve exact sync paths, prevent overlapping UI sync jobs, keep cron outcomes tied to child exit, and discard stale file-viewer responses.
- 361407a: Replay long session histories without dropping messages. Frame sizing now
  measures UTF-8 bytes rather than string length, each message is bounded once
  against the chunk budget instead of twice against the whole frame, identity
  fields survive shrinking, and a truncation can no longer split a surrogate pair.
- 1ddc4bb: Protect export destinations and share cleanup paths, replay missed failure notifications after restart, and keep session histories usable when a backend is unavailable.
- 714f45e: Serialize session startup, preserve draft correlation, expose capture indexing recovery, and deduplicate cyclic wikilink scans and concurrent refreshes.
- Updated dependencies [f89897b]
  - @schlessera/brain-ui-sdk@0.35.0
  - @schlessera/brain-render-template@0.35.0

## 0.34.1

### Patch Changes

- 9f2e4ae: Split the WebSocket dispatcher, activity stores, and large React surfaces into focused internal modules without changing behavior.
- Updated dependencies [aade466]
  - @schlessera/brain-ui-sdk@0.34.1
  - @schlessera/brain-render-template@0.34.1

## 0.34.0

### Minor Changes

- c6d9a30: Add self-describing backend modules and make the server registry iterate their profile, settings, billing, credential, and discovery hooks.

  Preserve descriptor resolution hooks and model discovery when a third-party backend is passed by value through the static registry, and validate active backend-owned profile rules before startup completes without requiring or strictly parsing inactive backend packages.

  Change session routing to reject an unknown non-empty stored backend id instead of silently substituting the default; null and empty legacy ids still use the default.

### Patch Changes

- c61bdb2: Add direct regression coverage for session routing, queueing, cancellation, cleanup, limits, and terminal outcomes.
- 897e000: Document the descriptor-driven backend registry in the README: `AGENT_BACKEND`
  selects among first-party ids only, a third-party backend is passed by value to
  `createApp({ registry })`, and a session pinned to an unknown backend id now
  fails explicitly.
- Updated dependencies [4adb327]
- Updated dependencies [17706aa]
- Updated dependencies [c6d9a30]
- Updated dependencies [a41e81a]
  - @schlessera/brain-ui-sdk@0.34.0
  - @schlessera/brain-render-template@0.34.0

## 0.33.1

### Patch Changes

- 5b7fb32: Restrict repo-owned subprocess environments by audience, preserve first-party CLI and module capability settings, and add an operator allowlist escape hatch. Pi extensions (`pi.exec()` through `execCommand()`) and pi's package-manager helpers still inherit the full server environment because pi 0.84.4 exposes no supported environment option; 0.35.0 moves the pi runtime under the `agent` uid to close that in-SDK residual.
- d5ac57c: Accept a browser `Origin` when a trusted proxy forwards `ws`/`wss` as the
  upgrade scheme. Several reverse proxies report the connection scheme in
  `X-Forwarded-Proto` on a WebSocket upgrade, so the expected origin was built as
  `wss://host` — which no browser Origin can match. Every handshake that fell
  back to the Origin comparison (browsers that omit `Sec-Fetch-Site` on the
  handshake, including Safari and installed PWAs) was refused with
  `Cross-origin WebSocket rejected` while ordinary HTTP requests kept working.
  `wss` now compares as `https` and `ws` as `http`; a plaintext upgrade still
  cannot match an https Origin.
- Updated dependencies [5b7fb32]
  - @schlessera/brain-ui-sdk@0.33.1
  - @schlessera/brain-render-template@0.33.1

## 0.33.0

### Minor Changes

- 7b91676: Add byte-stable `crontab` and audience-derived `environment` emitters to `brain-ui-cron`.
- c7375d0: Ship `brain-ui-cron` with typed `run` and fail-loud `digest` subcommands.
- 54725c0: Add CLI end-of-options parsing and require a compatible brain CLI for user-controlled UI positionals.

### Patch Changes

- Updated dependencies [95a180c]
- Updated dependencies [07d63eb]
  - @schlessera/brain-ui-sdk@0.33.0
  - @schlessera/brain-render-template@0.33.0

## 0.32.0

### Minor Changes

- c5bee3f: JSON routes read their body through `readJsonBody`, which refuses an oversized `Content-Length` before touching the stream and cancels a chunked body the moment it crosses the cap (256 KB; 5 MB for `/api/render`, measured in bytes, replacing the zod character count). The read happens where the handler calls it, so the login admission checks still run before any body is read and the request object is never swapped. Share intake counts its in-flight slot before the first await. `MAX_ARCHIVE_BYTES` is exported and the README carries the full `Bun.serve` recipe (`maxRequestBodySize`, idle timeout, WebSocket payload cap, warm-up, shutdown).
- e7dac56: Every HTTP response carries `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'` (the raw file response appends the directive to its own CSP). Only a genuine WebSocket upgrade on `/ws` is exempt; a plain HTTP request to `/ws` now gets 400 instead of falling through to the SPA.
- 30b2fc6: Login limiting counts failures, not attempts. Password failures count per IP (5/min) and globally (100/min); passkey `login-verify` has its own budget and counts only an assertion that matched an outstanding challenge and then failed verification. A bounded in-flight reservation (2 per IP, 8 per process, separate pools for password and passkey) keeps argon2id and WebAuthn verification from being flooded, buckets evict on window expiry and a size cap, and a blocked client is refused before its body is read. Password mode logs once when `X-Forwarded-For` arrives while `TRUST_PROXY` is off.
- a9b761b: One origin policy guards every non-GET request under `/api/*` and the WebSocket upgrade in every auth mode: accepted on `Sec-Fetch-Site: same-origin`/`none`, on a matching `Origin` (host and port; scheme too from `X-Forwarded-Proto` under `TRUST_PROXY`), or when both headers are absent; `Origin: null` is refused; `ALLOWED_ORIGINS` is consulted after both, and `WEBAUTHN_ORIGINS` only for the passkey ceremony routes. JSON routes require `Content-Type: application/json` (415 otherwise), which closes the `text/plain` form CSRF on JSON POSTs in tailscale, proxy and none modes. `isAllowedWsOrigin` is gone; the upgrade uses the same policy.
- 49e2c5d: `safeResolve` canonicalizes the brain root, walks every existing component of the resolved path through `lstat` and `realpath`, fails closed on a dangling symlink, treats unresolvable components as not found, and rejects Windows path syntax up front; share staging resolves the inbox parent through it before `mkdir`, so a symlinked `.brain-ui/inbox` fails loudly instead of redirecting writes. Error responses no longer echo filesystem paths.
- f98026c: Password session cookies carry a strict server-side epoch. Signing out or revoking a passkey globally invalidates every outstanding cookie and closes every open WebSocket; callers without a current valid session cannot trigger invalidation. The Security panel now labels the action “Sign out everywhere.”
- ec340d2: Add the experimental audience-tagged subprocess environment descriptor and strip server-only credentials from brain CLI and agent subprocesses while retaining agent authentication, git credentials, and unknown operator variables.
- c22e6d7: WebSocket connections are capped per process (`BRAIN_UI_WS_MAX_CONNECTIONS`, default 32). An over-cap upgrade is refused with HTTP 503 before the handshake, a socket that slips through the race window is closed with code 4008, and membership is keyed on the raw socket so reconnects free their slot.

### Patch Changes

- Updated dependencies [ec340d2]
  - @schlessera/brain-ui-sdk@0.32.0
  - @schlessera/brain-render-template@0.32.0

## 0.31.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.31.0
- @schlessera/brain-render-template@0.31.0

## 0.30.1

### Patch Changes

- 7fbf228: fix: the web-search card says which models its providers reach

  The card is shown whenever the pi backend is configured, but a deployment
  running both backends puts Claude models in the same picker — and those use the
  Agent SDK's Anthropic-hosted `WebSearch`, which takes no provider setting and
  ignores `web-search.json` entirely. The toggles looked global and silently were
  not.

  `GET /api/web-search` now returns `appliesTo`, the labels of the pi profiles,
  and the card renders "Applies to <models>. Claude models search through
  Anthropic instead, which has no provider setting."

  - @schlessera/brain-ui-sdk@0.30.1
  - @schlessera/brain-render-template@0.30.1

## 0.30.0

### Minor Changes

- eac9b98: feat: web search providers are toggles, and the agent knows which are live

  Settings → Models → Web search replaces its single provider dropdown with
  per-provider toggles (Exa, DuckDuckGo, Brave, Jina, Perplexity, Tavily,
  OpenAI, Gemini, Firecrawl, Kagi), each with its own API-key field, cost note
  and description.

  Enabled providers are written to `web-search.json` as an ordered
  `searchRouting.providers` chain sorted cheapest-first, with every failure kind
  in `fallbackOn`. An ordinary search is answered by a free provider; a paid one
  like Perplexity is only reached when the cheap ones fail, or when the agent
  asks for it by name.

  The pi backend's system prompt now names the providers that are actually
  reachable. This matters because `pi-web-access` hard-codes ~28 provider names
  into its own tool description regardless of configuration — a model reading
  only that will ask for a provider with no key and get an error. The brief also
  carries the cost gradient, so the agent knows to leave `provider` off unless a
  question warrants a specific one.

  Two hazards are now handled explicitly:

  - A `provider`/`searchProvider` key in `web-search.json` overrides
    `searchRouting` entirely, and pi's own `/curator` command writes one back.
    Writes here delete both keys, and the settings UI reports a stray one as an
    override rather than showing a chain that is not running.
  - A provider with no credential is skipped at search time, so enabling one is
    refused up front. Credentials are detected from the config file _or_ the
    environment, so a key supplied as `PERPLEXITY_API_KEY` counts.

  The provider catalog, path resolution and override rules now live in
  `@schlessera/brain-ui-sdk/server` (`WEB_SEARCH_PROVIDERS`, `webSearchBrief`,
  `resolveWebSearchConfigPath`), replacing three hand-maintained copies.

### Patch Changes

- Updated dependencies [eac9b98]
  - @schlessera/brain-ui-sdk@0.30.0
  - @schlessera/brain-render-template@0.30.0

## 0.29.0

### Minor Changes

- 9c00079: Skill archive caps raised to 100 MB compressed / 250 MB inflated (was
  20 / 50) — a repository of image-heavy skills no longer fails to install
  from GitHub. The raise is safe because decompression is now streaming:
  the per-file and total-inflated caps trip while bytes inflate, and the
  zipball download aborts as soon as the body passes the compressed cap,
  so a zip bomb can no longer materialize in memory before any check runs.

### Patch Changes

- @schlessera/brain-ui-sdk@0.29.0
- @schlessera/brain-render-template@0.29.0

## 0.28.1

### Patch Changes

- 42f7941: Skill installs read `BRAIN_UI_SKILLS_GITHUB_TOKEN` first, falling back to
  `GITHUB_TOKEN` — the deployment-wide pattern is `<specialized>_GITHUB_TOKEN`
  with a generic fallback, so a narrowly-scoped sync token and a read-only
  skills token can coexist.
  - @schlessera/brain-ui-sdk@0.28.1
  - @schlessera/brain-render-template@0.28.1

## 0.28.0

### Minor Changes

- d4fcf65: "Always allow" per tool.

  - Approval cards gain an **Always allow** button: the host remembers the
    tool (server `settings` table) and answers its future requests without a
    card — for both backends and any extension/MCP tool, since the grant is
    applied host-side in the ws bridge before a card is ever emitted.
  - Permission requests now carry a `kind`: `"tool"` (grantable) vs
    `"command"` (a destructive-bash confirm-pattern confirmation). Kind
    "command" can neither be remembered nor auto-answered — the client hides
    the button and the host refuses a tampered `always` flag — so the
    destructive-command seatbelt stays per-use.
  - Settings → Models gains an **Always-allowed tools** list with per-tool
    revoke (`GET/DELETE /api/tool-permissions`).
  - Wire protocol: additive `always?: boolean` on `tool_approval`, additive
    `kind?` on `tool_approval_request` (re-delivered cards included).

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

- Updated dependencies [d4fcf65]
  - @schlessera/brain-ui-sdk@0.28.0
  - @schlessera/brain-render-template@0.28.0

## 0.27.0

### Patch Changes

- Updated dependencies [afbe784]
  - @schlessera/brain-ui-sdk@0.27.0
  - @schlessera/brain-render-template@0.27.0

## 0.26.0

### Minor Changes

- 8b41fc3: pi backend parity with the Claude backend.

  - **Approvals**: mutations no longer each raise a card. A single `tool_call`
    permission gate (inline extension, fires before every tool — curated and
    extension-registered) implements the Claude posture: allowlisted tools run
    free, destructive bash shapes confirm (shared
    `DEFAULT_CONFIRM_BASH_PATTERNS`, moved to `brain-ui-sdk/server`),
    non-allowlisted tools ask. `brain_archive` keeps its card.
  - **Context**: both `AGENTS.md` AND `CLAUDE.md` load when the brain repo has
    both (pi previously took AGENTS.md alone — the Claude backend reads
    CLAUDE.md, so the two backends saw different instructions). The
    system-prompt append is now built per session from the opening turn's
    client environment and turn budget, like the Claude backend's per-turn
    brief.
  - **Tools**: curated surface extended to the full brain MCP set
    (`brain_read`, `brain_list`, `brain_graph`, `brain_update`,
    `brain_archive`) plus bridge-backed `get_current_location` (reverse
    geocoding shared via `brain-ui-sdk/server`), `query_activity`, and
    `request_image_mask`, each registered per host capability.
  - **Extensions**: `loadExtensions` now defaults to true — the gate covers
    extension tools. Recommended: `pi-web-access` (web search/fetch,
    auto-allowed like Claude's WebSearch/WebFetch) and `pi-mcp-adapter` (MCP
    servers from `.mcp.json`, prompted like non-allowlisted MCP tools).
  - **rtk**: when the `rtk` binary is on PATH, both backends route bash
    commands through rtk's rewrite oracle (`git status` → `rtk git status`,
    60-90% less output for the model to read). Applied after gating, so
    confirm patterns see the original command; absent rtk changes nothing.
  - **Upstream bump**: pi SDK 0.80.10 → 0.84.4 (`pi-coding-agent`,
    `pi-agent-core`, `pi-ai`). Verified: event mapping already delta-based
    (0.84's `message_update` change), auth already on the `ModelRuntime` API,
    extension install + load re-tested on 0.84.4.
  - **Web search settings**: new Settings → Models → "Web search" card (pi
    deployments only). Provider select defaults to Auto — Exa's free keyless
    tier — with per-provider API keys (Exa, OpenAI, Brave, Tavily, Perplexity,
    Firecrawl, Jina, Kagi, Gemini) stored server-side in the pi config dir's
    `web-search.json`, the file pi-web-access reads. Key values never travel to
    the client; hand-edited config fields beside the managed ones survive; a
    save clears pi's extension cache so new conversations pick the change up.

### Patch Changes

- Updated dependencies [8b41fc3]
  - @schlessera/brain-ui-sdk@0.26.0
  - @schlessera/brain-render-template@0.26.0

## 0.25.0

### Minor Changes

- 02552ed: Per-model reasoning effort, editable in Settings → Models.

  - Effort-capable rows (the pi backend's profiles — Claude rows have no effort
    knob) get a tri-state effort select next to billing: "Default (<level>)"
    shows the configured level, an explicit pick is stored server-side
    (`PUT /api/models/thinking`, full record like hidden/billing) and applies
    to the NEXT new session — no env edit, no redeploy. Resumed sessions stay
    pinned.
  - `ProviderInfo.thinkingLevel` (additive) carries the effective level, and
    its presence marks a profile as effort-capable; `ModelCatalogEntry` gains
    `thinkingOverride`. `ThinkingLevel`/`THINKING_LEVELS`/`isThinkingLevel`
    join the sdk protocol.
  - `CreatePiBackendOptions.profiles` also accepts a function, re-read on every
    roster listing and model resolution, which is how the host applies settings
    overrides live.

### Patch Changes

- Updated dependencies [02552ed]
  - @schlessera/brain-ui-sdk@0.25.0
  - @schlessera/brain-render-template@0.25.0

## 0.24.0

### Minor Changes

- 88c03d9: Configurable default model, user-managed OpenRouter models, auto-collapsing
  thinking.

  - **Default model** (Settings → Models): the profile used when a turn names
    none — a fresh device's first conversation, a share filed into the brain,
    host-initiated actions. Stored server-side; "Auto" prefers a CONNECTED
    subscription account (pi's `openai-codex` — probed via the new
    `hasStoredCredential()` export, a cheap read of pi's auth store) and falls
    back to the built-in default. The resolved default also leads
    `/api/providers`, so a fresh picker lands on it.
  - **OpenRouter models** (Settings → Models): add or remove models by id
    (e.g. `z.ai/glm-5.3-flash`) with no env edit or redeploy. Stored ids join
    the Claude roster as declared OpenRouter profiles (api-billed via
    `OPENROUTER_API_KEY`); removing the model behind the stored default resets
    the default to auto.
  - **Thinking sections auto-collapse** when their streaming completes,
    leaving the "Thought for ~N tokens" affordance to reopen them.

### Patch Changes

- Updated dependencies [88c03d9]
  - @schlessera/brain-ui-sdk@0.24.0
  - @schlessera/brain-render-template@0.24.0

## 0.23.0

### Minor Changes

- 472a2d0: Sign in to pi model providers from Settings — no shell on the host needed.

  - `@schlessera/brain-backend-pi` exports `createPiAuth()`: a headless OAuth
    service over pi's `ModelRuntime.login` that answers the method prompt with
    the device-code flow (the browser flow would bind a callback port on the
    server), captures the user code from the auth event stream, and exposes a
    start/poll/cancel/logout surface. Credentials persist through pi's own
    locked store (`~/.pi/agent/auth.json`, `PI_CODING_AGENT_DIR` aware), so a
    login is immediately visible to the chat backend.
  - ui-server mounts `/api/pi-auth/*` behind the auth guard, lazily loading the
    optional pi package; provider ids are validated against the configured
    roster's vendors, and the endpoints report an empty provider list when pi
    is not in play.
  - Settings → Models grows an **Accounts** section (hidden on Claude-only
    deployments): Connect shows the device code and verification link, polls to
    completion, and Disconnect removes the stored credential. This is the
    intended path for connecting OpenAI (ChatGPT Plus/Pro) for the
    `openai-codex` gpt profiles.

### Patch Changes

- @schlessera/brain-ui-sdk@0.23.0
- @schlessera/brain-render-template@0.23.0

## 0.22.0

### Minor Changes

- 2a1c6c5: Run the pi backend alongside Claude, with declared model profiles — the path
  to OpenAI models under a ChatGPT subscription.

  - New `BRAIN_UI_PI_PROFILES` env var (JSON array of
    `{id,label,vendor,model,thinkingLevel?}`): when set with the default
    `AGENT_BACKEND=claude`, the pi backend joins the registry and its profiles
    join the picker. pi-ai's built-in `openai-codex` vendor authenticates only
    via ChatGPT Plus/Pro OAuth (`pi login`, device-code capable), so e.g.
    `{"id":"gpt-sol","label":"GPT-5.6 Sol","vendor":"openai-codex","model":"gpt-5.6-sol","thinkingLevel":"xhigh"}`
    runs on the subscription, not API tokens.
  - Fail-loud everywhere a wrong-but-plausible default could hide: malformed
    profiles JSON, duplicate/reserved ids (`default`, `claude`, `claude-*`),
    and invalid thinking levels refuse at boot; a missing pi package with the
    variable set refuses at boot; a declared vendor/model absent from pi's
    catalog rejects the turn instead of letting pi pick a provider; a resume
    whose saved model is unavailable rejects instead of silently substituting.
  - Billing classification keys on the profile vendor: `openai-codex` →
    subscription, other pi vendors (ambient API keys) → api. Claude
    classification is unchanged.
  - `PiProfile` gains `thinkingLevel` (passed to new sessions; pi clamps to the
    model's capability).

### Patch Changes

- d4261bb: Complete the per-backend tool-call rendering abstraction.

  The renderer registry was already backend-scoped, but the timeline hardcoded
  `backend: "claude"`, three code paths bypassed the registry (header label,
  touched-file summary, subagent-row gating), and risk advisories keyed on
  Claude tool names — so pi tool calls fell to the generic tier and risky pi
  `bash`/`write_file` inputs raised no approval-card advisories.

  - `session_info` now carries `backendId` (rev 3, additive); backends stamp
    their own, the host stamps stored sessions on resume/reattach. The client
    records it per session and scopes renderer resolution with it.
  - `ToolRenderer` grows `label`, `touchedFile`, `subagentRows`, and a
    backend-neutral `semantics` contract (`command`/`writePath`/`unsandboxed`);
    the timeline consumes only the renderer, no more name switches.
  - Risk rules now test semantics instead of Claude tool names, with a
    shape-sniffing fallback for renderers that declare none — the same rm -rf /
    force-push / curl|sh / writes-outside-repo advisories fire for every
    backend.
  - New pi renderer pack: `bash`, `read_file`, `write_file`, `edit_file`,
    `grep`, `brain_search`, `brain_context`, `brain_add` render with the same
    dedicated views (diff, file write, command, grep rows) as the Claude pack;
    pi's bare `ask_user` is recognized by the ask-user card grouping.

- 6f16547: Add `eval:triage` and `eval:triage:validate` scripts for the background-triage
  model gate.

  The eval itself lives in `evals/` and is not published — it is excluded from the
  package's `files` list, sits outside the test glob, and refuses to run without
  `BRAIN_UI_LIVE_EVALS=1` because it calls paid provider APIs. Only the two script
  entries are user-visible.

- Updated dependencies [d4261bb]
  - @schlessera/brain-ui-sdk@0.22.0
  - @schlessera/brain-render-template@0.22.0

## 0.21.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.21.0
- @schlessera/brain-render-template@0.21.0

## 0.20.0

### Minor Changes

- d97dbd0: Cost tracking: dynamic pricing and effective spend, plus activity-detail quality-of-life.

  - **Dynamic model pricing** (ui-server): a TTL-cached pricing service merging
    LiteLLM's community price table with OpenRouter's live catalog, cached at
    `$BRAIN_PATH/.brain-ui/model-pricing.json` with a bundled offline snapshot;
    `BRAIN_UI_PRICING_DISCOVERY` / `BRAIN_UI_PRICING_TTL_HOURS` control it.
  - **Effective cost** (ui-server, migration 010): every run's rollup gains
    `effective_cost_usd` + `billing_mode` + `pricing_estimate`, computed inside
    the rollup transaction and frozen at first computation. Subscription-billed
    runs (ambient OAuth) are $0 out of pocket; API-key/OpenRouter runs are
    priced from per-model token usage. Unknown stays NULL — never $0.
  - **Billing classification** (ui-server): resolved per inference profile at
    run start (declared-credential profiles → api; ambient → subscription iff
    the OAuth token is the credential), overridable per profile from
    Settings → Models (`PUT /api/models/billing`).
  - **Dual-cost surfaces**: Activity spend cards, day/job/session rollups, the
    daily digest, and `query_activity` all carry effective cost plus an
    explicit unpriced-run count ("≥ $X · N unpriced"); run rows render
    three-state cost (unknown / free / priced, "~" for estimates); a staleness
    indicator appears when pricing refresh is failing (`GET /api/models/pricing`).
  - **Detail retention window** (ui-server): span trees survive at least
    `activity.retention.detailDays` (default 7) instead of dying at the next
    morning digest — nightly cron runs stay drillable.
  - **Tool I/O capture**: tool calls record clipped input/output payloads as
    span events, expandable in the Activity drill-in (subagent view and run
    detail); pre-capture runs state that no payload was recorded.

### Patch Changes

- 00565d5: Activity-layer review follow-ups (the items deferred from the 0.19.0 review):

  - **Watchdog** (ui-server): a per-job stuck-threshold override below the
    default now actually fires — the scan uses the smallest effective
    threshold, the per-span check still applies each job's own.
  - **Push retry** (ui-server): `send_failed` intents are retried with a
    3-attempt budget and 5-minute backoff (migration 009 adds
    `send_attempts`) — a transient push-service failure no longer forfeits
    push delivery for that notification.
  - **Restart notification** (ui-server): turns interrupted by a server
    restart now produce a failure intent — the boot orphan sweep runs after
    the notifier exists, so its terminal writes are seen by the first tick.
  - **Digest** (ui-server): generation is one immediate transaction and the
    covered-until write is monotonic — a manual run racing the cron job can
    no longer double-count a window or regress the retention floor.
  - **Prune index** (ui-server): migration 009 adds the partial index the
    hourly prune's candidate query needed and drops the unused
    `idx_activity_spans_session`.
  - **PushToggle** (ui-react): now performs the server-disagreement check —
    a subscription bound to a stale VAPID key is dropped (surfacing the
    re-enable button) and a server-side pruned row is healed by re-asserting
    the subscription.
  - **Span naming** (ui-sdk): the `execute_tool <name>`/`invoke_agent`
    convention is now exported protocol constants
    (`SPAN_OP_EXECUTE_TOOL`, `SPAN_OP_INVOKE_AGENT`, `SPAN_TOOL_NAME_PREFIX`)
    instead of three independent restatements.
  - **pi usage** (backend-pi): the turn-usage accumulator narrows the SDK's
    typed `message_end` variant instead of a hand-rolled double cast.

- Updated dependencies [d97dbd0]
- Updated dependencies [00565d5]
  - @schlessera/brain-ui-sdk@0.20.0
  - @schlessera/brain-render-template@0.20.0

## 0.19.0

### Minor Changes

- b15b5f0: Agent observability: a full activity layer across the stack.

  - **Activity record** (ui-server): an OTel-GenAI-aligned span store in the
    server SQLite records every turn, tool call, subagent run and cron run as
    a tree — written at start, closed write-once with a six-outcome taxonomy
    (`denied` and `interrupted` are first-class), with boot/staleness sweepers
    (heartbeat-keyed), a stuck-run watchdog, per-run rollups that survive
    pruning forever, and a digest-floor + hard-ceiling retention policy.
  - **Wire protocol** (ui-sdk, rev 3 additive): view-scoped
    `activity_subscribe`/`activity_snapshot`/`activity_delta` frames with a
    seq-discard ordering contract, a `usage` block (per-model token/cost
    breakdown) on `result`, and subagent linkage (`parentToolUseId`) on tool
    frames. `server_hello` advertises `capabilities.activity`.
  - **Backends**: the Claude adapter stops flattening subagent activity
    (task lifecycle, per-subagent usage, forwarded transcripts to the new
    bridge side channel; `forwardSubagentText` on; SDK floor 0.3.241) and
    reports full `modelUsage`; the pi backend reports per-turn token usage
    from its event stream. The new read-only `mcp__brain-ui__query_activity`
    tool lets the agent answer "what ran / what is running?" from the record.
  - **UI** (ui-react): live subagent rows with a stacked drill-in view
    (observation-shaped; approvals actionable there and in the chat), one
    server clock for live and reloaded duration badges, and a first-class
    Activity surface — live runs, history, rollup cards, failure inbox with
    nav badges, a while-you-were-away digest card, and a three-state web-push
    toggle. Activity takes the mobile tab-bar slot; Graph moves to More.
  - **Notifications** (ui-server): persisted intents (at-least-once, storm-
    capped, watched-suppressed) with an in-app inbox as the guaranteed tier
    and web push (generated VAPID keys in a secret-classified table,
    per-device subscriptions, minimized payloads, 404/410 pruning) on top.
  - `getCronStatus` now lists every recorded job name, closing the gap that
    hid module jobs from `/api/status`; the sessions listing merges stored
    cost accounting over backend zeros.

### Patch Changes

- Updated dependencies [b15b5f0]
  - @schlessera/brain-ui-sdk@0.19.0
  - @schlessera/brain-render-template@0.19.0

## 0.18.0

### Minor Changes

- a29b287: Harden the agent turn lifecycle against the failure modes found in the
  2026-08-23 fan-out incident (23 background subagents killed, tool aborts
  misread as user denials, one long Bash freezing every session's writes).

  - **Configurable turn timeout.** `BRAIN_UI_TURN_TIMEOUT_MS` now feeds
    `createApp()` (explicit option still wins); the host passes the live budget
    to backends as `StartTurnRequest.turnBudgetMs`, and the Claude backend puts
    the real number in the system prompt so the model sizes work to the cap.
  - **Keyed write locks replace the global mutex** (`createKeyedLock` in
    brain-ui-sdk; the old `createWriteLock` remains for the pi backend). The
    Claude backend now serializes per target file for Write/Edit/NotebookEdit,
    repo-wide only for git staging/history commands (and `brain sync|import`),
    and on one shared key for the brain document tools. Everything else — curl,
    builds, tests — takes no lock. Lock waits are bounded (`lockWaitMs`,
    default 30s, under the CLI's 60s hook timeout) and expire into a DENY with
    an explicit "retry" reason instead of stalling into the CLI's misleading
    "hook did not respond" refusal.
  - **Agent calls are rewritten to run in the foreground.** The SDK's Agent
    tool backgrounds subagents BY DEFAULT, and a background subagent dies with
    the per-turn subprocess. A PreToolUse hook rewrites
    `run_in_background` to `false` (and denies `isolation: "remote"`, whose
    results nothing could collect), telling the model why via
    `additionalContext`.
  - **Turn-lifecycle brief in the system prompt append**: per-turn subprocess
    semantics, the hard budget, incremental-write guidance, and how to read
    "the user doesn't want to take this action" / lock-busy errors (usually a
    cancelled turn or contention, not a human refusal).
  - **Approvals and ask-user cards survive disconnects.** A phone dropping its
    socket at screen lock no longer silently denies pending approvals; they are
    held (bounded by the turn timeout), re-delivered on reconnect, and an
    approval raised with no client attached logs a warning instead of parking
    invisibly. Location and mask requests keep their fail-fast behavior.

### Patch Changes

- Updated dependencies [a29b287]
  - @schlessera/brain-ui-sdk@0.18.0
  - @schlessera/brain-render-template@0.18.0

## 0.17.0

### Minor Changes

- fb4e218: Confirm destructive Bash commands, and stop implying approvals are containment.

  `Bash` is auto-allowed and the Agent SDK never consults `canUseTool` for an
  allow-listed tool, so `brain archive x.md` typed into Bash ran with no prompt
  while the identical operation through the `brain_archive` MCP tool raised an
  approval card. The brain repo's own CLAUDE.md documents the CLI form, so the
  gated path was the one an agent is least likely to take — the confirmation sat
  on the road nobody drives.

  A Bash command matching a configured pattern now raises the normal approval
  card, from the `PreToolUse` hook. That hook is the right place for the same
  reason the write lock lives there: it fires before every tool execution
  regardless of how the tool was permitted. The prompt happens BEFORE the write
  lock is taken, so a user deliberating does not block every other session.

  The pattern list is configuration, not code: `BRAIN_UI_CONFIRM_BASH` takes a
  JSON array of regex sources. Unset uses the shipped defaults (`brain archive`,
  recursive `rm`, `git push --force`, `git reset --hard`, `git clean -f`,
  `git checkout --`). An explicit `[]` disables confirmation and is honoured as
  given. A malformed value falls back to the defaults rather than throwing — a
  typo must not stop the server booting, and the safe direction to fail is more
  confirmation, not less.

  `brain archive` is on the list because archiving is a VISIBILITY change, not
  because it is hard to undo. An archived document drops out of search, briefings
  and context assembly, so a silent archive surfaces later as holes in output
  nobody can account for.

  SECURITY.md previously claimed "write-capable tools sit behind your agent's
  permission gating". That was not true and is now corrected, with a section
  stating plainly what approvals are: a seatbelt against a destructive command
  you did not intend, not a control that stops an agent working around it. The
  real boundary is auth.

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
- b84e70f: Finish wiring the observability layer through the server: report what already failed silently.

  The layer itself was sound — OpenTelemetry API on the producing side, our own
  console/recording/in-memory consumers on the other — but adoption stopped at
  two instruments, so most failures still answered the browser and left no
  server-side trace.

  - Turn lifecycle: every turn now emits "turn started" / "turn completed"
    (INFO, with `session.id` / `turn.id` / `profile` and duration), and every
    turn-failure path that previously only sent an error frame — SESSION_BUSY,
    BACKEND_REQUEST_ERROR, BACKEND_ERROR, FOLLOWUP_FAILED, SESSION_LOAD_ERROR —
    also logs (WARN for busy, ERROR otherwise) and feeds a `turns.failed`
    counter keyed by the bounded error code. `turns.started` / `turns.completed`
    counters and the turn-timeout WARN's correlation ids come with it.
  - Auth: password logins are observable — WARN on a failed password and on the
    rate limit, INFO on success, and a distinct ERROR when `Bun.password.verify`
    throws (a corrupt BRAIN_UI_PASSWORD_HASH is no longer reported as a wrong
    password). Failures land on the same `auth.failures` counter passkeys use.
  - Request logging now runs through the observability layer (method, path,
    status, duration; no query strings or bodies) instead of hono's raw-console
    `logger()`, so BRAIN_UI_LOG_LEVEL governs it; `/api/health` is skipped.
  - `/api/health` performs a SELECT 1 liveness probe of the app database and
    answers 503 `{"status":"unhealthy"}` when it fails — the Docker healthcheck
    no longer reports healthy over a wedged SQLite handle.
  - The dead `log?` seams (graph/files/share/render/models routes, settings,
    keyterm builder, share staging, the backend registry) actually receive a
    logger from `createApp`, and session-catalog write failures WARN with the
    session id instead of being swallowed.
  - New `recordCronRun(db, jobName)` export lets an external scheduler (the
    container crontab in the shipped deployment) record runs into `cron_runs`,
    so `/api/status`'s `cronJobs` reflects what actually ran.
  - WebSocket: the upgrade handlers gained `onError` (WARN + `ws.errors`
    counter), and broadcast send failures count on `ws.frames.dropped` with
    reason `broadcast_send_failed`, direction `outbound`.
  - Backends take an optional minimal `log` callback (no OTel dependency):
    the Claude backend routes its unparseable-confirmBashPatterns warning
    through it (console.warn only when standalone), and the pi backend's
    resource-loader fallback — which silently dropped the chat-surface
    system-prompt append — now says so.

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
  - @schlessera/brain-ui-sdk@0.17.0
  - @schlessera/brain-render-template@0.17.0

## 0.16.0

### Minor Changes

- a7362e1: Move the client half of the wire protocol into the SDK, and validate both
  directions.

  `ui-sdk` described itself as owning the protocol while its `./client` subpath
  held only two registries: the actual transport was `ui-react`'s
  `ws-client.ts`, which cast every inbound frame, and dispatch handled 15 of the
  16 server frame types inside a React hook. Any non-React consumer — a CLI, a
  mobile shell, an integration test — reimplemented reconnection, framing and
  validation from scratch.

  - **`parseServerMessage`** validates server→client frames, with one schema per
    member bound to its interface by `satisfies` so the two cannot drift. The
    receiving policy is softer than the server's on purpose: a frame that fails
    is DROPPED and reported, never thrown, because the protocol is additive and a
    client that hard-fails an unrecognised frame turns every additive server
    change into a breaking one. Unknown keys survive the boundary.
  - **`BrainUiClient`** (`@schlessera/brain-ui-sdk/client`) is the transport:
    the same backoff and `reconnectNow` as before, plus validation,
    `server_hello` capture — so `protocolRev` and capabilities are readable
    rather than advisory — and `turnId` echo on turn-scoped replies, which finally
    gives the host's echo verification something to verify. A `socketFactory`
    option makes it testable with no network.
  - **`ui-react`** keeps every store write and becomes a handler set.
    `ws-client.ts` is deleted; `handleServerMessage` and `runStateForFrame` keep
    their signatures.
  - **`error` frames are no longer dropped outside a turn.** The old handler only
    appended to a streaming transcript, so an error between turns went nowhere —
    no console, no store, no UI. `useConnectionStore` gained `lastError`, and
    protocol-level drops land there too.
  - **A real-socket integration test** drives `BrainUiClient` against a real
    `createApp()`, closing the ROADMAP item about the auth boot refusal never
    being exercised through a socket. It is also the first test that would catch
    a client/server protocol drift, since both shipped implementations are on
    opposite ends of it.

  The frame parsers no longer use Node's `Buffer` — they accept
  `string | ArrayBufferView | ArrayBuffer` and measure UTF-8 length with
  `TextEncoder`. Both parsers now run on both ends of the socket, and the client
  end is a browser bundle; the build caught this the moment `ui-react` imported
  the SDK client.

  `turnId` is still not REQUIRED — that is a protocol-rev change with a
  deprecation window, deliberately out of scope.

- 3bfae80: Add swappable observability consumers, and instrument the WebSocket frame path.

  The producing side is the standard OpenTelemetry API — `logger.emit()`,
  `counter.add()` — so instrumentation is written once and stays portable. The
  consuming side is ours: a console consumer for production, a recording
  consumer for tests, an in-memory meter that `/api/status` reads. Choosing where
  reports go is an argument, never a change to instrumentation.

  `createApp({ observability })` and `new WsHost({ observability })` take one by
  injection, defaulting to the console consumer (WsHost defaults to silence, so
  an embedder gets no surprise stream on stdout). Nothing requires the
  OpenTelemetry globals; `installGlobally()` exists for code that cannot be
  handed an argument and returns a restore function, so a test cannot strand a
  sink for the next one. Two apps in one process report separately.

  `createRecordingObservability()` is the test surface: `logs.find({ scope,
severity, body, attributes })`, `metrics.value(name, attributes)`,
  `metrics.total(name)`, `metrics.snapshot()`. It is the same in-memory meter
  production uses, so an assertion is about the real recorder rather than a
  double. `createWsHandlers(host)` was split out of `createWsUpgrade` so a test
  drives the actual frame path without an HTTP server.

  Three holes are now instrumented. A `parseClientMessage` rejection was answered
  to the client and never logged — the inbound validation already shipped had no
  observability at all. A handler that threw sent `INTERNAL_ERROR` and discarded
  the cause. Both now emit, and dropped frames land on a `ws.frames.dropped`
  counter split by reason, exposed on `/api/status` next to `cronJobs`. Reported
  detail is always a bounded token, never the frame body, which is
  caller-supplied and capped at 12 MB.

  `@opentelemetry/api` is caretted (stable 1.x, zero dependencies).
  `@opentelemetry/api-logs` is pinned EXACT: the logs API is 0.x. That was
  measured rather than assumed — the producing surface is unchanged across
  0.57 → 0.221 and the global handshake is keyed on a compatibility constant that
  has stayed at 1, so mixed copies interoperate. The churn is in
  `@opentelemetry/sdk-logs`, which is precisely the package these consumers
  replace and which is not a dependency.

- 794c54c: Report through the observability layer instead of `console`, and make the
  threshold configurable.

  All 31 `console.*` sites in this package now emit through the injected
  `Observability`: structured, severity-filtered, assertable in a test, and
  routable somewhere else later without touching a call site. A test enforces
  it — AST-based, so the shell command inside an auth error message that
  contains the literal text `console.log` does not trip it. The console consumer
  itself is the one exemption, and the test asserts that exemption is still real
  so the list cannot rot.

  `BRAIN_UI_LOG_LEVEL` (default `INFO`) sets the console consumer's threshold. An
  unrecognised value falls back rather than throwing: a typo in a log level must
  not be why a server refuses to boot, and silently emitting nothing would be
  worse than emitting too much. The two security-critical boot messages —
  unknown `AUTH_MODE`, and `AUTH_MODE=none` deliberately permitted on a
  non-loopback host — emit at ERROR so a log threshold can never be the reason
  nobody saw them.

  Failed passkey ceremonies now increment an `auth.failures` counter split by
  reason and ceremony, alongside the log. A rate of those is what distinguishes
  one fumbled login from someone working through a list, and it was not
  recoverable from a log line nobody tails.

  Observability is constructed first in `createApp` — before the auth validation
  that can refuse to boot and before the migration runner — so nothing that can
  report is built before somewhere to report exists.

- 7ea32f7: Meter inbound WebSocket frames, and make `turnId` enforceable via a rev-3
  handshake.

  **Rate limiting.** Frames were size-, cardinality- and depth-bounded but not
  metered, so a flood of individually valid frames was unbounded behind the auth
  guard. Each connection now gets a token bucket — `BRAIN_UI_WS_RATE` (default 20
  frames/sec) and `BRAIN_UI_WS_BURST` (default 60), with `0` disabling it. A
  bucket rather than a fixed window because the real traffic is bursty: opening
  the app fires several frames at once and an approval storm is a dozen in a
  second, both legitimate. The bucket lives on the socket, not in a map keyed by
  something a peer controls — that map is itself the memory-exhaustion bug a rate
  limiter is supposed to prevent. Metering runs BEFORE parsing, since parsing is
  most of the work being bounded, and refusals land on the existing
  `ws.frames.dropped` counter under `reason: rate_limited`.

  **Protocol rev 3.** `turnId` could not be made mandatory because there was no
  client→server handshake: a host could not tell a current client from a
  two-year-old one, so enforcing would have broken every tool approval in older
  UIs. `client_hello` fixes that — a client declares its revision, and a host
  applies rev-3 rules only to connections that declared rev 3. Clients that send
  no hello are treated as rev 2 and keep today's tolerance indefinitely. This is
  therefore additive: no existing client changes behaviour.

  **A bug in the previous release's turnId echo is fixed here.** `BrainUiClient`
  tracked "the most recent turn id seen", which is correct with one session and
  wrong with two: a delta from session B arriving between session A's approval
  request and the user answering it made the reply carry B's id, the host refused
  the mismatch, and A's turn waited for an approval that could never be accepted
  — invisible until the ten-minute timeout. Turn ids are now tracked per request
  id and consumed when the reply goes out.

- 0fc9c44: Fix the five rough edges carried over from the extraction review.

  They were ported verbatim and never re-verified. All five were still real, and
  every one fails silently — which is why they survived: nothing errored, data
  just went missing or appeared in the wrong place.

  - **A follow-up sent mid-stream dropped every delta that followed it.**
    `mutateLastAssistant` indexed the END of the buffer, so once the user's
    second message was appended the still-streaming assistant message was no
    longer last, `role === "assistant"` failed, and each write was discarded. The
    turn kept running and its output stopped appearing. It now finds the last
    ASSISTANT message.
  - **Draft adoption could bind to another turn's session.** A client starting a
    conversation has no session id, so it adopted the first `session_info` or
    `result` for an unknown session — possibly an older background turn's, or
    another client's. `chat_message` gains an optional client-minted `draftId`,
    echoed on `session_info`, and adoption requires a match. Additive: a server
    that does not echo it falls back to the previous behaviour rather than
    leaving the draft unbound.
  - **The file store showed one file's content under another's name.** Two rapid
    clicks raced and the SLOWER fetch won. Both the success and error paths now
    drop a response for a path the user has already navigated away from.
  - **`whatsup` could deadlock.** stderr was only drained after
    `await proc.exited`, so a child that filled the pipe buffer blocked on write
    and never exited. It is drained concurrently with stdout now.
  - **The SPA fallback 404ed deep links from an absolute static root.**
    `serveStatic({ path })` resolves against the process cwd, so
    `join(staticRoot, "index.html")` only worked when `staticRoot` was itself
    cwd-relative — true of the shipped layout, not of an embedder passing an
    absolute directory. The fallback serves the file directly now.

### Patch Changes

- Updated dependencies [a7362e1]
- Updated dependencies [7ea32f7]
- Updated dependencies [0fc9c44]
  - @schlessera/brain-ui-sdk@0.16.0
  - @schlessera/brain-render-template@0.16.0

## 0.15.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.15.0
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

- @schlessera/brain-ui-sdk@0.14.0
- @schlessera/brain-render-template@0.14.0

## 0.13.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.13.1
- @schlessera/brain-backend-claude@0.13.1
- @schlessera/brain-render-template@0.13.1

## 0.13.0

### Minor Changes

- e7e0092: Bound a session's follow-up queue by bytes instead of by message count

  `MAX_SESSION_QUEUE = 5` was a placeholder with no reasoning behind it, and it
  measured the wrong thing: a queue of five sentences and a queue of five
  four-image messages differ by roughly 50 MB, and only the second is a problem.
  Every queued entry is held in the host process (attachments still base64) until
  its turn runs.

  - **20 MiB warns, 50 MiB refuses.** Past the warn mark the message is still
    accepted and the `queued` status carries a `detail` note saying how much is
    parked; the server logs it too. Past the hard cap it is refused with
    `SESSION_QUEUE_FULL`, naming both the parked total and what the rejected
    message needed — an explicit error frame, never a silent drop.
  - **`MAX_SESSION_QUEUE` survives as a depth backstop, raised to 50.** Bytes do
    not bound count, and each entry becomes its own turn: ~500k one-line messages
    fit inside 50 MiB and would run a session for days.
  - `queuedFollowUpBytes` / `queuedBytes` (ui-server `ws/turns`) do the
    accounting, measuring the payload as it arrived on the wire.
  - The client stores the note per session (`queueNotes`) and the session drawer's
    Queued pill turns red and shows it on hover.

  Only affects backends without native follow-up — with `capabilities.followUp`
  (pi) messages go into the running turn and no host queue exists. The default
  Claude backend is the one that queues.

- 2be49b8: Stage an incoming system share on the server

  First phase of making the chat UI a share target on Android: `POST /api/share`
  accepts a multipart share (title, text, url, and up to ten files) and writes it
  to `<brain root>/.brain-ui/inbox/<id>/` alongside a `meta.json` manifest, so the
  agent can read, file and process it as an ordinary chat turn. Nothing enters the
  content repo until the agent decides where it belongs.

  Everything a share carries is attacker-influenced — file names come from
  whichever app invoked the share sheet — and the consumer is an agent with file
  and shell tools, which sets the bar for "sanitized": a name is not safe merely
  because the filesystem accepts it. The staging directory's name is minted
  server-side and no part of the payload is ever treated as a path. Names go
  through an ALLOWLIST — Unicode letters, digits, marks and `._-` — rather than a
  list of characters someone thought to forbid, because `photo$(curl evil).jpg`
  survives any such list and correct quoting by the agent is not a boundary.
  Format characters go too: bidi overrides, zero-width spaces and the Unicode tag
  block, from the text fields as well as the names, since all of them are quoted
  into a prompt and all of them are invisible to the human reading it. Names are
  bounded, given an extension from their media type when they have none, and
  de-duplicated rather than overwritten;
  `meta.json` is reserved — case-insensitively, since on macOS and Windows
  `META.JSON` and `meta.json` are one file — and the length bound counts UTF-8
  bytes rather than characters, because a filesystem component limit is a byte
  limit and a hundred CJK characters are three hundred bytes.

  Caps (`SHARE_MAX_FILES`, `SHARE_MAX_FILE_BYTES`, `SHARE_MAX_TOTAL_BYTES`,
  `SHARE_MAX_TEXT_BYTES`) are counted off the request stream rather than trusted
  from `content-length`, which HTTP/2 and chunked encoding omit entirely, then
  again against each part's claimed size and once more against the decoded bytes.
  A share is staged into `.<id>.partial` and renamed into place only once
  `meta.json` is written, so the agent cannot observe a half-written share even if
  the process is killed mid-write — which `try`/`catch` cleanup cannot cover. One
  unwritable file is recorded as `skipped` rather than losing the other four.

  Two fields that reach the agent are now validated rather than passed through: a
  `url` that is not http(s) is demoted to plain text, because the filing skill
  dereferences that field and `javascript:`, `data:` and `file:///etc/shadow` all
  arrive as plausible strings; and a media type that is not a media type becomes
  `application/octet-stream` instead of being quoted back into the prompt at
  whatever length the sender chose.

  `POST /api/share` also refuses a cross-site request. Every other state-changing
  route here reads JSON, which forces a preflight and is CSRF-safe by accident; a
  multipart POST is CORS-simple and gets no preflight, and under
  `AUTH_MODE=tailscale` the credential is the source IP, so no SameSite flag
  applies either. Concurrent intakes are capped, the inbox is capped at
  `SHARE_MAX_STAGED` shares, and the prune sweep is debounced instead of running
  on every upload. A failure mid-write removes the partial directory. Staged shares older than `SHARE_STAGING_TTL_MS`
  (7 days) are pruned opportunistically on each intake, and `pruneShareStaging()`
  is exported so a deployment can also sweep at boot.

  `template/.gitignore` now ignores `.brain-ui/`, which it never did — so a
  generated brain repo would have staged a share (and the keyterm and model
  caches) into git on the next `git add -A`.

  The route is mounted behind the auth guard, which is the whole defense for
  something that writes into the brain root — a wiring test now asserts it.

  A second, public route answers `POST /share-target` when no service worker was
  there to intercept it (evicted, storage cleared, or installed before the worker
  activated) with a redirect into the app instead of a bare 404 — the SPA fallback
  is GET-only, so without it the user gets a raw error page inside the app window.
  It reads no body and must stay outside the guard: a share navigation is
  cross-site, so the SameSite=Strict cookie is absent by construction.

  The service-worker share-target handler, the client intake, and the manifest
  entry in the deployment shell follow in later phases.

### Patch Changes

- Updated dependencies [2be49b8]
- Updated dependencies [2be49b8]
  - @schlessera/brain-ui-sdk@0.13.0
  - @schlessera/brain-backend-claude@0.13.0
  - @schlessera/brain-render-template@0.13.0

## 0.12.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.12.1
- @schlessera/brain-backend-claude@0.12.1
- @schlessera/brain-render-template@0.12.1

## 0.12.0

### Patch Changes

- Updated dependencies [4281c59]
  - @schlessera/brain-ui-sdk@0.12.0
  - @schlessera/brain-backend-claude@0.12.0
  - @schlessera/brain-render-template@0.12.0

## 0.11.0

### Minor Changes

- 604abbc: Add a mask bridge: the reader paints the region an image edit applies to

  Masked inpainting needs someone to point at part of a picture, and there is no
  server-side substitute for that. This mirrors the existing location bridge: the
  agent calls `mcp__brain-ui__request_image_mask`, the browser opens a canvas over
  the image, and the painted PNG comes back over the socket.

  - **ui-sdk** — `mask_request` / `mask_response` / `mask_error` frames, validated
    at the boundary with the same decoded-byte budget as a chat image, plus
    `BackendBridge.requestMask`.
  - **ui-server** — pending-mask state on the turn coordinator, the bridge method,
    and inbound routing. Cancels reject the promise like every other pending
    interactive request, so a disconnect mid-paint fails the tool instead of
    hanging the turn.
  - **ui-react** — a `MaskEditor` modal: paint with a sized brush, undo, clear.
    Strokes are drawn on a capped working canvas and rescaled to the source
    image's true pixel dimensions on export, so a mask drawn on a phone lines up
    with a 4K original. Painted pixels export as fully transparent, which is the
    convention the edit endpoint reads.
  - **ui-backend-claude** — the tool, auto-allowed like the other bridge tools
    (the editor itself is the approval), and a system-prompt line telling the
    agent to ask rather than guess coordinates.

  The mask is written next to its image and the path returned, because what
  consumes it is `brain image --mask <path>`.

- cdfa039: Raise the preview, upload and share size limits to match the frame budget

  The socket already accepts ~12MB inbound (brain-ui sets `maxPayloadLength` to
  `MAX_CLIENT_FRAME_BYTES + 64KB`), but the limits layered above it were never
  lifted to use that headroom. Worst case today was 6MB decoded — about 8MB once
  base64 inflates it — against a 12MB frame.

  - `MAX_IMAGE_BYTES` 2MB → 4MB. This mostly governs GIFs: everything else is
    downscaled to 1568px and re-encoded to JPEG client-side, landing far below
    either number, while a GIF passes through untouched so its animation
    survives.
  - `MAX_TOTAL_IMAGE_BYTES` 6MB → 8MB, which is ~10.7MB base64 and still leaves
    the JSON envelope room inside the 12MB frame.
  - `FILE_SIZE_CAP_BYTES` 5MB → 10MB for the JSON preview path. Raw bytes
    (`?raw=1`) stream from disk and were never bounded by it, so this only ever
    affected text previews.
  - Render/share content 512KB → 4MB. That bound predated inlined assets: a
    shared document carries `data:` image URIs and pre-rendered mermaid SVGs,
    which pass 512KB without the prose being long. It is an HTTP body, not a
    socket frame.

  Left alone: `MAX_WS_MESSAGE_BYTES` (512KB, server → client). That one bounds
  what the browser renders and what reverse proxies will pass, which is a
  different risk than what the user can send.

### Patch Changes

- Updated dependencies [604abbc]
- Updated dependencies [cdfa039]
  - @schlessera/brain-ui-sdk@0.11.0
  - @schlessera/brain-backend-claude@0.11.0
  - @schlessera/brain-render-template@0.11.0

## 0.10.0

### Minor Changes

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

### Patch Changes

- Updated dependencies [50f6ec7]
  - @schlessera/brain-render-template@0.10.0
  - @schlessera/brain-ui-sdk@0.10.0
  - @schlessera/brain-backend-claude@0.10.0

## 0.9.0

### Minor Changes

- 1f7e6a3: Added: mermaid diagrams get their own share menu (PNG / PDF / SVG / source) and a
  full-screen pan-and-zoom viewer, opened by tapping the diagram.
  Added: a chat-surface brief appended to the agent's system prompt —
  `buildSystemPromptAppend({ client, tools })` — covering diagrams, `<share>`
  blocks, wikilinks, raw-HTML and tool-narration rules, the ask-user and location
  tools, and what the reader's device can do. Each backend declares its own tool
  names (pi has no location tool), and both take a `systemPromptAppend` option to
  override the whole brief.
  Added: `chat_message` frames carry an optional `client` field
  (`ClientEnvironment`: form factor, touch, standalone, camera, microphone,
  geolocation, share sheet, viewport, locale, timezone), feature-detected in the
  browser and validated strictly at the boundary. The Claude backend rebuilds its
  system-prompt append per turn from it.
  Changed: diagrams render in a theme built from the app's own tokens instead of
  mermaid's stock dark/neutral themes; exports use the matching light theme.
  Changed: `MermaidTheme` is now `"dark" | "light"` (was `"dark" | "neutral"`),
  `ShareMenu`'s `renderTrigger` also receives `status` and `icon`, and the
  server-internal `handleChatMessage` takes an options object.

### Patch Changes

- Updated dependencies [1f7e6a3]
  - @schlessera/brain-ui-sdk@0.9.0
  - @schlessera/brain-backend-claude@0.9.0

## 0.8.0

### Minor Changes

- 2868ba6: Mermaid diagram support across all render surfaces.

  - ` ```mermaid ` (and ` ```mmd `) fences render as diagrams in chat messages,
    the markdown file previewer, `<share>` block previews, Write-tool previews,
    and the "What's up" briefing — one hook in `BrainMarkdown`, so every surface
    gets it.
  - Streaming-safe: while a fence is still arriving the raw source shows as an
    ordinary code block; debounced parses (with a 400ms throttle floor) upgrade
    it to a diagram as soon as the source parses, and a failed parse keeps the
    last good SVG instead of flashing an error. Renders are cached, so per-token
    re-renders of a streaming message cost a lookup.
  - Mermaid (~2MB) loads lazily on first diagram; `securityLevel: "strict"` and
    `suppressErrorRendering` are set.
  - Share as PNG/PDF pre-renders fences to inline SVG on the client
    (`inlineMermaidDiagrams`, light "neutral" theme) before `POST /api/render`,
    since the render page runs without JavaScript or network. ui-server's share
    template gained matching `.mermaid-figure` styles.
  - Standalone `.mmd` / `.mermaid` files get a diagram preview (with the usual
    preview/raw toggle) in the file viewer.
  - `BrainMarkdown`'s component overrides are now identity-stable across
    renders, so streaming deltas no longer unmount/remount every code block.

### Patch Changes

- @schlessera/brain-ui-sdk@0.8.0
- @schlessera/brain-backend-claude@0.8.0

## 0.7.2

### Patch Changes

- @schlessera/brain-ui-sdk@0.7.2
- @schlessera/brain-backend-claude@0.7.2

## 0.7.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.7.1
- @schlessera/brain-backend-claude@0.7.1

## 0.7.0

### Minor Changes

- b8cbf72: Knowledge-graph view: `brain graph` command and schema-v8 derived tables
  (metrics, communities, root distances, precomputed ForceAtlas2 layout) built
  at index time; `/api/graph/*` REST endpoints served from read-only brain.db
  access; a full-screen GraphPage with Clusters, Discovery, Local, and
  Maintenance modes rendered via a lazy-loaded sigma.js WebGL canvas.

### Patch Changes

- Updated dependencies [b8cbf72]
  - @schlessera/brain-ui-sdk@0.7.0
  - @schlessera/brain-backend-claude@0.7.0

## 0.6.3

### Patch Changes

- @schlessera/brain-ui-sdk@0.6.3
- @schlessera/brain-backend-claude@0.6.3

## 0.6.2

### Patch Changes

- Updated dependencies [eb0a6ba]
  - @schlessera/brain-backend-claude@0.6.2
  - @schlessera/brain-ui-sdk@0.6.2

## 0.6.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.6.1
- @schlessera/brain-backend-claude@0.6.1

## 0.6.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.6.0
- @schlessera/brain-backend-claude@0.6.0

## 0.5.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.5.1
- @schlessera/brain-backend-claude@0.5.1

## 0.5.0

### Minor Changes

- 2904074: - Added: the model picker is discovered from the Anthropic Models API, so a new
  model appears without an env edit or a redeploy.
  - Added: a Settings screen (Models | Security) to hide models from the picker
    and refresh the list on demand.
  - Added: `BRAIN_UI_MODEL_DISCOVERY` and `BRAIN_UI_MODEL_TTL_HOURS`.
  - Changed: `BRAIN_UI_CLAUDE_PROFILES` is now only for non-Anthropic endpoints
    and for overriding a discovered model.
  - Changed: `useUIStore`'s `securityPanelOpen` / `toggleSecurityPanel` /
    `setSecurityPanelOpen` are now `settingsPanelOpen` / `toggleSettingsPanel` /
    `setSettingsPanelOpen`.

### Patch Changes

- Updated dependencies [2904074]
  - @schlessera/brain-backend-claude@0.5.0
  - @schlessera/brain-ui-sdk@0.5.0

## 0.4.0

### Minor Changes

- 2c42696: Extract the brain-ui deployment into two reusable packages.

  - **New `@schlessera/brain-ui-server`**: Hono app factory (`createApp`) with
    auth (password/passkeys/tailscale/proxy), the WebSocket turn coordinator
    (decomposed into explicit host objects: `WsHost`, `TurnCoordinator`,
    `SessionCatalog`), session catalog with bundled SQLite migrations, brain/
    files/voice routes, and injected seams for the static client build and the
    PNG/PDF renderer.
  - **New `@schlessera/brain-ui-react`**: the chat/files/voice React components,
    stores, and WS transport. The chat store now keeps a transcript buffer per
    session (plus a draft buffer), so background sessions accumulate instead of
    being discarded. Ships prebuilt JS + d.ts, a precompiled `styles.css`, and a
    `theme.css` source entry for Tailwind v4 consumers. Branding copy is
    configurable via `configureBrainUi()`.
  - **ui-sdk**: add `PasskeySummary` to the protocol (REST payload of the
    passkey management routes, previously local to brain-ui).

### Patch Changes

- Updated dependencies [2c42696]
  - @schlessera/brain-ui-sdk@1.0.0
  - @schlessera/brain-backend-claude@1.0.0
  - @schlessera/brain-backend-pi@1.0.0
