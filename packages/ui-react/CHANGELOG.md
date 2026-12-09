# @schlessera/brain-ui-react

## 0.45.1

### Patch Changes

- Updated dependencies [bcb1055]
  - @schlessera/brain-ui-kit@0.45.1
  - @schlessera/brain-ui-sdk@0.45.1

## 0.45.0

### Minor Changes

- 087ffdd: **Breaking (types, #3389):** `pong` is no longer a frame a consumer can handle. `BrainUiClient` answers its own liveness probes and never handed a `pong` on, so `ServerFrameHandlers` (from `@schlessera/brain-ui-sdk/client`) is now keyed on the new `ConsumerServerMessage` union, which is every `ServerMessage` except `ServerPong`, and its `onAny` receives a `ConsumerServerMessage`.

  Migration: delete any `pong` handler you pass in `handlers`; it was never called. A consumer that types its frame handling as `ServerMessage` keeps compiling. To call such code from `onAny`, nothing changes, because a `ConsumerServerMessage` is a `ServerMessage`. Code that switches exhaustively over the frames a handler receives can drop its `pong` case.

  Nothing changes on the wire. The host still answers `ping` with `pong`, and `ServerMessage`, `ServerPong` and `parseServerMessage` still include it.

  In `@schlessera/brain-ui-react`, the server-frame handler map is now the only router for the voice conversation's own frames: `dialogue_history`, `tool_resolution` and the six `conversation_*` frames reach the conversation client through their map entries, not through its prefilter. The conversation client (`root.connection.conversation`) gains `receive(frame)` for those frames, and `frame()` now passes them through unchanged. Its `permissions` gains `resolution(frame)` for `tool_resolution`, which `permissions.frame()` no longer reads. Nothing changes for the person using voice.

- be9f6f4: Choose the default live-conversation service in Settings › Voice (#3616).

  - **Server.** `createApp` accepts `conversationProviders` (several live services) and `defaultConversationProviderId`; `conversationProvider` still means a list of one. Startup fails on both options, duplicate ids or a default that is not registered. `GET`/`PUT /api/settings/voice`, shared with the persona selection, add a top-level `defaultProvider`/`revision` pair for the brain-wide default with its own revision. Writing has its own owner-only guard: the owner's password or passkey session or the ambient human; anyone else gets 403 with an empty body. Unknown ids are 400 `LIVE_PROVIDER_UNKNOWN`, stale revisions 409 `LIVE_SETTINGS_CHANGED`.
  - **Wire.** `server_hello` adds `conversationProfiles` and `liveDefault`, and sends `conversationProfile` only while a service is effective, so a single-provider host is unchanged. A save sends `live_settings` to open connections. `conversation_start` accepts `providerId`, which must equal the disclosed profile's; `conversation_opened` adds `providerSource`.
  - **Selection.** A Start uses a one-time pick, else the saved default if it is still registered, else the host default or the only service when nothing is saved. A saved default that is no longer registered requires an explicit pick and is never replaced by the host default. A save applies from the next explicit Start; a running conversation and its reconnects keep their service. Nothing probes a credential, and saving opens no provider, microphone or history.
  - **App.** Settings › Voice gains the Live service group (kit `LiveServiceSettings`), and the pre-Start disclosure sheet offers the one-time pick when several services are usable or the saved default is unavailable.

- e3bf372: Live conversation gains personas (#3617). A persona is Markdown at `_voice/personas/<id>.md` in the brain, with a name, one voice per live service and plain-text speaking-style instructions; Settings › Voice lists, edits and selects them, and the built-in Standard keeps today's exact behaviour. New owner-only routes `GET/POST /api/voice/personas`, `GET/PUT/DELETE /api/voice/personas/:id` and `GET/PUT /api/settings/voice` use sha-256 file revisions and a separately revisioned `voice.live.persona` setting. `LiveConversationProvider` gains optional `voices`, `defaultVoice` and `personaInstructionBytes` (mirrored on `ConversationProfile`, outside the Start disclosure echo), `LiveConversationOpenOptions` gains `persona`, `server_hello` gains `livePersona`, a new `live_persona` frame pushes changes, and `conversation_start` gains `personaRef` with an explicit one-time `voice: "default"`. Each conversation freezes its persona at Start; GPT-Live caps instructions at 2,000 UTF-8 bytes and Gemini Live at 6,000, refusing Start rather than truncating. Core now excludes `_voice` from the content index by default, so existing brains drop persona files from search on the next `brain index`.
- 95a68ef: Pi's web tools now run on the host. Wherever the pi backend is configured, the server starts a trusted web executor for each conversation that uses them: the pinned upstream `pi-web-access` 0.41.0 extension in a real Pi SDK session, now a dependency of the pi backend. That process loads only that extension, with empty settings, in a fresh private directory beside the UI database. It reads a sanitized copy of the host's `web-search.json` and gets the catalog providers' API keys from the host environment. Nothing reaches the worker. The copy turns off the extension's workflow, curator, summary, media, GitHub-cloning, command and browser-cookie paths, and removes every `!command` credential, which the host never runs. The directory is removed when the executor ends, and one that dies is replaced on the next call.

  `GET /api/web-search` reports what the web tools do not offer, as `unavailable`, and marks a provider whose stored key is a credential command with `keyIsCommand`. Such a key no longer counts as a credential, so it cannot enable a provider. The Settings card lists the unavailable features, and the Pi system prompt names them for sessions that list the web tools. Pi no longer reads `web-search.json` inside the worker for its brief. `buildSystemPromptAppend` accepts `webTools: true`.

- 4a8c43f: Live conversation opens on the Start card (#3698) instead of the pre-Start disclosure sheet.

  - **Card.** The kit `StartCard` names the service Start would open, lists the full former disclosure behind "What's shared", and holds the Service row and the persona list. Change appears only when two or more services are usable, applies to this conversation only and is never saved; an unavailable saved service needs an explicit Choose. Picking a persona also saves it as the default.
  - **Recovery.** A persona with no voice on the service names the default voice; a saved voice the service no longer offers blocks Start until "Use the default voice this time"; instructions over the service's byte cap block Start; an unusable persona file offers "Use Standard this time". The one-time choices go into the Start's `personaRef` and are not saved.
  - **Client.** `choosePersona(ref | null)` records the persona this entry's Start sends, and `personaChoice` is in the client state. A refused first Start lets the card pick a service or persona again.
  - **Kit.** The Service row's key and Change/Choose link no longer break mid-word at 320px.

- 8da7182: The host GitHub tools' results now render as the dedicated ui-kit GitHub components instead of raw tool output, on every backend and under every spelling of the tool names:

  - **Reads:** an issue or pull request read and an issue search render as their own components.
  - **Writes:** the issue and comment tools show exactly what will be posted on their approval card, then the posted object, or why nothing was posted.

  The mapping is honest:

  - Absent checks, unknown review states and deleted authors read as absent.
  - Every direct GitHub link is re-checked with the tool contract's validator before it renders.
  - Avatars come only from the brain's own avatar route.

  On-demand parts of a pull request or issue (earlier comments, commits, files, checks, line comments) load only when the reader asks. They load through the session's detail route, show their loading, empty, error, rate-limited and unavailable states, and never reach the model.

- 60d7967: A safety-recording failure now restricts only what it puts at risk, and the host recovers by itself (#3812, #3810).

  - **One turn, before delivery.** A failed safety begin, or a refused record of a tool's input before the tool runs, refuses only that turn with the new `SAFETY_RECORDING_UNAVAILABLE` error. The chat and the brain stay usable. When the refusal is for spent room, it says what to do: start a new chat (`safety_recording_chat_full`), or that retrying won't help (`safety_recording_brain_full`). Room that running turns or pending writes still hold is a plain retryable refusal.
  - **One chat, after delivery.** Lost evidence marks only that chat with a permanent `recording_failed` gap. That includes a tool result whose record fails or whose report the host refuses: the runtime may already keep it in its session. Stopping a turn while a tool runs still records that tool's result. Every tool call the host admits owes its result's record until that record is written or the call is proved never to have run. Only one thing proves that: the host's own denial (for example a denied permission card) of the only call ever admitted under that id, with no allow before it. So a call whose result never arrives (a turn stopped before the runtime reported it, or a server that died mid-tool) leaves the gap, and so does a call refused any other way. A denied permission card leaves the chat as it was. A permission grant is never usable before the host's last check of the call has passed. A turn's end waits for a result record already under way, and a result's record and its settlement are written together. The chat keeps running under its tainted policy; other chats are untouched.
  - **The brain, only when the evidence store cannot take a scoped fact.** New turns still run, restricted, each with a permanent gap written before anything is sent. The server keeps retrying and clears the latch itself once the gaps are durable and every turn that predates the latch has ended, including one begun restricted under an earlier latch. A turn is refused only if even its restricted start cannot be written (`safety_recording_paused`).
  - **Boot** resolves a set latch and pending reservations automatically instead of refusing every turn.
  - **Diagnosable.** Each latch keeps its first cause and a count in the database, logs one structured line, and is shown to the owner as `safetyRecording` on `/api/status`, also while only the server process holds it (`cause.durable: false`). Errors are no longer all labelled `capacity`. Every recovery is recorded with who or what ran it.
  - **Owner fallback.** `POST /api/status/safety-recording/recover` runs the same recovery when nothing is open.
  - **PWA.** A message refused this way says that safety recording failed, is paused, or has no room left and what to do, instead of "The brain refused this message."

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

- 969a020: A GitHub comment's approval card now says who would post the comment and whether it goes on an issue or a pull request, when the host can verify each:

  - **Who posts it:** the account the host's GitHub tools credential posts as. The host looks it up for that same credential and never shows one credential's account for another.
  - **Where it goes:** the target's kind, read from GitHub for the card's own repository and number. This lookup asks the turn's data routing first, as a read does.
  - **When the host cannot verify a fact:** the card shows "The host's GitHub account" and `owner/repo #number`, with no kind and no link. It never shows `@ghost` or a guessed kind, and the approval works as before.

  These facts are only shown on the card. The approved content, the check that the approval was not edited, the tool's result and what the model sees are unchanged.

  - **Wire and server SDK:** `tool_approval_request` and `PermissionRequest` gain the optional `display` field (`ApprovalDisplay`).
  - **Kit:** `GitHubComment` in `preview` accepts no `author`, shows its whole draft and keeps the "Brain's draft · not posted" caption. `GitHubRef` accepts `kind: null`.

- a94e8f0: A hosted sync whose pull changes `context/policies/governance.md` no longer fails every time until the upstream commit is reverted (#4256). It publishes nothing and opens a review of the incoming policy, which the owner approves or declines in the sync panel. Approving writes exactly the incoming bytes through the existing policy writer, and the next sync completes. Declining writes nothing. `POST /api/brain/sync` sends a new `policy_review` frame and ends with `reason: "policy_review"`, and `POST /api/brain/sync/policy/:turnId/:requestId` takes the owner's `{ approve }`. A scheduled sync opens no review and names the waiting change. Any other refused tier A change keeps its refusal, and the message now says to revert the upstream commit, or, for a policy file, to change the policy in chat.
- 38f0903: Add host-clock `review.expired` to `/api/trust-settings/*` operation responses (`TrustOperation["review"]["expired"]`) and stop trusting browser `Date.now()` to classify trust-settings reviews as expired (#4432). A dispatched save now stays uncertain when the browser clock is ahead of the host or when an older host omits `review.expired`, until host evidence proves expiry or publication. Readable owner downgrades (`mutationAllowed !== true`) during `committing`, `uncertain`, or `receipt-lost` now drop private review bytes while preserving the receipt request ID so "Check save receipt" becomes available again when owner authority returns without replaying the save.
- 69b51f1: The host now decides tool attribution for safety inputs. Its collector notes every tool name it observes under each tool-use ID of a turn, nested calls included, and the collection's end stores which IDs carried two names. Session safety history readers that opt in (`attribution=1`, or `includeAttribution` on `safety_read` when the server advertises `sessionSafetyAttribution`) receive `attributionUnknown` in the projection, and the safety review shows the action as unknown. Past 8 reused or 2,000 tracked IDs the whole turn reads as unknown. A turn never checked (from before this release, or ended by a restart) reads as before. The field is display-only and never changes enforcement. The client no longer infers attribution from its own transcript.
- 8688349: Retain fetches proved refused before execution as audited attempts and exclude them from unresolved inputs. Safety history clients can opt into their explicit non-delivery state.
- 797734a: Settings panes can use desktop width (#4538). Storage, Models, Modules and Skills are wide panes: they grow past the 720px column to a 1200px cap, and their grids stack by the pane's own width, one column below 560px and as many 260px columns as fit above it. Intros, help text, banner text and empty-state copy keep a 68ch reading measure. Models shows each model's picker switch beside its name, with the effort and billing choices below it. Appearance & input, Voice, Accounts, Security and Devices & agents are unchanged.
- 2071c08: The Storage pane's "Available space over time" chart draws the server's storage events timeline (`GET /api/storage/events`, #4541) beside its own markers (#4548). Warning starts, severity steps, recoveries and ends, owner refusals and their resolutions, scope changes and maintenance runs appear at the server's times, each with its own words and tone, numbered in time order for the selected volume and tier so the event list matches the chart. An event both sources report appears once: a maintenance run is matched to its latest receipt by receipt id and phase, never by time, and a finished run is one marker. The timeline is read with history and continued with `since`; a kind the server paused is a note under the chart, not an error. An older host's 404, or any failed read, leaves the chart with its own markers and no error banner. A warning that opened before the host recorded events has no start marker, as #4541 records no start for it.
- 2a0a73d: Settings › Storage is recomposed from the kit's storage components. One mono status line and an Alerts row head the pane; a banner appears only when a volume is Low or Very low; each capacity is a named volume card (never added together) that selects the "Available space over time" chart, with one dashed line per qualified window and the exact endpoints behind "Measurements behind this chart". "What's using space" shows the map and the ranked list side by side, stacking when narrow, with an All · Brain · App · Operator switch; unknown sizes are `?` rows, and a hard-linked alias is listed as "Shared · counted once". "Find large files" is the pane's one primary button and switches that section into a filter mode with its own focus and announcement rules; Back to overview asks before discarding a selection. The review, removal, receipt and Undo journey is unchanged. Maintenance is a "Free up space" tool list, and every caveat the old pane printed inline is in "About these numbers". The "Use list only" switch is removed: the list is always present.
- 7205b47: A turn the host itself stops is no longer reported as "Turn timed out", and the tool it interrupted no longer reads as the user refusing it (#4565). When the host stops a turn because it could not record the turn's safety checks, its changes, an approval's outcome, the chat's inbox shares or its network requests, the turn's Activity run ends as an error naming that cause, its cancelled result carries `outcomeDetail: "host_stop:<cause>"` and its status says "Stopped by the host". The conversation shows a "Stopped by the host" notice that says why and what to do next, and the interrupted tool shows that the host stopped it. The model still receives the runtime's tool text unchanged. A host stop no longer records a timeout; the host's time limit still does.
- a253eee: Keep the device screen awake during all dictation modes and live voice conversations using the Screen Wake Lock API (#5007).

  - **Shared controller.** Added `createScreenWakeLock` in `packages/ui-react/src/voice/screen-wake-lock.ts` to request `navigator.wakeLock.request("screen")` when visible, re-acquire on `visibilitychange` return, release sentinels that resolve after cancellation or a newer generation, and degrade silently when unsupported or rejected.
  - **Dictation.** Moved wake-lock ownership from `DeepgramClient` into `useDictation` / `dictation-capture`, covering Deepgram, Gemini Live, Web Speech, and custom registered ASR clients while listening and releasing on Done, Cancel, silence timeout, provider-ended stop, auth-lock, superseded start, and unmount.
  - **Live conversation.** Held the screen wake lock in `createConversationClient` while a started conversation is active (including across Mute and transient reconnects), releasing it on Leave, dispose, principal change, disclosure/persona invalidation, and stopped/failure transitions.

- ee281ee: A chat's policy state is a disc at the top-left of the transcript, and every review happens in the one panel it opens (D59, #5095, #5096, #5097). The disc shows normal policy, inputs to review (with a count), recording, restricted for this chat, unknown and Strict at every width, including from 1280px beside the Sessions pane. The panel says why, what a restriction does, lists every input waiting for review oldest first (including inputs no tool step draws), and has the accepted history, the chat's Governed or Strict profile and its limits, a link to trusted sources and what the record covers. Accept reviews one input at a time through the same request as before, with an in-place confirmation and the optional future-origin rule review; focus moves to the next input. Show in chat opens the message window as far as the input and focuses its step. A tool step's shield stays as a mark and opens the panel at its inputs; its own popover is gone. The safety summary is no longer the first row of the transcript, the profile and limits leave the model picker, and the wording is "Accept" and "Accepted by you" instead of "Mark as safe" and "Marked safe by you". The wire verdict is unchanged.
- 1c4936d: Voice and audio no longer leave timers, handlers or microphones behind, and none of their failures escapes uncaught (#5264). In a live conversation, ended utterances share one finalization timer that serves each at its own two-second deadline, so a quick second utterance no longer orphans the first one's timer and muting or stopping always clears it. The reply audio queue reports more audio than it may schedule to the conversation, which stops speech as it does for an unplayable chunk, instead of throwing out of whatever opened the floor; a flush stops every source even when one refuses, and a refused resume or close of the audio context is not left unhandled. Deepgram dictation fails the take with a network notice when its socket has not opened within 10 seconds or more than about 1 MB of audio waits for it, and on a recorder error; a stopped take detaches its socket and recorder handlers, so no late result, error or close reaches it. Browser speech recognition clears Done's wait bound once the wait ends and detaches its handlers when the take ends. A recording on the device releases the microphone at most 3 seconds after it is stopped, even when the recorder never reports that it stopped; such a recording ends as interrupted, since its last chunk may be missing. For the exported `startLocalCapture`, `LocalCapture.stop`, `LocalCapture.ended` and `LocalCaptureSink.end` now settle at most 3 seconds after a stop, with the reason `interrupted` and no later chunk handed to the sink when the recorder never reported its stop (integration contract, package API: local capture stop deadline).
- 35217d2: Support user-approved Apify Store Actors with once, persistent Actor approval and denial, scoped revocation, and module-facing availability checks. Share observed and estimated Apify costs across Actors and overall budgets, including platform/transfer estimates for catalog-only requests, retain provisional terminal billing liability, and scan arbitrary Actor inputs and dataset output for credential extraction.

  Breaking before 1.0: existing exact-build `actor_grants` no longer admit runs and are not migrated into broader Actor approvals. Approve each Actor again using the new Actor-specific choice. Qualification-profile input/site/output restrictions and the legacy result item/byte truncation settings no longer gate approved Actors. The maintainer ruling is recorded on #3580.

- 248f512: Apify gets one owner section in Settings › Accounts › External services: the provider and charged account, Catalog search and Running Actors modes, approved Actors, the effective limits and today's spend, inline on desktop and a drill-in on phones. Every control proposes the change through the existing policy-change review and changes nothing until the owner approves that exact diff; a lost answer is reconciled, never resent. The Actor run approval shows the exact Actor, build, profile, what is sent where, the charged account, the cap and anything not covered, with Allow once and Deny only. Apify spend appears beside inference in turn cost details and in Activity, as an upper bound until settled and as unknown rather than $0 when it cannot be read; after a local Stop an unconfirmed remote abort stays visible until the host settles it. Internal `GET /api/apify` adds `policy` and `spend`, and two owner routes, `POST /api/apify/policy` and `POST /api/apify/policy/:turnId/:requestId`, carry the edits.
- c82e30a: Show host-owned safety triggers beside their exact tool entries, with honest turn-event fallback, accessible persistent details and owner-only individual review. Keep B/C restricted after reviewing A, retain historical human verdicts, and never replay decisions or replace newer live evidence with a receipt. Add opt-in durable tool correlation while preserving older readers' strict sidecar shape, continuing the approved pre-1.0 change to unconditional restriction.

  Keep last-read safety evidence visible and read-only during reconnect, preserving reading position while requiring a fresh complete snapshot before review controls return.

  Keep safety hints and persistent details on the named anchored-popover layer beneath navigation and destination panels.

- a3395c4: Record client-monotonic turn frame-arrival timings once after host cleanup sends its final idle. Store the first owner-authorized report separately and join it onto lifecycle reads without modifying completed host records. Disconnects and lost reports leave only the measurement absent. Receipt transport has its own bounded routing and rate budget, malformed stored samples degrade only their own measurement, and existing Activity store implementers need not provide receipt support.

  Capture composer Send before snapshot-save waits, retain early lifecycle arrivals, and meter before JSON decoding. Final host idle follows cleanup; it does not wait for a timing commit. Preserve unknown server timing fields and surface stored corruption even after embedded NUL bytes.

  Keep lifecycle timing persistence off the turn's idle path. Only the client that actually dispatches a request may report its saved Send timing. Correlate queue-start announcements before backend identity, read lifecycle snapshots with their sequence consistently, and validate the original stored receipt byte length. Older Activity store implementations remain supported.

  Determine receipt eligibility from in-memory cleanup state without lifecycle I/O on idle. Defer receipt storage behind the turn's persistence queue off the turn path so successful file-backed commits cannot lose their client report. Disqualify a shared request acknowledged before local dispatch, and enforce owner/duplicate and revocation checks while deferred.

  Keep consistent Activity read snapshots off the application writer turn, so even an empty stream pump remains responsive while a file-backed write is pending.

- 7e861bd: Review one finalized trigger with optional future origin or tunnel trust. Show exact policy changes, keep recipient permission independent, and preserve publication/verdict receipts across retries and partial completion.
- f3490fb: The composer's draft status is now a compact indicator beside Attach, replacing the line under the field (#3155). It shows success only once the host acknowledges this exact text with every attached file. Otherwise it shows that the draft is saving, waiting for an upload, offline, unconfirmed, failed or refused. Its tooltip and details carry the facts, with Compare drafts, Open other version, Open Storage, or Check again, which reads the draft once and never saves it. After a reload, a file that was still uploading is named in a dismissible notice instead of coming back as a chip. `BrainUiConnection.drafts` gains `checkSave(draftId)`.

  The kit `Composer` gains an optional `status` slot beside the attach trigger. It is a 44px box that keeps the field's height.

- 1f5c6eb: **Generic composer files (#3155, first slice).** When the host advertises `capabilities.composerFiles`, the composer offers an unrestricted **Files** source with no format allowlist. Desktop shows one Files… action and paste-or-drop guidance, without Photo library or Camera. Phones keep Photo library and Camera beside Files. Picked, pasted and dropped files that are not images upload unfiltered to `POST /api/drafts/:draftId/files`, and the host decides what each one is. Images keep their existing processing.

  - **Chips say what is known.** A chip shows waiting, uploading, waiting for connection, `checking upload…` (no answer yet), upload failed, or the host's refusal (too large, no space). A stored PDF or text file reads `not read yet`. A file without a reader reads `no reader here` and can still be sent. A rejected track reads `not a usable track`.
  - **Lost answers.** A lost answer is uploaded again with the same idempotency key, once automatically on reconnect or with **Upload again**. It never stores a second copy and is never reported as not stored.
  - **Saving and sending.** A stored original becomes part of the draft. It is saved as a `fileIds` binding and reads as saved only once the host acknowledges that revision. Send holds while uploads or that save are pending, then sends `attachmentRefs` with the acknowledged `draftRef`.
  - **Sent messages.** A sent message lists its originals by name, kind and size, with no claim about which contents were read.
  - **Older hosts.** A host without `composerFiles` keeps the previous menu and the tab-only track queue.
  - **API.** `ChatMessage.attachmentFiles?` is additive.

- b77987a: On a host with composer files, a picked, pasted, dropped or camera image is now uploaded as its exact original through the same route as every other file (#3155). The host's detection names it an image, and the composer derives the inline frame from that original, as before. Sent with the message, the frame names its original (`ChatImageAttachment.fileId`), so the agent gets the image to see and the real file to open, charged once. An image past the per-message frame budget, or one no frame can be made of, is sent as its original only and says `not shown inline`. Image originals bind to the draft like other files, so a draft with images now sends through an outgoing snapshot and comes back after a reload. Legacy draft images of existing drafts, and every image on a host without composer files, keep the old inline path. A sent image's row makes no claim about reading.
- b6c330a: The composer has one mic for both voice modes (#3693). Tap it to dictate, as before. Hold it for 0.6 s and the ring fills, then the live-conversation Start sheet opens, with a light haptic where the device supports one. Releasing earlier is a tap, and moving off the mic cancels the hold. Nothing is captured during a hold: no microphone, voice-service connection or history read starts until you pick dictation or press Start. On a keyboard, Enter or Space on the mic dictates and Shift+Enter opens Start; screen readers get a "Talk live…" action. Where live conversation isn't set up, the ring still fills and a notice explains instead.

  The attach menu no longer has a "Live conversation" row, and the paperclip's name is back to "Attach — photo, camera, files". The offline "Record on this device" mic has no hold.

  In `@schlessera/brain-ui-kit`, a `Composer` whose `micControl` comes and goes now updates its field's margin cleanly. Before, removing `micControl` left the textarea without a bottom margin, and React warned about mixing `margin` and `marginBottom`. The field draws the same pixels as before.

- a12515e: Sends are durable outgoing snapshots on a host that keeps them (#3155). On a host that advertises `composerFiles` and `sessionDraftLimits.maxOutgoingSnapshots`, Send writes the message as a snapshot in the same save that clears the composer. A message whose files are still uploading is held and sends once, when they are stored. Held, returned and unconfirmed messages appear as bubbles in the transcript, each with its own status and actions: Cancel, Edit, Delete…, Check, Send again, and Send for a hold restored after a reload, which never sends by itself. A chat holding ten of them refuses another Send and sends nothing. Your text stays in the composer, with a notice and a Show button, and Cancel and the other actions keep working. The notice clears once a slot is free. When another tab or device frees it, the client finds out by re-reading that chat's drafts every 15 s while the notice shows and the tab is visible, and at once on focus, reconnect and hello. `BrainUiConnection.drafts` gains `resendSnapshot` and `sendPaused`.

  `StatusIndicator` gains an optional `announce` prop. `false` renders no live region, so a consumer that announces the change itself isn't spoken twice.

- 4d37694: Sent composer originals now show what the agent read of them (#3155). A sent row reads `not read yet`, `read p. 1–3`, `read`, `partly read p. 1–3`, `read stopped at 1.0 KB`, `no text found · may be scanned`, `couldn't read: password-protected` or `damaged file`, `couldn't read`, `original changed since sending`, or `no reader for this kind of file`. The state comes only from the host's read records (#3589): a session's records are fetched when its view opens and after each reconnect, and each new read updates its row from an `attachment_read` frame. Pages read across several turns are combined. Until the host's records arrive, and on a host without `attachmentReads`, a row claims neither "read" nor "not read yet".

  `BrainUiClient` now declares `attachmentReads` in its `client_hello`, so its consumers can receive `attachment_read` frames. `serverMessageSchema` already parses them.

- 96ba8a7: Dictation now happens in the voice field, and the dictation sheet and review card are gone (#3694). Tapping the mic replaces the composer with a compact field. It first shows "Connecting" and "Not listening yet", turns amber with "Listening" only once the microphone is open, goes quiet when nobody is speaking, and shows "Finishing" while the last words arrive. The field always says where the words go: "to Google Gemini", "via Deepgram", "browser speech · audio goes to Google" in Chrome, or "browser speech · sent by your browser" elsewhere. The ✓ ends the take, and so do 30 seconds of silence.

  What you said goes straight into your draft as ordinary editable text, with the caret after it, and nothing is sent until you press Send. The mic then reads "Dictate more" and adds the next take after the words already there. The first take to a service shows a "Start dictation" card naming where the words go, before anything is requested or the microphone opens. For Google Gemini it says the audio isn't kept; for Deepgram, browser speech or another service it says that service's own retention policy applies, since this app can't verify it. If storing that acknowledgement fails, the card shows again on the next take. A refused microphone shows "Microphone is blocked". A take that stops early shows "Dictation stopped" with the words it kept, which are already in your draft, plus Try again and Dismiss. When no dictation service is chosen, or the saved one is gone, a card points to Settings.

- 8752570: Choose the dictation service in Settings › Voice (#3709). The new Voice pane, between Models and Accounts, lists every dictation service the host registered and saves the brain-wide choice the moment one is picked, with **Clean up as I speak** (on by default) for services that support it. It shows a single service without a choice, says when dictation isn't set up, marks a saved service the host no longer has as unavailable, reverts a failed save with **Try again**, reloads a choice changed on another device, and is read-only for non-owners. Opening or saving Settings never opens the microphone, requests a session or calls a provider.

  The mic is named for the service the next take goes to ("Dictate · Deepgram"). The first take to a service on a device shows where its audio goes, with **Cancel** and **Start dictation**, before any session request or microphone access; the acknowledgement is stored on the device. A take is bound to the service it disclosed: a default saved meanwhile applies to the next take, and a session for any other service is refused. With nowhere to send audio, the sheet says so and offers **Open Settings**, without falling back to another service. The listening sheet reads "To <service>".

  Saved recordings are confirmed for the effective service when it can transcribe them; otherwise the tray offers an unsaved choice among the services that can. The upload names the confirmed service. `RecordingStore.transcribe` accepts that provider id as an optional fifth argument; a retry refused for naming another service keeps the recording and says why. The kit `Composer` adds `micTip` to show the mic's name as its pointer tooltip, and `micUnavailable`, which draws the mic disabled (`aria-disabled`) with the reason as its description and tooltip; the composer uses it when the host registers no dictation service.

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

- 723280e: Add Google Gemini 3.5 Transcribe Live as a built-in dictation provider (#3708). `GEMINI_API_KEY` registers it as the selectable dictation provider `gemini`. A key never makes it the host default: it is used through `VOICE_PROVIDER=gemini`, a saved Voice-settings choice, or as the only registered provider, and Deepgram stays the host default when its key is set. The Deepgram and browser-speech built-ins now also disclose a `label` and `destination` in `GET /voice/providers`. The key stays on the server: each take mints a single-use ephemeral token whose constraints lock `gemini-3.5-transcribe-live`, text output and the transcription config (SMART by default, the brain's keyterms as vocabulary, at most 100 terms of 64 bytes). Any mint failure is the session route's 500 `{ error: "Gemini dictation session failed" }`, with neither the key nor Google's text. The browser's `gemini` client streams 16 kHz mono PCM16 in 100 ms frames, resampled from the hardware rate, with bounded pre-setup buffering, handshake, upload backlog and Done drain; interim text replaces the partial and each final commits once. Gemini cannot transcribe saved recordings. Live conversation's microphone capture now shares the same worklet and resampler, unchanged byte for byte.

  The server requires `label` and `destination`, when supplied, to be nonempty strings, and `runSpeechProviderContract` checks the optional SDK fields' types and that a SMART provider mints for both modes. Keyless tests prove protocol and resource behaviour only; acceptance by Google, accuracy and latency are qualified separately.

- a3395c4: Replace new turns' per-file history of covered writable Git checkouts with one code-changes receipt; ignored files and intermediate versions are no longer retained. Retain legacy history and note before-images, and add endpoint preview and owner-confirmed checkout revert. In-brain checkout capture has a 16 MiB content ceiling; managed checkouts retain the pool allowance.
- a3395c4: Restrict new governed history to omit the root disposable index family and its publication copies entirely: no change rows or turn byte charge. Existing metadata-only history remains readable. Index updates record generation, duration and outcome in host Activity, with independent maintenance and output storage bounds.

  Governed workers keep direct index writes. Each observation bounds the current index family and publication copies at 4 GiB independently of retained turn bytes, pausing with `index_capacity` above it. The existing one-time continuation doubles only that ceiling. Optional fields preserve older clients' enum parsing. Early Activity receipts survive backend startup, cancelled updates are named, and separate credentialed refreshes retain their causing turns.

  Independent scope grants cannot bypass one another; the prompt names the index ceiling Continue raises. SQLite exhaustion has the named capacity outcome, revert refreshes and queued shutdown cancellations keep their causing turns, and early receipts reach resumed-session subscribers.

- 47a345b: `historyCoverage` on `conversation_opened` and `LiveConversationSession` gains an optional `includedMessages`: how many prior chat and spoken messages the live startup context actually carried (completed results and gap markers are not counted). The server reports it for both built-in engines, and the live conversation's inline chat notice now reads "Started with the last {n} messages · Details", keeping the coverage-state wording for older hosts that omit the count. The count is host-only display data and never reaches the voice provider (#3699).
- 47a345b: Live conversation now draws its state in the tall voice field from `@schlessera/brain-ui-kit` (#3699). The field's colour, meter, icon and one word say who has the floor (Connecting, Listening, Thinking, Working, Speaking, Needs your tap, Muted, Reconnecting), with the service and the connected time beside it, and Mute, Interrupt and End sit on its raised controls. Interrupt is enabled only while a reply plays. A failure that withdraws capture shows "Live conversation stopped" with the client's reason, and Start again reopens the disclosure. Nothing stacks above the field any more: its body shows one message at a time (a held draft, then the tap-only refusal line, then reply audio off, then the client's notice), a held draft reads "Draft · not sent yet" with Send now and Discard draft in the controls row (taking Interrupt's place unless brain is speaking), Recover reply audio stays in the row while reply audio is off, and waiting for voice readiness reads "mic off". Incomplete startup-context coverage is an inline notice in the chat at the start of the live section, and background tasks leave the field for the chat. A blocked microphone now says to allow it, then Start again. The two diagnostic status lines ("● Listening · mic on", "Connected · chat: ok"), the provider-code details button and the Mute mic, Stop reply and Leave voice buttons are gone. The conversation client exposes its capture intent (`capture`: `idle`, `listening`, `muted` or `stopped`) and display-only meter readings (`levels()`); neither changes capture, recovery or permission behaviour.
- 692244a: Hygiene review in Actions now decides media files (#2782). A media card shows the file with a small preview, its size, type and probed dimensions, which notes use it and which conversations link it, and offers Persist here, Persist with a broader rule…, Move to a final location…, Keep a permanent copy… and Delete…. A choice that isn't available stays listed with its reason. Choosing one starts a preview of exactly what will change: rewritten links, the config entry, the two copies a kept copy leaves, or a broader rule's current matches, which need your approval. Only the latest preview can be applied, and `a` applies only a current one. Leave pending (`l`) skips the file for this pass and still counts it. After a change, the receipt stays above the next file with Undo…. Stale, refused, busy, partial and interrupted outcomes are each stated, with focus on the control that recovers.

  Images load when the card is shown. A scratch video or audio file, and a file over the size limit, wait for Load preview. A file too large for the files route shows no preview at all. The pass summary reads `Media awaiting review: N · M set aside · K kept as a copy`.

  `createBrainApi`'s `hygienePreview(request, signal?)` now resolves to `HygienePreviewResponse`, and the new `hygieneMediaUndo(journalId)` undoes a confirmed media effect. In the inbox store, a `deferred` or `kept` outcome now settles a decision as success instead of as not applied.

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
- 4c62d4d: Spoken turns in the chat now use the voice kit's marks (#3700). Recognized speech is your spoken turn, with the amber mic. A voice reply is brain's, with the teal speaker. A dictated or reviewed voice message also carries the mic inline, in place of the header badge. Typed and legacy turns stay plain.

  - While live recognition is still updating, your turn shows the outlined bubble and cursor. Restored text never does.
  - A fragment is dotted as uncertain only when the service reported a calibrated confidence below the client's 0.9 review threshold. That evidence is retained, so a reloaded chat shows the same marks.
  - No reply text is dimmed as unplayed, because the client does not know which words the played audio carried.
  - When a live conversation ends, the chat shows the end divider with its locally observed duration, in place of "Voice ended".
  - The "Recognized speech" and "Voice reply" headers and the "Original discussion position unknown" line are gone. That evidence stays in the transcript details.

- 5b00663: Turn journal summaries add an optional `keptFiles` count: the distinct paths whose content, steering, policy or workspace change the journal retained. Metadata-only index entries, ignored paths and `other` entries are excluded; `changedFiles` keeps counting every observed path. The collapsed receipt now names retained files, so a turn that only refreshed the search index reads "0 changed files". A partial journal's count reads "At least …", and a summary recorded before this field names its recorded entries ("1 entry recorded") rather than files.
- f7eb0e4: Files can mark a file untrusted (#2673). The viewer toolbar gains `Mark untrusted` between Copy path and Share. The owner sees a pressed `Untrusted: clear mark` control, and every reader sees a purple `untrusted` cue on the file and its tree row. A `Marked untrusted` list replaces the disabled `Untrusted only` filter: the owner's list shows retained marks on moved or deleted files, and readers see only present files they can open, with no marker identity. Every change waits for the host's reply. Races, refusals and uncertain replies use the approved copy, and focus follows the approved table.

### Patch Changes

- 2158875: A passkey-only login screen no longer starts the passkey autofill ceremony. That ceremony attaches to the password field's autofill, and a passkey-only screen has no password field. Every load used to spend one of the host's ten login-options requests per minute, leave an unused challenge behind and log a `[passkeys]` warning, so a few reloads could lock out the "Sign in with a passkey" button. The button works as before, and screens with a password field still offer the passkey in its autofill.
- cc10821: Android back now closes an open panel instead of leaving the app. The phone destination drawers (Sessions, Files, Settings), the Settings and Files panes from 900px, and the dictation field each take a close request (Escape, the back gesture) through one shared `CloseWatcher` helper, close once and return focus to their opener. Where `CloseWatcher` is missing, Escape still closes them. A modal opened over a panel still closes first. A dictation take that is finishing, or a panel that cannot be dismissed, ignores the request. Escape in the share menu or the passkey rename field inside a panel now closes only that menu or field.
- c2870f8: A streaming answer no longer re-parses its whole text on every frame. Each top-level markdown block now parses on its own, and a finished block is skipped while the answer grows, so only the growing last block re-parses, and its re-parse is deferred behind input and scrolling. Appending to a 24 KB answer went from a 23 ms median render to under 3 ms (desktop). What renders is unchanged. A text holding a link reference or footnote definition, or an HTML block that may contain blank lines, still parses whole, as does a single long growing block.
- 9dcb03d: Voice is announced and keeps keyboard focus in the assembled app (#3701).

  - **Announcements.** The dictation and live field's state label is a polite live region. A blocked microphone (D7), a dictation that stops (D8) and a stopped live conversation (L9) are announced assertively, and so is what to tap when an approval is pending (L6). A change to the Start card's notice is announced politely, without moving focus.
  - **Focus.** Ending a live conversation, by End, Close or Escape on the Start card, returns focus to the composer's mic instead of the text field. A live control that is disabled or removed while focused (Interrupt once the reply stops, Mute while voice gets ready, Send now after sending) passes focus to Mute, or to the first control still usable, instead of dropping it to the page.

- 4c541ad: The chat's GitHub components can load what a GitHub tool result left out without putting it in the model's context (#3796). Two internal routes serve it to the chat's owner account only, for an issue or pull request a GitHub tool result in that session returned: `GET /api/sessions/:id/github/:owner/:repo/:number/:part` pages its `comments`, `reviews`, `review-comments`, `commits`, `files` or `checks`, at most 30 items a page with a cursor, under the dedicated `BRAIN_UI_GITHUB_TOOLS_TOKEN`; and `GET /api/sessions/:id/github/avatars/:login` serves the avatar of a user in those results from the brain's own origin, fetched without credentials, accepted only as PNG, JPEG, GIF or WebP by its bytes within a byte and pixel cap, and kept in a bounded in-memory cache. Every direct link passes `githubDirectUrl` or is `null`. Failures are typed, and a spent rate limit names its reset time. Nothing either route serves is added to the conversation, journaled as turn input or recorded as taint. The SDK adds the page, item and error schemas; ui-react adds the internal `fetchGithubDetailPage` and `githubAvatarUrl` helpers.
- cc326cc: Hosted chat turns can read GitHub issues and pull requests through two new host tools, `brain_github_issue_read` and `brain_github_issue_search` (#3797). They are in every interactive session's fixed roster on Claude (`mcp__brain-ui__*`) and pi, and in no autonomous roster. The host calls the GitHub API with a dedicated token, `BRAIN_UI_GITHUB_TOOLS_TOKEN`, and never falls back to `GITHUB_TOKEN`: without it the tools answer `unavailable`, and no worker or maintenance environment ever receives it. Results are typed payloads (issue, pull request with reviews, checks, size and commits, or a bounded search with its total and a github.com search link), with text GitHub users wrote marked untrusted and every direct link checked by the new `githubDirectUrl` and `githubSearchUrl` validators or left `null`. A read taints the session with the new governance source `github_result`, shown as "GitHub result". The SDK also declares the two write tools, `brain_github_issue_create` and `brain_github_issue_comment`, whose approval cards arrive separately.
- 3b95f4a: A sent attachment row now gets its read state after a reconnect that happens while the previous reads request is still out. Before, the second `server_hello` skipped its read because a request was already in flight, the first answer was then dropped as stale, and the rows claimed nothing until the next reconnect or until the session was reopened. Now the dropped answer asks once more for the newer connection when the session is still in view and unread. At most one request per session is out at a time, and a failed answer on the current connection is still not retried.
- 067d190: Opening `Marked untrusted` in Files no longer shows the tree's `j / k move` hint for a frame beside the list: the hint leaves in the same render the list arrives in.
- 43d73cb: The kit gains the markup editor's parts and the shell it shares with the mask editor (#3983). `ImageEditorFrame` is the fullscreen dark image-editor shell (header with title, context line and close control; stage; error line; toolbar slot), and the mask editor now renders inside it with no visible change. `MarkupEditor` composes it with `MarkupCanvas`, `MarkupToolbar` and `MarkupNoteField`: Pen, Arrow, Ellipse, Text note and Pan; red, yellow and cyan; three widths; undo, redo and clear; pinch, wheel, keyboard and Fit zoom from 1× to 8×. Marks are stored in image coordinates and `exportMarkupPng` rasterises them alone on transparency at the source's displayed size. "Send markup" needs a committed mark, dismissing with marks asks first, and an encoded layer over `MARKUP_MAX_BYTES` (52,428,800 bytes) keeps the editor open with its size. `MarkupResultCard` and `MarkupFallback` state the result. `IconName` gains `pen`, `arrow`, `ellipse`, `text`, `undo`, `redo`, `erase`, `zoom-in`, `zoom-out` and `fit`. The `request_image_markup` tool and its route are #3975.
- 8fd742d: Interactive `FilterRow` pills now reach a 44px touch target by default. Under `any-pointer: coarse` each pill with an `onClick` carries `.bk-hit`, keeps its 20.5px paint height and paints at least 44px wide, and the strip clips only horizontally so the vertical reach is not cut off. Under a fine pointer, and for decorative pills, nothing changes. `FilterRowProps` is unchanged. A caller that puts a reaching control within 11.75px above or below a reaching row should widen its coarse-pointer row gap.

  The file viewer's Preview/Raw pills no longer draw a 44px box, and the Actions dismissal reasons use the kit pill (29.5px) and reach 44px on touch instead of drawing a 44px pill. Their names, pressed state and keyboard behaviour are unchanged.

- e2a233e: Removed: the `export` keyword from three chat handler functions (`listSpecFromInput`, `formSpecFromInput`, `rankSpecFromInput`) that only their own file calls. No entry point's exports changed.
- ade18f3: Each review in a GitHub pull request read now says how many line comments it has (#4147), and the chat shows "Show n line comments" on that review. The SDK's review schema gains an optional `line_comments` (an exact count, or `null` for unknown; a result recorded earlier has none and reads as unknown), and `GITHUB_LIMITS.reviewComments` (100). The host counts from one bounded page of the pull request's review comments and gives every review `null` rather than a partial total when that page is cut short, a comment names no review, or GitHub's own total disagrees. In the chat, pressing a review's control loads only that review's comments through the detail route, following sparse pages a bounded number per press; a pull request whose reviews are not all counted, or not all in the result, still offers the other line comments in one section. Nothing loaded reaches the conversation.
- eae1564: `AgentPolicyGroup` no longer claims current enforcement in its policy validation or defaults warnings while policy facts are refreshing. Stale warnings now identify the last-read status until the refresh settles or fails, while fresh `last_valid` and `default` facts keep their current enforcement wording.
- e97c0a3: Restore keyboard focus after a proved trust-settings save reload to the returning Add or Edit control when it exists, rather than moving focus prematurely to the trust heading while the policy list is cleared (#4434). Removals and failed reloads still move focus to the trust heading, and focus moved deliberately away while the save or reload is pending is never stolen.
- 5e88a3c: Validate trust-settings list collections (`rules`, `origins`, and `repositories`) and element shapes on read so malformed host payloads degrade cleanly to the "Trust settings unavailable" state without unmounting Settings or authorizing writes, and cover strict boolean capability normalization against truthy non-boolean values.
- 8688349: Offer a fresh destination decision when concurrent input supersedes a pending Network approval. Distinguish a withdrawn card, an expired request and an owner denial in the outcome.
- 69b51f1: When calls in one turn reuse a tool-use ID, the safety input appears once, on the first drawn step under the ID, with the same count whether the steps are collapsed or expanded, and never on an ask exchange that draws no step. Tool cards under a reused ID keep distinct identities.
- 8688349: Identify the selected safety input, its known action, and its share of the whole-chat count before review.
- 8688349: Label the stats failure count across all run origins, including chat turns and scheduled jobs.
- e886ec4: The storage map shows ownership by tint, edge and label instead of hatching (#4544). Brain tiles have a solid edge, App an inner dotted edge, Operator a dashed edge and the "N smaller" aggregate a neutral outline. Every tile draws its edge at any size: a tile too thin for the 2px edge draws the same pattern at 1px, and renders at exactly its computed box. Labelled tiles start with the owner's letter (`A · Packs`) at any width; the legend decodes the letters. A 2px gutter of map background separates neighbouring tiles, and the 62 × 40 label and 44 × 44 target rules are measured on the drawn tile. `StorageMap` gains optional `highlightedId`, `onHighlight` and `muted`; `StorageMapItem` is unchanged.

  New presentational pieces for the breakdown: `StorageMapLegend` (owner chips with an edge sample, plus `? n stores · size unknown · not drawn`), `StorageConsumerList` (a sortable table with `aria-sort`), `StorageConsumerRow` (one button per row, `›` drills and `⋯` inspects, with a dashed `?` row for an unknown size), `StorageFilterRow` (checkbox and inspect as sibling cells, with Git facet, link evidence and an eligibility word), `StorageSelectionBar`, `StorageBreadcrumb` and `StorageSummaryRow` ("What this app added", taking the sparkline as a node). `storageUnknownReason` maps a store's reason to its short copy.

  Settings › Storage's map description now names the new edges.

- 4a0302b: The Storage pane gains pure view models for its new components (#4546). Each volume is named from what it holds ("Disk", "Brain disk", "App data disk", "Memory (tmpfs)", "Unidentified volume", with " 2" on a clash) and carries its own gauge figures, Low and Very-low ticks from the shared pressure policy, trend, runway and stale verdict. History becomes one series per volume and tier, with gaps kept as gaps, scope breaks, a provisional current bucket, one scenario line per qualified window and markers for gaps, scope changes, refusals and maintenance runs. Breakdown rows fold database sidecars, keep unknown sizes with their reason and hide only known empty rows. Tool rows show an unattributed before → after change or why it was not measured, and Pack Git objects' headroom from its last run. No output adds two volumes together, and an unknown value is never shown as 0. Nothing on screen changes yet; the pane adopts these in a later release. Separately, a storage refresh asked for while a read is in flight, such as the one after a measurement finishes or on refocus, now gets a read of its own instead of the earlier read's answer, so the warning no longer keeps pre-refresh evidence until the next minute's poll.
- 4a0302b: The app-wide storage indicator now names the affected volume, as the Storage pane names it (#4547): "Brain disk low", "App data disk very low". With several volumes it names the worst one. When the volume could not be identified it reads "Storage warning · very low" instead of a guessed name. Out-of-date and unknown evidence keep their qualifier ("· out of date", "· evidence unknown"), and the control's accessible name carries the same words. To name the volume, the indicator also reads the current storage inventory when there is pressure to report; it never starts a scan.
- 7205b47: A draft save the brain refuses with a 400 is no longer retried forever. The client tries one recovery for an edit (re-uploading images, re-reading a refused snapshot list, or leaving out an original the brain no longer stores) and then stops until the draft changes, showing "Draft not saved: the brain refused it". A draft holding only originals carried from another draft id is no longer saved as empty; it waits for content or for its files to be chosen again. An original the brain no longer stores is marked not attached and the next save goes through without it.
- 7205b47: Open other version now always ends at the other version's content or says why not. A version moved to a new draft id opens where it lives now; one with no chat, or whose chat turns out to be gone, opens on its own in the new-chat view with the hint "Other version · not in a chat yet". A switch cancelled by a change of view, a failed device read, or a version found nowhere adds the reason to the draft indicator. Text typed or pasted while a Send's snapshot is unacknowledged now goes into the draft instead of being dropped; if the brain refuses that send, the returned text comes back first and the new text follows it on its own line.
- 87b96b1: The Storage removal dialogs no longer read an incomplete reference check as a clean result (#4601). When the inspection did not check every reference, or refused a file as `consequences_incomplete`, the inspect sheet and the removal review say the links are unknown instead of "No references found", by the same rule the Find large files rows use for `? links unknown`. Links that were found are still listed, with a note that others may exist. A complete check with no references keeps its "none found" wording.
- d82da88: A policy change card that was answered on screen keeps its own receipt (#4629). A declined, stale or invalid proposal says "Nothing was written" again. Before, the permission receipt that closed the request replaced it: "Denied on screen", or "Expired · denied · no answer before the turn ended" when the turn ended without a host resolution. A voice refusal and the host's own expiry reason still show on the card, and a card nobody answered still shows the turn-end receipt and offers no decision.
- 252de7d: Internal: removes the retired draft save line and seven helpers that only tests called (#4679). None was exported from a package entry, and no rendered output changes.
- 252de7d: The file and graph stores, the What's up briefing and the three `/api/vpn-check` readers now share the API client's one failure mapping (#4725): a failed request is an `ApiRequestError` with its HTTP status and parsed body, and its message is the host's `error`, then `reason`, then `code`, then `HTTP <status>`. Three visible texts change: a file or graph failure whose body has `reason` or `code` and no `error` reads as that text instead of `HTTP <status>`; a graph failure whose body is not JSON reads as the status text; and the What's up modal now uses the same mapping: its failure message is the body's `error`, then `reason`, then `code`; for a body that is not JSON, such as a proxy's HTML 502, the status text alone (`Bad Gateway`); and `HTTP <status>` only for a JSON body with none of the three fields or an empty status text. It never reads `HTTP <status>: <status text>` any more. Routes, request headers and the public `BrainApi` type are unchanged.
- 252de7d: Internal: the voice clients, push registration, draft uploads and attachment sizing convert between bytes and base64 through one helper module (#4726). The bytes and strings produced are unchanged.
- 252de7d: Every displayed file size follows the kit's one rule (`markupBytesLabel`): bytes below 1,024 as `B`, rounded KB, and MB with one decimal or none when whole (#4735, #4773). Strings that change, old → new:

  - File viewer, file panel and binary preview: KB with one decimal and MB with two (`2.0 KB` → `2 KB`, `1.50 MB` → `1.5 MB`, `3.00 MB` → `3 MB`).
  - Share messages and share limit texts, track and file chips, the share card, track upload errors, sent-attachment rows and their read progress, and the draft indicator's "Not stored" fact: KB with one decimal (`1.5 KB` → `2 KB`, `Text · 1.8 KB` → `Text · 2 KB`, `read stopped at 1.0 KB` → `read stopped at 1 KB`, `crew-roster.xlsx, 4.1 KB` → `crew-roster.xlsx, 4 KB`, `640.0 KB` → `640 KB`), and whole MB without a decimal (`25.0 MB` → `25 MB`).
  - Image share hints, hygiene media sizes and the image mask card: whole MB without a decimal (`3.0 MB` → `3 MB`).
  - Draft save sizes: `1000 bytes` → `1000 B`.
  - The recordings tray, the local recording sheet (`… free for audio`), the local capture screen, the connection gate's locked recordings and the passkey sign-out loss list, which printed megabytes whatever the size: a small total now reads in KB or B (`0.0 MB` → `4 KB`), and whole MB without a decimal (`12.0 MB` → `12 MB`).
  - The kit's `EffectPreview` "Show all … lines" size: KB with one decimal (`1.5 KB` → `2 KB`), and MB for a large input.

  The passkey sign-out dialog now asks again exactly when the size it displays grows, instead of comparing sizes rounded to 0.1 MB. The storage tab, the stats page, the decimal-megabyte limit labels and the Apify limits table keep their own scales.

- 252de7d: Every clock time is 24-hour `HH:MM` in the reader's time zone, built from one helper (#4736). For a reader on a 12-hour locale three surfaces change: message stamps (`9:41 PM` → `21:41`), the voice-permission receipt (`heard "brain, stop" · 9:41 PM` → `· 21:41`) and the location card's stamp. The draft indicator, the compare dialog, answer delivery, trackers and the recordings tray already printed this form and are unchanged.
- 252de7d: Internal: ui-react imports its lucide glyphs from one re-export module, and a lint gate refuses any other `lucide-react` import in the package (#4737). The two deprecated alias names it used (`AlertTriangle`, `BarChart3`) are now the canonical `TriangleAlert` and `ChartColumn`, the same glyphs. No glyph, size, class or export changes.
- fcb56bc: A chat-store write that changes nothing no longer notifies subscribers (#4739). The text and thinking deltas a host stamps with a `turnId` now reach the store once per animation frame, as the delta buffer promises, instead of once per WebSocket frame. A write that changes nothing still stamps a journal receipt a message is missing, and it no longer moves its buffer in the eviction order.
- fcb56bc: Another streamed frame of a turn the tracker store already knows is running no longer writes the store or notifies its subscribers (#4740). A frame that ends the turn, moves a tracker's identifiers or accepts an unconfirmed send still writes, as before.
- d944b01: The chat transcript is no longer rebuilt from every retained session on each write. The timeline now keeps one projection per session and projects a session again only when its messages, its streaming state or a voice input naming it changed. A write to one session leaves every other session's entries and array untouched, a write that changes no entry publishes nothing, and the chat page selects the session in view instead of filtering every session's entries, so a write to a background session no longer re-renders it. With eight sessions of 250 messages, replacing the last message of one went from about 2 ms to under 0.2 ms per write (desktop, timeline only).

  A voice reading drawn in several parts no longer changes order after activity in another session. Before, a write in any session could move one part of a reading after the others or past the entries that followed it, another session's message arriving in the middle of a reading split it in two, and another session's finish-only recognition could be attached to it. The timeline's flat `entries` list now holds each session's entries in turn instead of interleaving sessions; within a session the order is unchanged.

- fcb56bc: A voice permission receipt now replaces only the message that owns its tool call, so every other message keeps its identity and its drawn bubble (#4742). The permission router re-applies its receipts only for a session whose transcript changed, instead of for every receipt on every chat write; a receipt that arrives before its tool call is still applied when the call appears.
- fcb56bc: The tracker-seen hook keeps one MutationObserver and one pair of scroll and visibility listeners for as long as what they depend on holds, instead of rebuilding them on every Chat render, and an answer still being written no longer costs a document query for an open modal (#4743). A transcript that appears after the empty state still gets its scroll listener, and the same turns are marked seen.
- fcb56bc: An unchanged connectivity poll no longer writes the connection store or notifies its subscribers, and the recording store rescans its partitions only when the account, the socket status or the probe result changed (#4744). Work the last transcription sync left behind (a status still being read, a tombstone whose `DELETE` failed) keeps the poll's 15-second pace in the recording store itself, with or without the recordings tray. Listing a partition now reads all acceptance receipts in one read instead of one read per recording.
- fcb56bc: A device recording reads its storage budget once when it begins and keeps a running remainder, instead of scanning every stored chunk size before each one-second chunk (#4745). The budget is read again only when fewer than 30 seconds of audio would remain, so freed space or a changed quota is still noticed, and a chunk that does not fit still stops the recording with the "storage is full" message and keeps what was saved.
- fcb56bc: A device snapshot no longer rebuilds and serializes a draft whose object it already wrote, so typing in one draft serializes only that draft and not every draft with its images (#4746). A snapshot that changes only the work context (the session in view, focus, selection, review text) is written without reading every stored draft back. Draft records, forks, collisions and accepted transcripts are written as before.
- 20ae64c: A history replay's continuation chunk reconciles only its own messages (#4747), plus the live answer the previous chunk held back as its tail, instead of reconciling the whole replay again. Messages an earlier chunk reconciled keep their objects and ids, so the drawn transcript no longer re-renders once per chunk. The transcript after a replay is the same.
- 20ae64c: Tool rows of a streaming answer no longer re-render on every frame (#4748). A completed row is memoized on its tool call, its timed view and safety-indicator list keep their identity across renders that change nothing, and a `bind()` renderer parses its payload once per tool-call object and output instead of once per header, meta line and output view on every render. Rows draw the same content; a call replaced by a new object, or a span whose timing moved, still redraws its row.
- 20ae64c: An inline `show_block` result keeps its identity across the frames of its answer (#4749). The answer reads the block's payload through the per-tool-call cache, so an unchanged call is parsed once and hands the card the same payload on every render; `BlockCard` is memoized, and the map block builds the frames it hands `PlaceMap` once per plan and geometry. Blocks draw the same content; a call replaced by a new object with a new output still redraws its block.
- fcb56bc: The composer, the Actions page, a run's agent orbit and the tracker announcer now select only what they draw, so a streamed text delta or a live-conversation recognition fragment that changes none of it no longer re-renders them (#4750). The composer and the tracker announcer are memoized, so a frame of the session in view no longer reaches them through the chat page. Approvals, the conversation field, the resting mic and tracker announcements draw as before.
- fcb56bc: A composer keystroke no longer re-renders the Sessions list (#4751). The list selects only the words it prints from the drafts (a session draft's age, an unbound draft's title and save state), so an edit that changes none of them leaves it idle, its date groups are memoized, a closed Sessions drawer computes no rows, and the Sessions pane is memoized against Chat's re-renders. The rows print as before.
- 20ae64c: A conversation-task row keeps its `MessageBubble` memo while a later answer streams (#4752). The page hands the bubble the row's session and a stable reveal callback instead of a fresh element, and the task row selects only the key of the entry its button reveals; whether a recognition row introduces its activation is computed once per transcript instead of once per row per render. The rows draw the same content.
- 20ae64c: Overlapping session-list refreshes share one request chain (#4754). A refresh asked for while one is in flight sends nothing and marks one follow-up, which runs after the in-flight chain settles and whose answer replaces it; `loading` stays true until the last chain settles, and a failed chain still runs its follow-up. Retained voice conversations collected across cursor pages are merged by id, so a repeated row is listed once. The route and the list's contents are unchanged.
- 20ae64c: The connection store's `socketOpens` now counts only sockets that reached `open` (#4755). Creating a socket no longer increments it: the lease calls a new `noteSocketCreated` action, which resets the previous socket's capability flags, refusal count and close code as before without counting an open. The first connection of a lease raises the counter by one instead of two, so the readers keyed on it (the worker-host status, the content-renderer declarations, the notification zone's first socket) run once per connect, and a connectivity probe keeps its failure when a socket was only created while it ran.
- 39475cd: The recordings tray and the associate-recordings dialog no longer import each other (#4819). Their two label helpers live in a leaf module both import; nothing either renders changes.
- 252de7d: Internal: the composer returns focus to the mic, the live notice's OK and the capture notice's Dismiss by data attributes instead of by their accessible names or text (#4828). The kit's own composer mic now carries `data-composer-mic`, as the caller-supplied mic's slot already did, the hold-to-talk mic button carries `data-voice-mic`, and voice notice actions carry `data-voice-action`. Accessible names, labels and focus behaviour are unchanged.
- 9846845: The composer's send paths read their hold rules from one function (#4829). Every send still goes, waits or is refused exactly as before, with the same sentence; the differences between the direct and the snapshot path are kept and named.
- 39475cd: A device snapshot that changes only the work context no longer commits it after the root is locked or disposed (#4891). Locking or disposing now aborts that write's transaction, as the draft path already refused inside its own.
- 39475cd: An open Sessions drawer no longer rebuilds every row when its page re-renders, and a closed one no longer builds Working rows or indexes the session list on a tracker or session-list change (#4892). The backend name lookup the rows are memoized on now keeps its identity while the provider lists do.
- 39475cd: The voice Start card and the live conversation field select only the conversation fields they draw (#4893). A recognition fragment, unassigned speech or a dialogue page no longer re-renders the Start card or the field; what either draws is unchanged.
- 13b0e4c: Typing in the composer no longer re-renders the outgoing snapshot bubbles (#5069). The bubbles select their own chat's snapshot lists, and whether the composer holds anything only while a returned bubble's Edit depends on it. Before, they selected the whole drafts map, which every keystroke replaces. What the bubbles show, their order, announcements and actions are unchanged.
- d51b3da: **Breaking (`@schlessera/brain-ui-sdk/schemas`):** Retyped every exported `*Schema` on `@schlessera/brain-ui-sdk/schemas` to explicit `z.ZodType<T>` annotations instead of inferred Zod builder AST types (`ZodObject`, `ZodDiscriminatedUnion`, `ZodEnum`), cutting ~12,880 lines of expanded Zod checker types from `dist/schemas.d.ts` and `api-report/ui-sdk.txt` (#5138, Option O2). Runtime validation behaviour and `.parse()` / `.safeParse()` / `.optional()` / `.nullable()` / `.refine()` are unchanged, while TypeScript access to concrete Zod builder internals (`.shape`, `.options`, `.extend`) on public `./schemas` exports is removed. Migrated first-party `@schlessera/brain-ui-server` and `@schlessera/brain-ui-react` callers off `.shape` access on public `./schemas` exports.
- b65bcd1: Fix UI reliability and touch-target regressions, and extend oxlint React rules to `ui-kit`:

  - Guard safety review outcomes and future-rule preparation per scope in `ChatPolicyControl` / `ReviewRow` so a settling review from a prior chat cannot overwrite the active chat's outcomes (#5142).
  - Await `MediaRecorder`'s final `dataavailable`/`stop` before sending Deepgram `Finalize`/`CloseStream`, and settle `drainAndStop()` promptly on mid-drain WebSocket close (#5143).
  - Await `storage.put` for `sent: true` and learned `turnId` before transmitting answers in `answer-delivery`, with cancellation/epoch/disposal guards and proportionate fall-through on storage write failure (#5144).
  - Enable oxlint's React ruleset on `packages/ui-kit/**` and fix all 9 `react/immutability` violations in `packages/ui-kit/src/` (#5156).
  - Move `.bk-ask-group` 44 px touch-target rules from `packages/ui-kit/src/theme.css` to `packages/ui-kit/src/tokens.css` so `ui-react` preserves 44 px grouped ask targets (#5159).

- 537f27c: Update the `TrustSettingsSection` source comment to reference `trust-settings.layout.tsx` (T04–T23) alongside `hit-reach.trust-settings.pointer.tsx` (T01–T03) after #5188 split non-pointer cases out of the pointer lanes. No runtime behaviour changes.
- 35fa364: The draft store keeps what it knows about drafts beside their content in its own state (#5264): the ids handed to chats, where a rotated or forgotten draft's late work goes, and which previews and send targets belong to whom. Naming a chat's draft (`idFor`) is now a read that changes nothing, so a selector can call it during render; a chat with no stored draft is handed an id derived from its session id and a per-store seed until one is minted for it, and the seed is replaced whenever the store is released or reset, so an id handed before is never handed again. A reset of the store to its initial state, as at sign-out, now clears these links too, and Send again no longer leaves the replaced request's target behind.

  The draft client changes the stores only through their actions: new `abandonSend`, `showNewChat` and `hostHolds` on the draft store, `rekeyRequest` on the tracker store, `withdrawQueued`, `noteAttachmentCount` and `settleAnnouncement` on the chat store, `setAccountKey` on the connection store, and `setDictationFlow`, `setDiscovery` and `patchDictationSave` on the voice store replace direct `setState` calls from components, the follow-up placement and dictation. A change made while the client is handling another (adopting restored outgoing messages) is handled after it, so each restored message is taken in once, and a refresh reads up to four changed drafts at once instead of one at a time, applying them in the host's order.

- 4edf069: Live clocks, pollers and three silent failures behave as they say (#5264). `useNow()` runs one shared timer and ticks each consumer at the cadence it asked for, so a once-a-minute row mounted first no longer slows a once-a-second label to once a minute; consumers of one cadence tick together. A history operation's receipt poll waits for a slow read instead of starting another every half second, and transcribing recordings share one transcription poll however many rows wait on it. An unreadable progress frame of a streamed job, a refused inbox acknowledgement (after which the inbox is read again, so an item the host still holds comes back) and a speech service failing while a silence stop finishes are now logged to the console instead of dropped. Empty blocks across the repository now carry a reason comment, enforced by lint; this changes no behaviour.
- f1c1db9: React render and effect fixes (#5265):

  - **StatusIndicator** keeps a portal target for its tooltip and details from the trigger's first mount. Before, the target was read off the trigger's ref during render, so details left open while the trigger was hidden and shown again (an `<Activity>` boundary) lost their dialog until something else re-rendered.
  - **A tool step's safety mark** no longer takes its held verdict from a render React discards. Before, a render that never committed (an interrupted transition) could replace the last complete read, and a refresh's first page then showed that discarded step's inputs.
  - **The tracker-seen observer** follows the transcript element without a render of its own. Before, a mounting transcript cost the chat page a second render.
  - **Live ages:** the Activity queue's lease labels tick each minute and the storage history table's ages each second while it is open; before, both stayed at the time of the last unrelated render. The page and app error screens record the time of failure once, not on every redraw.

- 79c3b05: Kit components give a consumer explicit handles for moving focus into them (#5266), instead of the consumer reaching for the kit's own `.bk-*` classes and `[data-bk-*]` attributes. New optional props: `StatusIndicator` `triggerRef` (the trigger button while one is rendered, null while the slot is empty), `Button` `buttonRef`, `StartCard` `startRef` (the Start button) and `VoiceField` `controlsRef` (the element holding `controls`). `TurnErrorCard` marks its actions row with `data-kit-turn-error-actions`, one child element per action in order. ui-react's draft indicator, Start card, live conversation field and chat page use them; focus moves exactly as before.
- d58e416: Keep keyboard focus on an Actions approval card when its answer cannot be sent, so the pending decision can be retried.
- 4525f4f: A sign-out's reset of the draft store now gives the new-chat view a new draft id, in the same update that gives chats a new seed (#5412). Before, the reset brought back the page's first new-chat id; when a new chat had been sent from that draft, the host held a tombstone for it, so the first save after the next sign-in was refused and the draft moved to another id. Nothing was lost, but one save was refused on every such sign-in.

  A warm resume after the sign-in still gives an empty new-chat composer back its caret and focus, under the new id; a reload keeps matching the saved caret by draft id, as before.

- 7b6bf23: The ask card's Dismiss, the mask editor's submit and cancel, and the browser's location answer now name the turn their request named, so they still go out after the client has forgotten that turn (#5421). When a reply does not go out, the ask card is not dismissed and the mask and markup editors stay open.
- 194509e: A method of an api passed to the root (`BrainUiRootOptions.api`), other than `sessionRecovery`, that rejects with a reason which throws as it is examined now hands the caller that same reason, as long as the root's sign-in did not end or change while the call was out (#5425).

  The Marked untrusted list, a file's untrusted mark, a managed worktree's private details and the draft indicator's Check again no longer treat an abort from the transport or the injected api, or a 401, as a sign-out while the root's sign-in is still active (#5429). They say "Couldn't load this list.", "Couldn't check the untrusted mark", "Couldn't load the details. Nothing was changed." or "Couldn't check. Try again." instead. Also:

  - The draft indicator's Check again shows an error status as "Couldn't check. Try again." instead of "Couldn't reach the brain."
  - When a mark or clear fails and the read that follows shows the change was not made, the dialog says "Couldn't make the change. Nothing has changed yet." instead of "Couldn't reach your brain. Nothing has changed yet.", which now stays for a change never sent because the device is offline.
  - While the sign-in is active and the inbox is online, a managed worktree's private details whose read fails with a reason that throws as it is examined stop loading and say "Couldn't load the details. Nothing was changed."

- 4d1f9ce: A GitHub card's on-demand part that fails to load now reports its cause through the connection store's `reportError`, with one code per kind, so a `not_found` and a `forbidden` that both draw as gone report `GITHUB_DETAIL_NOT_FOUND` and `GITHUB_DETAIL_FORBIDDEN` (#5457). Each kind reports once per part of an object in a chat until a page of that part loads, whatever case the repository is spelled in. An answer that arrives after its card is gone reports nothing, a report that throws changes nothing on the card, and what the card draws is unchanged.
- dee28cf: An image original's frame, a track card, an SVG file's source, a chat's profile facts and the persona settings now report why a load failed through the connection store's `reportError`, with one code per kind (such as `TRACK_NOT_FOUND`, `TRACK_SERVER_ERROR`, and `TRACK_HTTP_ERROR` for a status such as 408 or 429 that is only "answered with an error"), once per object and kind until that object loads or is no longer among the root's 256 most recently failed objects, and nothing once the view is gone (#5464). What each view draws is unchanged, except that a track the host does not return now says "The original track could not be loaded." instead of guessing that the original expired.
- 36e269b: A 401 while the sign-in stays active no longer reads as a sign-out when a file, a GitHub card's detail page or a hygiene media preview loads. A hygiene media preview's 403 no longer suggests a sign-out, and says the device can't review only when the host's own review refusal says so. While the sign-in stays active, the search panel says "Search failed" for an abort it did not start instead of waiting. A sign-in that ends while the Marked untrusted list's body is read, or while a failed mark or clear is checked again, now reads as a sign-out (#5467). The Marked untrusted list says "Couldn't load this list." when the host answers with a server error, a 404 without the list's own error, a 405 or a body it cannot use, and "Can't reach your brain right now." only when no answer came (#5474).
- c2b4ae2: Live elapsed and age labels (`useNow`) tick again on the next wake-up after the device's wall clock steps back by a cadence or more, then rejoin their cadence's beat, instead of freezing for as long as the step (#5475).
- a167cb2: Labels that read the shared clock now read data that arrived since its last beat against the moment it arrived (#5482, #5488). The Storage pane's measurement table shows a fresh observation's age and its provisional bucket at once instead of "Clock ordering unknown" for up to a second, and the Activity queue reads a fresh claim's lease as "lease 5m left" instead of a minute high until the next minute.
- 4a3d636: Preserve the inline spacing in the Settings Skills help text after formatting.
- 54e47ae: Controls across chat, voice, activity, files, graph, connectivity, the page-failure screen, the diagnostic review and search no longer draw themselves 44px tall to meet the touch floor. They keep their kit size and, under a touch pointer, reach 44px past their paint. Rows of them that wrap get a wider row gap on touch only, so neighbouring targets never overlap.
- e816951: The composer's paperclip now says what its menu offers. The kit `Composer` gains an optional `attachLabel` prop for the attach trigger's accessible name, which defaults to "Attach — photo, camera, files". A pointer sees the same name as a tooltip after 400ms of hover, or at once on keyboard focus. Escape or opening the menu dismisses it, and touch screens never show it. When live conversation is available, the app names it in the trigger ("Attach — live conversation, photo, camera, files") and in the phone attach sheet's subtitle.
- 76621b2: Deliver recorded attachment reads to the browser so sent files can show what the agent read (#3589). A host with composer files advertises `server_hello.capabilities.attachmentReads`, answers `GET /api/sessions/:id/attachment-reads` with the recorded `read_attachment` calls of the originals a session's messages name (`{ fileId, turnId, outcome, scope, at }`, never text), and sends one `attachment_read` frame per read recorded during a live turn to connections that declared the flag. Nothing of either reaches a provider. The SDK adds `ATTACHMENT_READS_CAPABILITY`, `AttachmentReadEntry`, `SessionAttachmentReadsResponse`, `ServerAttachmentRead` and their schemas; the React client accepts the new frame without declaring the flag.
- b4b9204: Add a shared hit-area utility, `.bk-hit`, and `Button`'s `reach` prop: under a touch pointer a control's target reaches 44px past its paint, while the paint keeps its kit size. Settings and Storage controls that were drawn taller to reach 44px now use it.
- ec736e5: Preserve the signed-out answer outcome when an in-flight cancellation deletion completes after a principal change, including deletion failure.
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
- a5cd3e8: The chat store is now built from separate slices for sessions, session status, messages, streaming, approvals, ask-user questions and transcript replay. It behaves as before: the store's state, actions, hooks and selectors are unchanged.
- d824fc8: Collapsed sections now follow their job instead of one unstyled summary. The kit adds two public components. `Tray` is a bounded panel whose 44px header carries its counts, and whose body stays mounted while closed. `ItemCard` is a repeated editable record whose title, error count and separate `⋯` actions menu (Move, Remove) stay visible while it is collapsed. Both share `Disclosure`'s uncontrolled, seeded and controlled modes; `Disclosure` itself is unchanged apart from naming its open body with `aria-controls`. In the app, module list items are item cards that start collapsed. A refused Save opens every item holding an error and focuses the first invalid field, and Add, Remove and a reload move focus predictably. Storage's observation history and critical notifications are always-visible sections. The recordings tray, graph maintenance groups and graph topics are trays. Raw evidence (migration source values, a run's raw trace, background voice tasks) says what it hides and how much, and the optional voice review is an inline notice with its action. The crash screen keeps its native details and now says how many lines they hold.
- 50fc643: Keep Security settings readable and enforcement-dependent edits disabled when a host omits trust capability advertisements.
- 4ff63be: Keep contextual voice discussion out of unsent-fragment notices and composer review while preserving genuine reviewed-mode recovery.
- 092157e: Fix two draft states being lost when the page reloads. If a draft's first save got no answer and the reader then emptied the draft, the host refresh after a reload brought the cleared text back. Now the emptied draft is kept on this device, and after the reload the client deletes the copy the host may hold. If a new chat's first message was accepted while a newer save was still out, the bind to its session was dropped, so the host kept an unbound draft. Now the bind survives the reload and completes. Records written by older versions restore as before.
- 65bb1e4: Apply mechanical formatting to workspace source files.
- dbcab64: Where a document's frontmatter block starts and ends now has one implementation, `frontmatterBlock` in the new internal entry `@schlessera/brain-common/internal/frontmatter-block` (#2507). It follows the rule `parseFrontmatter` reads by. `frontmatterLength` moved there too, and core re-exports it. Five fixes follow. `brain validate` accepts a document whose frontmatter follows a byte order mark, and reports a `----` first line as missing frontmatter. `brain import --stamp` skips a file whose frontmatter follows a byte order mark instead of stamping a second block over it. The OKF bundle check sees frontmatter after a byte order mark. `brain hygiene` reads and keeps such a log file's frontmatter instead of rewriting it as body. `brain tags --apply` and the frontmatter key editor share one bounds and scalar reader. One rule is stricter than before: hygiene now refuses a log file whose closing fence has text after the dashes (`----`, `---x`). The public `splitFrontmatter` from `@schlessera/brain-ui-react` now reads a block that follows a byte order mark, has trailing whitespace after its opening fence, or is closed by a fence at the end of the file. It still returns an unclosed block as body. `bun run lint` refuses a frontmatter fence detected by hand in package source. The new entry, and its re-export from the ui-sdk's `internal/client`, are internal and carry no compatibility promise.
- 81f1240: Gemini dictation finishes Done faster and recognizes English with a fixed language hint. Google never sends `finished` or `turnComplete` after `audioStreamEnd`, so Done waited its full 3 s every time. Done now ends as soon as Google's answer reaches the end of the stream, and otherwise after 300 ms of quiet. Voice the microphone heard that Google has not yet signalled holds Done in a 1.5 s window, so words spoken just before Done are less likely to be cut off. The 3 s cap still bounds every wait (#3768). The minted token now locks a fixed English recognition hint, `languageCodes: ["en-US"]`, and the client repeats it, matching Deepgram's fixed `en`. With automatic detection, a short English segment had come back as Spanish (#3769).
- 4e65995: Let hosted chat turns run external compute jobs through the host (#3108). Both backends gain six host-executed tools, `brain_compute_health` through `brain_compute_collect` (`mcp__brain-ui__brain_compute_*` on Claude), in every interactive session's fixed roster, with exactly the inputs and envelopes of `brain compute`'s MCP tools; Claude sessions disallow the in-worker `mcp__brain__brain_compute_*` tools. The host binds the caller from the authenticated turn, applies the turn's frozen data-to-provider rules and provider masks before anything is uploaded, asks for every run on a `command` card that is never remembered (voice, no-grant and client-less turns are refused without one), records each decision as an `outward_action` `compute_run`, and reserves the job's estimate against the turn, conversation and day budgets together with its concurrency slot; unknown accounting refuses, and an instance without a ceiling runs with its cost unknown. Only built-in providers run on the host, with credentials the operator binds in `BRAIN_UI_COMPUTE_KEYS`; values never reach a worker, a record or a result. Job state lives in `BRAIN_UI_COMPUTE_STATE_DIR` (default `<DB_PATH>.compute`), masked from workers. A job outlives a turn that ends normally and is cancelled with one that is cancelled, times out, hits its budget or loses its authority. Each job is its own Activity run with the new `compute` origin, sent to clients that declare `capabilities.activityCompute`; an uncertain job stays open, flagged stuck. A collected job's output taints the conversation (`compute_output`). `/api/status` gains `runtime.compute`.
- 015fdae: `IconButton` takes an opt-in `reach`, as `Button` does: a reaching small button keeps its 28px paint under a coarse pointer and its target reaches 44px past it. A chat timeline step's safety mark uses it, so a step with a mark is no longer 16px taller than its neighbours and the mark no longer reserves 44px at the end of the row.
- a3395c4: Keep every open scope pause answerable and report unreadable index size with optional unknown-measurement metadata while preserving older numeric schemas. Select startup release ownership from the resolved worker branch, wait outside the writer gate, and revalidate policy and peer plans after capacity returns. Store shared-path conflict relations once with point lookups, and retain readable hardlink bytes independently of permission failures at another name.
- a3395c4: Pin observed version ownership before publication batching, recover dead over-cap copy charges atomically, and guard late-admitted conflict tables on every connection. Bound startup qualification to two views plus two retried releases, with all capacity waits outside writer gates. Store durable conflict relations once per path while preserving the released per-row response. Apply the independent index cap only to writable live indexes, label its scope events with optional index-capacity metadata and the host-default source, preserve unknown measurement wording in facts, and offer pause actions in the order the server accepts.
- a3395c4: Recover unpublished copy intents without quarantining healthy hashes or blocking boot under the storage cap, while preserving quarantine for genuinely missing published versions. Refuse reacquired folder plans that no longer match prepared sandbox mounts. Keep retained-consumer and failed-admission cleanup independent of ordinary release slots, transferring only failed deletions to a nonblocking retry owner. Preserve stored legacy conflict lists and the released per-row history contract, with durable conflict relations still stored once per path.
- 501e93e: On a stale apply, the media review card's "Changed since the preview" banner now reliably takes focus. Before, a slow frame could leave focus on the destination field.
- 1826620: A recording action refused because this page is still checking its own saved recordings now says "Recordings are still being checked. Try again in a moment." instead of "Recording in another Brain tab". The refusal is still immediate; locking and timing are unchanged. Another tab, another root's recordings store on the same page, and a recording in progress in any tab keep "Recording in another Brain tab".
- 63bb400: Reload safety evidence after a subscription exceeds its delta capacity, and name an unresolved source in grouped safety indicators when earlier triggers have been marked safe.
- 3c44ac6: Show safety history as unavailable for host-only voice histories and unsupported stored session keys instead of sending rejected requests and waiting indefinitely.
- 82fae0b: A share menu whose trigger sits near the left of a narrow or clipped lane, such as a diagram's share button on a phone, now opens toward the right instead of being cut off.
- 2defe5a: A spoken turn's transcript details now open from the turn itself (#3700). The glyph button under each recognized or voice-reply turn is gone. Each turn has one hidden "Details" control that shows as a pill when you Tab to it, or after you hover the turn. A right-click, Shift+F10, the ContextMenu key or a touch long-press opens the same dialog. A right-click while you have text selected in the turn keeps the browser's own menu, so Copy still works. The details themselves and their wording are unchanged.
- 70c1000: Keep a completed composer mic hold guarded until release so lifting a long touch cannot press Start or begin dictation.
- 96f52cc: A tool step's rail dot now sits on its header's first text line. It used to be pinned to the top of the step, so a step whose header row was taller than its label, such as one carrying a 44px safety mark, drew its dot above the text.
- 0f6296a: Keep established tracker announcement baselines through unavailable or unknown reads, so recovery does not repeat a completion, failure or pending interaction. Discard unwatched-work markers when their tracker is removed.
- a933006: Reopening a session whose turn is still running no longer clears its tracker. The seen observer could record proof from the turn id the live frames left on the answer before the history replay arrived. It now ignores an answer that is still being written, so the tracker stays until the turn has ended and its end is on screen.
- ea33e08: The chat turn header's speaker name now meets text contrast in the light theme: "You" and the assistant's name are drawn in the full-strength amber and teal instead of 80% of them, which measured 3.84:1 and 4.29:1 on paper.
- ea33e08: The chat turn header's time stamp now meets text contrast: it is drawn in the full-strength muted ink instead of 40% of it, which measured 2:1 in the dark theme. It also no longer shrinks when a long header wraps.
- 9df9192: Remove nine internal default-root wrappers that no entry point exported and nothing called. The public API is unchanged.
- 8e526b4: Stamp `pending.approvalTurnId` on transcript `tool_approval` and `tool_denial` replies in `replyToToolApproval`, and document why `mergeLive` deliberately clears `approvalTurnId` on pending approvals omitted from history replay until the host re-announces them.
- d6a3688: Removed: the `export` keyword from 478 module-level names that no other file imported and no entry point reaches. Names that were also unused in their own file were deleted. No entry point's exports changed.
- a63e564: After clearing an old untrusted mark from the Marked untrusted list, focus now reliably lands on the next row. It used to move on the next animation frame, which could come before the closing dialog was removed, so focus was lost.
- 2b9a69c: The WebSocket client is now composed from separately tested parts: the socket lease, the gated outbound path, inbound routing, reconnect healing, session restoration, turn retries and account services. Retry and answer receipts and session queue reports are handled through the typed frame handler map. Behaviour and the wire protocol are unchanged.
- Updated dependencies [cc10821]
- Updated dependencies [5af6897]
- Updated dependencies [8e35d4c]
- Updated dependencies [087ffdd]
- Updated dependencies [e66cf4c]
- Updated dependencies [be9f6f4]
- Updated dependencies [e3bf372]
- Updated dependencies [95a68ef]
- Updated dependencies [9e0e736]
- Updated dependencies [d7f8a2f]
- Updated dependencies [d64f893]
- Updated dependencies [4a8c43f]
- Updated dependencies [e8ea534]
- Updated dependencies [86003b2]
- Updated dependencies [4c541ad]
- Updated dependencies [cc326cc]
- Updated dependencies [1140799]
- Updated dependencies [edca990]
- Updated dependencies [60d7967]
- Updated dependencies [3aadc8d]
- Updated dependencies [141c243]
- Updated dependencies [43d73cb]
- Updated dependencies [c67d588]
- Updated dependencies [8fd742d]
- Updated dependencies [ade18f3]
- Updated dependencies [969a020]
- Updated dependencies [d226c76]
- Updated dependencies [a94e8f0]
- Updated dependencies [134c0ee]
- Updated dependencies [eef14f5]
- Updated dependencies [248db5e]
- Updated dependencies [5270e30]
- Updated dependencies [c7717da]
- Updated dependencies [8688349]
- Updated dependencies [69b51f1]
- Updated dependencies [8688349]
- Updated dependencies [3778181]
- Updated dependencies [3b3c1be]
- Updated dependencies [3b3c1be]
- Updated dependencies [4563491]
- Updated dependencies [e886ec4]
- Updated dependencies [e886ec4]
- Updated dependencies [e886ec4]
- Updated dependencies [e886ec4]
- Updated dependencies [2a0a73d]
- Updated dependencies [2a0a73d]
- Updated dependencies [d1316ea]
- Updated dependencies [7205b47]
- Updated dependencies [252de7d]
- Updated dependencies [b26ba78]
- Updated dependencies [e802981]
- Updated dependencies [252de7d]
- Updated dependencies [e802981]
- Updated dependencies [c29fd0f]
- Updated dependencies [c29fd0f]
- Updated dependencies [e802981]
- Updated dependencies [252de7d]
- Updated dependencies [252de7d]
- Updated dependencies [252de7d]
- Updated dependencies [252de7d]
- Updated dependencies [b26ba78]
- Updated dependencies [93908f4]
- Updated dependencies [b26ba78]
- Updated dependencies [b26ba78]
- Updated dependencies [c29fd0f]
- Updated dependencies [c29fd0f]
- Updated dependencies [a07a36a]
- Updated dependencies [252de7d]
- Updated dependencies [a07a36a]
- Updated dependencies [b26ba78]
- Updated dependencies [788bee7]
- Updated dependencies [788bee7]
- Updated dependencies [39475cd]
- Updated dependencies [39475cd]
- Updated dependencies [e70862d]
- Updated dependencies [a025c93]
- Updated dependencies [d3ad92a]
- Updated dependencies [ee281ee]
- Updated dependencies [ee281ee]
- Updated dependencies [2050ebc]
- Updated dependencies [2770d2f]
- Updated dependencies [d51b3da]
- Updated dependencies [b65bcd1]
- Updated dependencies [b528a1b]
- Updated dependencies [b528a1b]
- Updated dependencies [b528a1b]
- Updated dependencies [9d08dc1]
- Updated dependencies [ad56343]
- Updated dependencies [14b735a]
- Updated dependencies [add6266]
- Updated dependencies [f1c1db9]
- Updated dependencies [d2afb0a]
- Updated dependencies [79c3b05]
- Updated dependencies [e9c58ff]
- Updated dependencies [d726a23]
- Updated dependencies [aaba641]
- Updated dependencies [00e9dea]
- Updated dependencies [b7b087d]
- Updated dependencies [35217d2]
- Updated dependencies [2a8f7e0]
- Updated dependencies [5530438]
- Updated dependencies [7cba33a]
- Updated dependencies [248f512]
- Updated dependencies [151f910]
- Updated dependencies [e816951]
- Updated dependencies [76621b2]
- Updated dependencies [1ea2609]
- Updated dependencies [5270e30]
- Updated dependencies [b4b9204]
- Updated dependencies [81cdb77]
- Updated dependencies [d33dec3]
- Updated dependencies [8d7dd90]
- Updated dependencies [c82e30a]
- Updated dependencies [3715b29]
- Updated dependencies [00e9dea]
- Updated dependencies [a9bcdbd]
- Updated dependencies [a3395c4]
- Updated dependencies [d824fc8]
- Updated dependencies [7e861bd]
- Updated dependencies [f3490fb]
- Updated dependencies [ec48573]
- Updated dependencies [fb999b8]
- Updated dependencies [b6c330a]
- Updated dependencies [a12515e]
- Updated dependencies [4d37694]
- Updated dependencies [d6426a7]
- Updated dependencies [a75d54a]
- Updated dependencies [8752570]
- Updated dependencies [b16352f]
- Updated dependencies [a09942a]
- Updated dependencies [f036133]
- Updated dependencies [edf1a3b]
- Updated dependencies [0ef4dff]
- Updated dependencies [65bb1e4]
- Updated dependencies [74008ea]
- Updated dependencies [dbcab64]
- Updated dependencies [eec6847]
- Updated dependencies [f3cfcba]
- Updated dependencies [723280e]
- Updated dependencies [a3395c4]
- Updated dependencies [51d0f6d]
- Updated dependencies [00e9dea]
- Updated dependencies [571858f]
- Updated dependencies [4e65995]
- Updated dependencies [23e3288]
- Updated dependencies [b16352f]
- Updated dependencies [015fdae]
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
- Updated dependencies [ab48787]
- Updated dependencies [46085b2]
- Updated dependencies [a3395c4]
- Updated dependencies [b5598e2]
- Updated dependencies [3fce93b]
- Updated dependencies [41b6221]
- Updated dependencies [0f6476d]
- Updated dependencies [9c7eb25]
- Updated dependencies [b16352f]
- Updated dependencies [524986d]
- Updated dependencies [00e9dea]
- Updated dependencies [5b00663]
- Updated dependencies [bbf4892]
- Updated dependencies [6f62b24]
- Updated dependencies [d6a3688]
- Updated dependencies [2f8f11d]
- Updated dependencies [f7eb0e4]
- Updated dependencies [344d2dd]
- Updated dependencies [09a79f6]
- Updated dependencies [86dff9e]
- Updated dependencies [a947ff1]
  - @schlessera/brain-ui-kit@0.45.0
  - @schlessera/brain-ui-sdk@0.45.0

## 0.44.0

### Minor Changes

- 5fba3ec: Recording timestamps now measure complete emitted WebM/Opus audio rather than elapsed delivery time. This changes the meaning of exported LocalCaptureChunk and Recording duration fields; existing stored timestamps remain readable. The ten-minute audio cap and 100-MiB budget remain. A separate eleven-minute monotonic backstop retains interrupted audio. Unsupported formats, including audio/mp4, retain conservative wall-time accounting.
- 603a754: Complete interactive share filing through session-bound authoritative receipts and verified original-file dispositions, with durable replay and recoverable cleanup.
- 7d57849: Bound live dialogue failure drains and history/startup storage waits using a ten-second technical budget. During app shutdown, bound real outstanding native SQLite requests on both the shared UI/journal and separate lease writers throughout cleanup while preserving CLI grace, protected writers and genuine Activity errors. Indeterminate writes stop only the failed epoch and remain owned until actual settlement; late commits are historical data, never replayed live effects. Add an honest indeterminate diagnostic and an exported storage-settlement error whose cleanup promise observes continuing real cleanup.
- 7c63003: Show compact accessible live transcript qualifiers with original source, playback and restoration evidence; keep host instructions in keyboard-accessible technical details, preserve active reading focus through new arrivals, and link exact requests and results.
- caae12d: Add the complete Storage Settings pane: separate capacity observations, owned-store maps and equivalent lists, large-file inspection, owner maintenance, fresh attachment removal review, durable per-file outcomes and retained Undo. Preserve root/account boundaries, Settings navigation, current-file versions and explicit unknown evidence.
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

- a769d0f: Add accessible inline and static diagram renderer packs with authored narrow layouts, readable viewer fallback and print-themed sharing.
- d83e438: Arrange Discovery in deterministic outgoing-hop bands and predecessor-informed wedges, with counted hop groups, a placement explanation and a brief notice after changed-data updates. Preserve individual note access through zoom and the grouped list.
- 0c68c2b: Reveal outgoing Discovery links with original-root hop distances, bounded response-based counts, accessible loading and recovery, reset controls, and reduced-motion-aware placement. Add action description and loading props to the UI kit.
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

- 0adc5c0: Show recognized speech inline with voice-service replies and background task results, with unverified service provenance, exact fragment evidence and bounded local arrival order. Keep optional review and legacy draft ownership separate from permitted conversation tasks; explain that the voice service already received audio while a legacy Brain task draft remains unsubmitted. Recognition remains temporary and is not authenticated chat history. The React root gains additive client-state evidence and local draft-provenance fields; wire frames and provider-facing history are unchanged.

  Discard removes recognition belonging to the current draft while preserving earlier submitted or consumed speech and the cumulative replay guard.

- 498a601: Let the owner read a private managed-worktree finding's details from its hygiene review card. The review read says per request whether this caller may read them, and `GET /api/hygiene/review/details/:itemId` returns the recorded owner, repository, revision, starting commit and changed paths to the owner principal only; every delegated agent and ambient principal is refused, and the replicated card stays opaque. `HygieneCard` gains a `details` slot, and the full card shows an inline Private details disclosure that fetches on opening and keeps the details in memory only.
- abf5b3e: Seed new live conversations from authorized prior chat text, retained spoken evidence and exactly joined completed host facts on both voice services. Add optional frozen history and actual selection coverage to the live API; preserve native binding fences, whole-item byte bounds and no effect replay. Disclose prior-text transfer and incomplete context on Start and re-entry.

  Breaking before 1.0: voice starts must echo the exact profile disclosed on explicit Start. Legacy clients sending an undisclosed start now receive a correlated refusal before any provider or chat-history work. New clients keep voice unavailable on older hosts without the public hello profile. Enter and Cancel transfer no prior chat text. This privacy admission correction is directed on #3178; ordinary same-entry recovery retains explicit Start consent only for an unchanged effective disclosure.

  Preserve pre-journal typed prefixes and exact assistant range positions when cross-stream order is unwitnessed; qualify ambiguous omissions conservatively. Live user text requires recorded source provenance; omit unproven legacy or host-generated user items whole with partial-context gaps, preserving native answers as historical data. Exact turn joins protect duplicate text and newest running questions across page/receipt eviction and restart. Actual provenance read errors or contradictory positive identities refuse startup. Add host-only causal newest references so omission qualifiers remain truthful.

- 85873db: Add the live conversation client with reviewed semantic commits, PCM capture and playback, lifecycle resync and continued ordinary chat progress and interaction. Add advertised resumable speech pause, opening-request correlation and independent agent-profile routing while preserving final stop and phase-1 dictation.
- 00a583b: Keep GPT-Live connected across missing input correlation IDs. Replace the prior close-on-missing behavior with bounded unassigned recognition carrying exact fragments and session intervals, separately reviewed without guessed input or native-work association. Add unassigned recognition/delegation events to the conversation contract. Explicit mismatches and permission guards remain enforced.
- a754ad0: Start each Maintenance graph finding category collapsed, with independent accessible controls for Orphans, Unreachable from root, Broken links, and Stale notes. Preserve each category's choice during refreshes and filter changes.
- cd54454: Route Mermaid fences and source files through the bundled content renderer. Share exports and browser printing use opaque white print tokens, with vector labels in static exports. Preserve existing light and dark screen rendering and legacy sharing entry points.
- 5322d30: The turn journal records the brain's disposable search index by metadata only (#2873). `.brain-index/brain.db`, its `-wal`, `-shm` and `-journal` sidecars and an index publication copy keep their path, size and change stamp in history, so every refresh still shows as a change, but their bytes are no longer copied into retained objects. A governed turn's journal finish no longer copies a whole new index version after each automatic refresh.

  Breaking before 1.0, ruled on #2873: index versions were byte-retained, readable and restorable, and now are not. Their `JournalVersion` carries the new `metadataOnly: true` and an opaque change `stamp`, and no `hash` or symlink `target`; preview answers `reason: "metadata_only"`, raw download is 404, versions retained by earlier releases are presented the same way, and history revert and Undo exclude the index as `metadata_only` (including versions retained by earlier releases) and leave it to the following index refresh, without marking the operation partial. Rebuild the index with `brain index --force`. A metadata-only version is not a missing version and does not make a turn partial. The history reader lists these entries under "Search index · metadata only" with no review action. Every other path, including other names inside `.brain-index/`, keeps its exact retained bytes. Existing history rows are kept; the bytes earlier releases retained for them are purged (#2903).

- 046b6ae: Expose authoritative optional journal configuration coverage and its compact accessible disclosure badge. Keep changes ahead of complete, filterable coverage inventories, separate missing retained versions and ignored paths, and preserve inspection state on same-turn refreshes without changing counts, retention or authority.
- 1d63f9c: Keep a confirmed answer settled when another tab's pending ownership takeover finishes after its queue entry was removed or replaced.
- f62ce30: Expose trusted build-time content-renderer pack registration and authenticated
  module renderer metadata. Missing bundled packs retain source with an explanatory
  note; development roots report known module version skew once.
- fd9c450: Render bundled content packs in markdown fences and file previews with lazy loading, isolated error fallbacks and surface-aware themes.
- f48c83d: Organize Settings into seven consistent panes across phone, tablet and desktop.
  Move Appearance and Input into their own pane, provider connections and web
  search into Accounts, and always-allowed tools into Security. Add manual
  keyboard tab navigation and preserve selection across responsive layouts.
  Closing Settings returns to its opener across width changes without taking
  focus from a newly selected destination.
- b7d1dfd: Validate retained chat identities before session recovery or live voice admission. Missing chats report a scoped SESSION_NOT_FOUND error and offer explicit New conversation recovery while preserving unsent drafts. Known chats and imported-history recovery remain supported, with no implicit replacement or replay of failed work. Live-opening rejections retain request correlation, while independent history failures still retire late provider openings before explicit retry. A rejection for a retired opening releases an explicitly entered replacement without changing its selection or microphone consent.
- caae12d: Show layered Storage observations, server-qualified growth and capacity scenarios,
  pressure causes and honest notification receipts. Add a persistent owner-scoped
  status and authenticated Storage notification link while preserving file selection,
  review and Undo.
- 9b8239d: Record and show host turn lifecycle, admission and first-frame timing alongside unchanged backend-run durations.
- 9423920: Negotiate host permission outcomes in the client and add scoped voice refusals with an earcon and visual fallback when exact permission speech is unproven. Keep approval controls, original-input attribution, once-only cues, terminal and reconnect receipts tied to the host's actual result. Publish posture-denied outcomes without raising a grant card.

### Patch Changes

- 4349af3: Retain successfully persisted external Claude auto-memory as attributed steering history with raw versions, taint evidence, authenticated review/revert and conflict-safe Undo. Interrupted or refused persistence remains explicitly incomplete.

  Keep expanded journal details within the viewport when long retained paths or unavailable-reason text is reviewed at 200% zoom.

- 210b35c: Keep destination pane shadows and opening effects inside the content region, leaving the phone navigation and safe-area strip unshaded in Sessions, Settings and Files.
- 2b935b1: Restore focus after disconnected hygiene details have closed, preserving deliberate focus changes.
- fb219e0: Keep shared originals durably in their authenticated account until dismissal or
  complete server intake. Recover review and prior confirmation after reload or
  same-account authentication, coordinate tab ownership with native browser locks,
  and include retained shares in intentional sign-out cleanup.
- 9d1e078: Keep history-load diagnostics private while preserving voice-opening cleanup and draft recovery.
- 8cb0fdb: Require actual headroom below the existing finite scope continuation ceiling, including a fresh eligibility check before accepting Continue. Explain exhausted recovery with Stop only, preserve exact observed counts, and remove stale Continue retries and announcements.
- 47c55df: Require Start again when entering a new live conversation after leaving voice.
- 19eec44: Name only supplied shared metadata in the filing prompt.
- 8401156: Keep live conversation status and permission guidance clear as text grows, make the unsent transcript keyboard scrollable, and fit both disclosure actions on screen. Bound the strip on short screens so permission cards remain reachable while microphone and leave controls stay visible. Direct permission decisions to the screen while current voice services cannot attribute a spoken refusal to the user. Keep microphone and connection notices visible alongside review text without duplicating them inside the transcript. Keep reply controls in fixed positions and bridge brief playback gaps in the displayed Speaking status and Stop reply availability without changing microphone or interruption guards.
- 5f5178c: `HygieneCard` accepts optional caller copy: `stateText` replaces the wording of any state, including the fixed outcome, and `busyLabel` replaces the applying label, as inert text; omitting them keeps every file default. The hygiene review uses them for a managed-worktree finding, so its card describes the removal or the check instead of a file edit: a finding with no repair offers "Check again" and says a worktree verified clean and unused may be reclaimed automatically, a confirmed removal reads "Worktree removed", another cleared finding reads "No longer needs review", and an uncertain reply reads "The outcome wasn't confirmed. Check again."
- 66c370b: Keep queued replies visible when a reconnect history read overlaps turn completion. Re-read an invalidated snapshot once and refuse a second invalidated snapshot instead of replacing newer delivered messages.

  Preserve the live assistant message when refreshed history inserts its missing user row.

- 2c85589: Keep the journal's polite accessibility status consistent with late authoritative cost and completion updates, preserving known zero versus unknown cost and clearing expired or inactive-session announcements without repeating unrelated updates.
- d2b4cf9: Keep Submit visible for custom Other answers, refuse blank text, and submit the
  current draft through the existing answer path. Add optional controlled Other
  text props to the kit card so switching choices preserves the custom draft.
- 0e2e32f: Keep microphone capture open when user speech overlaps digitally silent live audio or a silent reply tail. Track potentially audible samples on the browser audio clock, flush currently queued output when the user takes the floor or a permission tone plays without retiring the provider's epoch-wide output identity, and preserve real reply interruption and explicit stop behavior. Start now waits visibly for readiness and resynchronization, opens capture when both complete, preserves an explicit Resume across late receipts from the old epoch, and reports microphone permission or device failures without reopening after mute or reconnect.
- 36074ef: Place background task answers where their words arrive in the live discussion, retaining stable display positions across streamed updates and reconnects. Window generated speech together with backend messages and distinguish restored speech whose original position is unknown.

  Preserve recovered replay prefixes and complete Markdown/link/classified-block semantics across interleaved chunks. Declare the existing Markdown decoder directly for exact escaped-text source ranges.

  Copy and export complete original answers, including earlier arrivals and classified or tool-backed blocks, independently of transcript display filtering.

  Preserve latest-turn Retry actions and source ordered-list numbering across arrival ranges.

- 55108a6: Give file and file-tree loading placeholders accessible names without adding live announcements.
- 932d2b3: Keep focused query fields, filter and suggestion chips, tightly padded controls and edge rows visible inside rounded or clipped containers in both themes.
- 55dbf1c: Retain session-stable prompt appends and deliver changed host facts in owned new tail context, preserving user history and unknown device capabilities.
- f4fd0de: Keep live conversation capture running when the first automatic background task receives its backend session identity. Associate only the admitted request and host turn, preserve independent typed drafts, and retain teardown when navigating to another chat. After leaving voice, preserve legacy typed-session adoption even when the host omits draft correlation, while rejecting late known contextual request identities.
- ed6b0c5: Preserve a shared message's draft and attachments when its session arrives after navigation or a new chat.
- f6f5c71: Hide remaining printed keyboard hints on touch-only surfaces while preserving tap controls and keyboard bindings.
- 83252ad: Retain fixed voice closure diagnostics through pauses, clearing them on restart or exit without retaining remote message text.
- 9eb6c83: Preview SVG files as images with a raw-source toggle, and select light SVG image palettes when printing the app.
- 77f35ef: The hygiene review card no longer offers "Open file ›" for a managed-worktree finding. Its path, `reference-worktree://<worktree id>`, is a logical identity rather than a brain file, so the card shows it as text and keeps the host's explanation; Markdown findings still open their file.
- Updated dependencies [e1b8980]
- Updated dependencies [d99f399]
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
- Updated dependencies [210b35c]
- Updated dependencies [7c63003]
- Updated dependencies [caae12d]
- Updated dependencies [7eedceb]
- Updated dependencies [07bf0ee]
- Updated dependencies [d2bb3b3]
- Updated dependencies [11239d6]
- Updated dependencies [0c68c2b]
- Updated dependencies [8fc9663]
- Updated dependencies [fb219e0]
- Updated dependencies [39d16cb]
- Updated dependencies [0316ccf]
- Updated dependencies [1977f52]
- Updated dependencies [d3a49c1]
- Updated dependencies [498270f]
- Updated dependencies [800d965]
- Updated dependencies [8351c98]
- Updated dependencies [aeaaf77]
- Updated dependencies [9a3af9b]
- Updated dependencies [4ba50d8]
- Updated dependencies [bde209b]
- Updated dependencies [5e6446a]
- Updated dependencies [cf25c12]
- Updated dependencies [498a601]
- Updated dependencies [f3c6fdc]
- Updated dependencies [477c8f7]
- Updated dependencies [62cb35c]
- Updated dependencies [1135899]
- Updated dependencies [ea4c76c]
- Updated dependencies [c06dbb4]
- Updated dependencies [d6a07c4]
- Updated dependencies [5f5178c]
- Updated dependencies [c89045b]
- Updated dependencies [b2f2f25]
- Updated dependencies [abf5b3e]
- Updated dependencies [85873db]
- Updated dependencies [07bf0ee]
- Updated dependencies [00a583b]
- Updated dependencies [e261d53]
- Updated dependencies [3f68a36]
- Updated dependencies [9bebef7]
- Updated dependencies [cd54454]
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
- Updated dependencies [d2b4cf9]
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
- Updated dependencies [932d2b3]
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
- Updated dependencies [f6f5c71]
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
  - @schlessera/brain-ui-kit@0.44.0

## 0.43.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.43.1
- @schlessera/brain-ui-kit@0.43.1

## 0.43.0

### Patch Changes

- Updated dependencies [4af7b2f]
  - @schlessera/brain-ui-sdk@0.43.0
  - @schlessera/brain-ui-kit@0.43.0

## 0.42.1

### Patch Changes

- Updated dependencies [b6f9060]
  - @schlessera/brain-ui-sdk@0.42.1
  - @schlessera/brain-ui-kit@0.42.1

## 0.42.0

### Minor Changes

- 9988109: A chat link or image whose scratch file has been cleared now reads as expired instead of opening a "File not found." error (#1657). The link keeps its words, followed by a muted "expired", and no longer opens anything; an image becomes a small placeholder holding its alt text and the same label. Both carry "expired" in their accessible names. Opening such a file in the viewer shows "This file has expired" rather than an error. Only files under `.brain/scratch/` are checked, with one `HEAD` request on the existing raw files route per file; links elsewhere keep their current not-found behaviour.
- 857ab01: Enforce per-turn tool-call, wall-time, observed changed-path and write caps through the existing worker lifecycle and shared journal observations. Interactive turns freeze for a finite, once-per-dimension Continue or Stop decision; the free-space floor and true voice remain Stop-only. Retain scoped decisions, interruption/recovery receipts and truthful observation coverage in the existing turn disclosure and expose actual limits in This chat. Independent host deadlines and resource/storage limits remain binding.
- 6f74aaa: An answer whose turn-temp link was promoted into scratch now shows the link to the copy in the open conversation as soon as the turn has ended, with no reload and no marker (#1698). The server sends the turn's clients a new `message_links` frame (`{ sessionId, turnId, links: [{ from, to }] }`) for each promoted file, and the client rewrites those link destinations in that turn's answer, outside code, exactly as the saved answer was rewritten. A turn with no promotion sends nothing. For backend authors, the `promotion` activity event gains optional `aliases` listing other spellings of a link to the same file.
- 2151826: Show a dismissible saved-state warning at the existing 75% threshold using the
  backend's actual admission measurement. Preserve its age, dismissal across
  reloads, changed-allowance invalidation, quiet history, voice and focus behavior,
  and the existing reviewed continuation. Add optional result/history observations
  and provider allowance metadata without changing capacity or admission.
- 857ab01: Enforce admitted turn, conversation and UTC-day list-price inference budgets using completed response receipts, retained Activity usage and unknown-price token fallback. Share measured limits and once-only warnings with the existing turn disclosure; preserve partial work and reviewed conversation handoff on a named budget stop.
- f5433b3: Require existing per-use approval for visible outward commands in interactive turns, preserve force-push and voice refusals, and retain irreversible admission receipts in the turn journal. Explicitly disclose opaque HTTPS-script and unavailable outward MCP descriptor coverage.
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
- 56bad96: Recover retained artifact loads with truthful failure states, manual retry, confirmed preview expiry and keyboard focus return.
- 67a48ca: A server running as root now says so (#1638). Its agent workers run as root too, and although they have no capabilities and a read-only `/proc`, they can still read root-owned files and connect to root-owned and abstract Unix sockets. The server still boots. It logs that warning once at boot, reports it on `GET /api/status` as `runtime.workerHost.rootServer` (typed on `WorkerHostStatus` in `@schlessera/brain-ui-sdk/protocol`), and the app shows a standing notice above the composer that links the hosting guide's section on running the server as a non-root user.
- 3212c7d: Allow reviewed handoffs to any available profile, including the source conversation's own backend. Every handoff starts a distinct linked conversation. Preselect the source profile when recovering from `session_too_large`, closing the single-backend dead end while preserving review, reference checks, recording and idempotency. This is an additive contract behavior change: the same-backend refusal is removed.
- 52cbd1d: Add authenticated per-chat governed or strict preferences in the model picker's This chat section. Successful saves affect the next interactive turn, preserve the policy lower bound, and bind first-turn choices through the existing draft identity. Show voice facts read-only and unavailable limits as unknown.
- 857ab01: Retain explicit shared-window conflict versions and let authenticated users keep a selected observed version or both through the existing history operation, with raw-state checks, numbered exclusive siblings and journaled Undo.
- 1c20df8: The server now learns at boot whether its host can run agent workers, instead of finding out on every turn (#1632). Boot probes the agent worker boundary (the restricted envelope too while autonomous work is enabled), logs a failure once with its named requirement, and keeps running. `GET /api/status` reports the latest probe as `runtime.workerHost` (typed as `WorkerHostStatus` in `@schlessera/brain-ui-sdk/protocol`), every turn's own probe re-records it, and the new authenticated `POST /api/status/worker-host` re-runs the probe. While the host is unavailable, the app shows a notice above the composer that names the requirement, links the hosting guide's container section and offers "Check again". The composer stays usable. A turn sent anyway is still refused by its own probe, and its failure card now says the server can't run agent turns and shows the requirement, without offering a retry. Every turn still runs the probe: a passing result is never cached.
- 2b196b3: Every agent worker now runs under resource limits, so one runaway turn cannot exhaust the host (#1660). `prlimit` sets the process, per-process memory (`RLIMIT_DATA`), file size and open file limits inside the worker before the agent starts. Where the server runs alone in a delegated cgroup v2 subtree, such as a systemd unit with `Delegate=yes`, each worker also gets its own cgroup with `memory.max`, `pids.max` and `cpu.max`. The defaults are far above normal use: 4096 tasks, half the memory the server has (physical memory, or a lower cgroup cap above it), 16 GiB per file, 65536 open files and all CPUs but one. `BRAIN_UI_WORKER_LIMITS` overrides them, for example `memory=8GiB,pids=2048,cpu=2`. A host without `prlimit` (util-linux) now refuses agent turns and names that requirement. `GET /api/status` reports each limit as enforced or absent, with the reason, under `runtime.workerHost.limits` (`WorkerLimitsStatus` in `@schlessera/brain-ui-sdk/protocol`). The agent is told the same limits before it starts. A cgroup limit hit is recorded in the run's Activity next to the step that caused it. A limit that ends the worker fails the turn with the new first-party class `worker_resource_limit`, which names the limit. Backends report hits through the new `resource_limit` activity event.

### Patch Changes

- a8fbaa3: Report refused Claude worker-state copy-out as `worker_state_save_refused`, preserving actual turn usage, host cancellation and exhaustion precedence. Show an incomplete-save card with scoped Retry and disclose that retry does not recover unsaved transcript or agent memory.
- ea12d65: Keep classified answer blocks after reloading a conversation whose temporary
  artifact links were promoted to persistent scratch. Saved blocks follow the
  rewritten text and retain correct spans regardless of classification timing.
- 52cbd1d: Keep keyboard focus on the control a user selects while the Search panel opens.
- 3212c7d: Scope Claude worker state to the resumed conversation, reserve tmpfs headroom before copying, and offer a reviewed handoff when a session is too large. Automatically archive idle transcripts after 30 days and restore archived history and resumes transparently. Refuse oversized pi sessions before launch with growth headroom and classify snapshot overflow as `session_too_large`. Register `session_too_large` in `FIRST_PARTY_FAILURE_CLASSES`, so a reviewed report keeps the class.
- acec591: Preserve all first-party failure classes in reviewed failed-turn reports through the shared FIRST_PARTY_FAILURE_CLASSES SDK registry. Unregistered third-party classes still report as unknown. The additive SDK export ships in a minor release (#1619).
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
  - @schlessera/brain-ui-kit@0.42.0

## 0.41.0

### Minor Changes

- 45326b1: Show follow-ups that are still waiting for the agent, and keep them through a reload. A message sent while a session is busy no longer appears in the chat until the agent takes it: it waits as a `pending` pill in the right half of the row above the composer, and its full text opens on hover, keyboard focus or a tap. Three or more show the oldest pill and a `+N pending` summary that opens a read-only `Pending follow-ups` sheet. When the agent takes one, its pill goes and the message appears in the chat once, where it entered the conversation; a dropped one leaves with its reason. The host reports each session's queue in a new `session_queue` frame (`server_hello.capabilities.followUpQueue`, sent only to clients that declare the same flag in `client_hello`) after a reconnect, after `session_resume` and on every change, so a reloaded or second client rebuilds the same stack. The kit adds `PendingFollowUps` and `followUpLabel`, and `ListRow` gains `describedBy` for pills.
- 637d2c4: Label pending follow-up and working-session pills with a few words from a small, fast model. A host that passes `createApp({ labeller: { provider } })`, with any value of core's `CompletionProvider` shape, gets a 2–4 word label for each queued follow-up (on `QueuedFollowUpView.label`, sent again in `session_queue` when it arrives) and for each session's latest request (on `ChatSession.label` in `GET /api/sessions`, stored so a reload or restart reuses it). Labels are plain text of at most `PILL_LABEL_MAX_CHARS` (32) characters. Pills render at once with their fallback, the session title or the start of the prompt, and keep it when the labeller is off, which is the default, or fails. With a labeller set, the text of every queued follow-up and turn request goes to its provider, which may be a different vendor from the session's backend. Calls are counted in `brain.labeller.calls`. The app's pending follow-up pills print the host's label when there is one.
- 07f5a26: Record on the device without a server voice session. `startLocalCapture` opens the microphone and records with MediaRecorder (`audio/webm;codecs=opus`, else `audio/mp4`), handing each chunk to a sink with its start and end in milliseconds; `stop(reason)` resolves once the final chunk was handed over and the microphone released. It makes no network request. `detectLocalCaptureSupport` reports whether the page can: a supported container, a Blob write to IndexedDB and a secure context, without touching the microphone.

  A root created with `localCapture: { sink }` offers it in the composer: with the host unreachable, the mic becomes "Record on this device", and a tap records into the sink. A recording stays one when the host comes back, and a dictation never turns into one. A refused microphone and a browser that cannot record on the device each get their own copy, and the latter shows no mic. Without the option nothing changes: online and offline, the mic dictates as before. Shipped builds leave it off until recordings are stored durably.

  The kit `Composer` gains `mic` (off hides the microphone) and `micLabel` (its accessible name when the capture is not dictation).

- f508e27: Keep the composer's drafts on this device across a reload. The authenticated `GET /api/vpn-check` probe now also returns `accountKey`, an opaque name for the signed-in account on this host and brain root that stays the same across sign-out and sign-in as the same owner, differs between hosts and roots, and is never given to an agent principal. The client writes every draft (text and images), the voice review text, the selection, the focused element and the transcript position to IndexedDB in that account's partition a moment after each change, and opens the partition only while it holds the same key. After an authenticated boot as the same account they come back: the text, images and review text, the selection and focus, then the place in the transcript. Another account restores nothing. A write the browser refuses shows `Couldn't save your draft on this device.` in the composer's hint and is never reported as kept, while editing goes on. Staged track files still live in this tab only. The stored drafts are not encrypted and are not protection against someone with access to the device.
- 89498a3: A service-worker update no longer reloads the page during a voice dictation or
  while dictated text waits in the review card, even when the composer's text
  field is empty. The reload waits for every update hold registered on the root
  and fires once when they are all idle. `registerUpdateHold(root, { busy,
subscribe })` lets other local work hold the reload the same way; the shell's
  `isBusy` option still adds its own work.
- ca68cbc: Add the local recording sheet, recording tray and editable transcript review; commit accepted text to the device-local draft before deleting its audio.
- 9a89d4a: Show configured profiles that cannot run now, with their reason, in the handoff sheet. `AgentBackend` gains an optional `listUnavailableProfiles()` returning `{ id, label, reason }`, with `reason` from the closed `PROFILE_UNAVAILABLE_REASONS` enum (`needs-credentials`). The Claude backend reports a profile whose required environment key is missing; pi lists every configured profile and omits the member. `GET /api/providers` gains an optional `unavailable` list beside `providers`, absent when empty: the runnable roster, routing and handoff resolution are unchanged, and the host drops any entry whose reason is not in the enum, so no key name or other backend text reaches a client. The handoff sheet's To list shows these profiles on other backends after the runnable ones, disabled and reading `needs credentials`; they cannot be chosen.
- b0815ec: **Breaking (pre-1.0, ruled on #1053):** narrow the public surfaces that were public only because a public declaration reached them, and move the names whose classification was uncertain.

  - `@schlessera/brain-ui-server`: `WsHost` keeps its configuration fields, `registry` and `close()`. Its connection, client-set, catalog, turn, activity, inbox, draft, label and classification members are `@internal`, as are the matching `WsHostOptions` fields. `SessionCatalog` and `createSessionCatalog` move to `@schlessera/brain-ui-server/internal`; a custom session catalog is no longer supported, so build the host with `createApp`.
  - `@schlessera/brain-ui-react`: `useChatStore`, `useFileStore`, `useShareStore`, `useUIStore` and `useVoiceStore` are typed as `ShellStoreHook<View>` over the new `ChatShellState`, `FileShellState`, `ShareShellState`, `UIShellState` and `VoiceShellState`, which hold the fields a shell reads and calls. The selector form and the `getState()`/`subscribe()` statics remain; `setState` is no longer typed. `activeChat`, `anyStreaming` and `hasPendingShare` take the views. `ShareIntakeState` is no longer exported, the full store state types leave the public surface, and `BrainUiRoot.stores` is `@internal`.
  - Moved to `/internal`, with no compatibility promise: `collectStats` and `CollectStatsOptions` (`@schlessera/brain/internal`); `MAX_ROUTE_BYTES` (the new `@schlessera/brain-geo/internal`); `applyExportLinkPolicy` and `protectExportLinkDestinations` (`@schlessera/brain-render-template/internal`); `TOKENS`, `LIGHT_TOKENS`, `canvas` and `TokenName` (`@schlessera/brain-ui-kit/internal`); the SDK's bridge-tool handlers (`handleAskUser`, `handleAskUserForm`, `handleAskUserList`, `handleAskUserRank`, `handleGetCurrentLocation`, `handleQueryActivity`, `handleRequestImageMask`, `handleShowBlock`, with `ImageMaskHandlerOptions` and `LocationHandlerOptions`), `wrapCommand` and `execWrapperSpawnOptions` (`@schlessera/brain-ui-sdk/internal`); `describeRetry`, `canonicalModelId` and `resolveThinkingLevel`, from every SDK entry (`/internal` and `/internal/client`); `createToolRendererRegistry`, `pruneStoredShares`, `ShareTargetError`, `isShareTargetRequest` and `handleShareTargetRequest` (`@schlessera/brain-ui-sdk/internal/client`). `registerShareTarget` and `readShareLaunchParams` stay on `/share-target`.
  - Kept and documented: `repoRelativePathSchema` (module config schemas), `MEASURED_RUNTIME` and `runScrape`.

  The migration list is in `docs/decisions/public-export-boundary.md`.

- 67aea56: A restored approval card now follows the host. When the host advertises session recovery, a card it re-delivered after a reload stays answerable only while the recovery envelope lists its request as pending. Otherwise it turns read-only, without Allow or Deny, and says why: `answered on another device`, `ended with the turn` or `no longer yours to answer` (after a 401/403 read or a revocation, which also drops the card's request and turn identities). Nothing is sent when a card closes. The read is the tracker client's existing recovery read, now also made for a session that holds a restored card. A turn shell's header shows the host's `startedAt` for its turn when the envelope's latest turn is that one, and no time otherwise, instead of the page's clock. Without the capability, cards behave as before. `ToolCall` gains `approvalTurnId` and `readOnly` (a `RestoredApprovalClosure`), and `ChatMessage` gains `turnShell`.
- daf4546: Run the scripts of HTML files in the file viewer, isolated from the app. A new authenticated `GET /api/files/html?path=…` serves an `.html`/`.htm` file under the same path, auth and size rules as `?raw=1`. Its CSP `sandbox allow-scripts` directive gives the document an opaque origin, and `connect-src 'none'` and `form-action 'none'` keep it off the network. It is the only response sent with `X-Frame-Options: SAMEORIGIN`; every other response keeps `DENY`. The viewer's preview now loads that route in an `allow-scripts` iframe, and an "Open in new tab" link opens it full-screen with the same isolation. A previewed page cannot read the app's DOM, cookies or storage, call `/api/*`, open popups, submit forms, download files or navigate the app. It can still navigate itself to another site, carrying what it can read, and a tab shows it under the app's host: both are accepted residual risks (#1084). The SDK's default service-worker policy never answers an `/api` navigation from the app shell.
- 8327d47: A page that throws, or a lazy chunk a redeploy has replaced, no longer blanks
  the app. `AppShell` answers in place of the page, with a retry, a way back to
  Chat and a reviewed copy of the details, while navigation keeps working. A
  stale chunk reloads by itself when that is safe. Shells can wrap everything in
  the new `AppErrorBoundary` for a last-resort reload screen.
- 23599e2: Export the share pipeline (`shareMarkdown`, `renderBlockHtml`,
  `buildDiagramShareOptions`, `inlineMermaidDiagrams`), `splitFrontmatter` and
  `runStats` from the package root, for shells that assemble their own surfaces.
- 825cd04: Breaking (pre-1.0, ruled on #343 question 1): package entry points now export only the supported API. Names that only brain-kit's own packages used moved to `/internal` entry points, which have no compatibility guarantee and need the same lockstep version: `@schlessera/brain/internal` (path-safety, scratch, generated-region, taxonomy, context and write helpers, in addition to the existing native-handle helpers), and the new `@schlessera/brain-scrape/internal`, `@schlessera/brain-render-template/internal`, `@schlessera/brain-ui-kit/internal`, `@schlessera/brain-ui-server/internal` and `@schlessera/brain-ui-sdk/internal/client`; `@schlessera/brain-ui-sdk/internal` and `@schlessera/brain-backend-pi/internal` gain entries. Other incidental exports were removed: core's database, indexing, ingestion, search, archive, audit, validation, skills-discovery and config-loading functions (use `@schlessera/brain/queries` for content-index reads), the modules' ledger, scoring, routing and database helpers, pi's runtime building blocks, Claude's model-discovery helpers, ui-sdk's per-kind block schemas, tone tables, classification and web-search internals, ui-server's route, cron, staging and keyterm helpers, ui-react's URL helpers and default-root singletons, and the link-policy duplicates on the ui-kit root (use `@schlessera/brain-ui-kit/links`). Every removed or moved name, with its migration path, is listed in `docs/decisions/public-export-boundary.md`. The supported surface includes every type reachable through a public signature; from 1.0, breaking it needs a major version.
- 543231e: Failed Activity runs offer **Send bug report**: a sibling button on failed history rows (`Report` below 480px) and a button under the run detail receipt. It opens the editable review the chat failure card uses, prefilled with allowlisted facts only; failure text and job name are explicit, redacted and capped inclusions, and only the final action opens a prefilled public GitHub issue draft. `SystemStatus` now declares the `software: { release, sourceCommit }` object `/api/status` already serves (additive).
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
- 618064d: Show durable decisions and a read-only Queue in the existing Actions destination (#684).

  - `@schlessera/brain-ui-kit` adds `EffectPreview` (the exact tool, path and full input of a stored effect, with a 12-line reveal gate and a raw-text fallback for a malformed effect) and `DispositionBar` (commit, Later and Dismiss with 44px floors and a `Recording…` state), an optional `ActionCard.footLink`, and an optional `Button.ariaLabel`.
  - `@schlessera/brain-ui-react` subscribes to the durable Actions and Queue views when the host advertises them, and renders open decisions in the `needs you` lens after live approvals, grouped by thread in priority order, with notices after them and snoozed items under `Later`. FYIs are filed under `done › Notes`. Nothing changes on a tap until the server confirms it; refusals reconcile from a fresh snapshot and nothing is resent automatically.
  - The Actions badge now counts live approvals plus open, non-FYI durable decisions. Run notices keep their own count in the list and no longer badge.
  - A pruned run's detail now reads "Trace pruned · this run's rollup is kept."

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

- f21c430: The kit gains `DiscButton` and `DiscRow`, the overlay disc: a 32px paint in a 44px button with `ink` or `mute` rest ink and an optional label that expands leftward on hover and keyboard focus, instantly under reduced motion. `SuggestionItem` gains optional `cost`, printed as a gold effect chip, and `disabled` with `why`, printed at rest; a disabled chip stays focusable and ignores clicks, taps, Enter and Space. Interactive chips are at least 44px tall under a coarse pointer. Icons gain `latest`. The Chat page's New chat and scroll discs now use `DiscButton`: New chat is ink at rest and opens to its label, and the scroll disc is named `Scroll to latest` with a 44px target.
- 80657b9: The desktop rail follows D52 §1. Its destinations are Chat, Sessions, Actions, Files and Settings on ⌘1–⌘5 (Sessions is ⌘2, Actions moves to ⌘3 and Files to ⌘4). Graph is no longer a destination: it stays in the palette's Jump to, with no key. Under the destinations, the rail draws Search, Add a note and the Daily briefing (printing `spends` and its unavailable reason) with the palette's own handlers; collapsed, it draws only Search and Add. The passive ⌘K cap is now an `All commands` button that opens this root's palette by click, tap, Enter or space. Closing the palette without running a row returns focus to what held it. The palette lists Sessions once, under Jump to, and prints destination keys only under a fine pointer, as the rail does. A route that lands in Chat and then runs something (the acts, Sessions, New chat and the palette rows) now waits for unsaved Settings to be left before doing either.
- 18bc182: The phone bar is now Chat, Sessions, Actions, Files and More (D52). Sessions has a slot of its own and Graph has moved into More. More now holds Settings, Graph, Add a note, the Daily briefing, Sync and Brain statistics. The briefing always shows `spends` and Sync always shows `sync`, including when they cannot run. Each unavailable row gives the real reason: `needs the host` when offline, `a turn is running` while a turn streams. A Search disc sits left of New chat in an occupied chat below 480px. On the empty chat, the starting chips are the briefing (showing `spends`, disabled with its reason when it cannot run), Search and Add a note. Add a note replaces the statistics chip.

  Every bar slot replaces any open panel, and tapping the slot you are already on no longer closes it. The Sessions, Files and Settings drawers now stop above the phone bar, so every slot stays one tap away while one of them is open. A Files or Sessions tap from a view that cannot show that panel lands in Chat with the panel open. The UI store gains `openPanel("sessions" | "files" | "settings")` for this. Closing More with Escape or the scrim returns focus to the More slot.

- ea8506b: Track work left running in another session until you have seen it (D52 §4).
  Leaving a session by New chat, by selecting another one, or by leaving the
  page while its turn runs, is queued, waits on an approval or a question, or
  has a send the host never acknowledged, now records a tracker for it. So
  does work that starts in a session you are not looking at. A tracker's state
  comes only from the host: its recovery envelope when it advertises
  `sessionRecovery`, and the live frames between reads. The states, in display
  order, are needs you, failed, unconfirmed, running, queued, unknown, can't
  check, done and cancelled, and times are only ever the host's own. A tracker
  clears only when Chat shows that session's latest turn, with the document
  visible, no panel over it and the transcript at its end. Selecting the
  session or being scrolled up does not count, and an older observation never
  clears newer work. Each root stores only identifiers, under its own prefix
  (`${storagePrefix}:trackers:v1`); a different principal or a revocation
  deletes the set. Recovery reads never send a frame, select a session or
  start a turn. The strip and pane that show trackers are separate work.
- 7bfdc71: Show work left running in other sessions where you can reach it. Below 1280px the sessions you left busy, or whose work started while you were elsewhere, appear as pills in the left half of the row above the composer, most urgent first: `needs you`, `failed`, `running · 2m`, `done · 4m` and the other tracker states, labelled with the host's few-word label or the session title. Three or more show the most urgent and a summary that opens the `Working` sheet. From 1280px Chat has a 280px Sessions pane beside the transcript instead: `New conversation` is its one primary action (there is no New chat disc at that width, and in an empty chat the button is `aria-disabled` with `already a new chat`), and a `Working` group lists the trackers above the date groups. Pressing Sessions there stays in Chat and moves focus into the pane. In the drawer and the pane, Working replaces the single `Session running…` row, a tracked session is not listed again in its date group, and the list is one roving tab stop.

  Opening a tracker reattaches its session without starting a turn, shows its latest turn and moves focus to a waiting approval or question, a failed turn's primary action, or the composer (nowhere on a phone, so the keyboard stays down). It clears only once that latest turn is on screen. A latest turn the host cannot link offers `Mark as seen`. A change to `needs you`, `failed` or `done` is announced once in a polite live region; a reload, repeated frames and ticking ages announce nothing.

- f9999e3: Every session keeps its own composer draft. Text and images typed in one session stay with it: switching sessions, opening Actions, Files or Settings, and remounting the composer bring back exactly that session's draft, and nothing typed in one session appears in another. New chat, from the overlay disc, Sessions `New conversation` and the palette, opens an empty composer and keeps the old draft where it was, with no confirmation. A draft that has no session yet is listed in Sessions under `Drafts` (`Draft with 2 images` when it has no text) and opens again in an empty chat; a session with a draft prints `draft · 2h` on its row. Repeated empty New chats list nothing.

  On a host that advertises `capabilities.sessionDrafts`, drafts are saved there and restored after a reload and on the operator's other devices. The line under the composer says what happened: `draft · saved` only once the host acknowledged that exact revision, images included; `draft · saving…`, `draft · not saved yet` while unreachable, `too large to save` and `drafts saved · delete one to save this` for the host's limits, and `draft · this host doesn't keep drafts · kept on this device` without the capability. A draft changed on another device while edited here prints `draft changed on another device · Compare`; `Compare drafts` shows both versions and offers `Keep this device's`, `Keep other's` and `Keep both`, which turns the other version into a Draft entry. Nothing is merged and nothing visible is overwritten.

  A send is now a snapshot apart from the draft: the field empties when you send, the message names the saved revision so the host consumes exactly that one, and words typed after sending are the session's next draft. A refused message comes back into the draft. A message the host never confirmed (the connection dropped, or the host refused a frame without naming it) is held where it was sent as a `Didn't hear back` block with `Check again`, `Send again` and `Edit`; nothing is resent on its own. A new conversation's first message that is answered after you have moved on attaches to its own session without taking over the view. `useServiceWorkerUpdates` now also waits while any draft holds words the host has not saved, or a send has not been settled, since those live in the page's memory rather than on screen.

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
- ab55924: Breaking: remove the nonexistent `health().version` declaration and expose `timestamp`; callers needing software identity must use authenticated `status()`.
  Fix `brainSync()` to consume SSE terminal results and reject incomplete streams without retrying.
- ef479fd: Offer device-local unassigned voice capture on cached offline launches and from re-authentication, with locked account recordings shown only as aggregate size. Explain the one-online-load requirement in the worker's last-resort response.
- d2436b8: Continue a conversation on another backend (#61). The locked model picker, a session row's overflow and the ⌘K palette open a review sheet that drafts a handoff summary with the source's own model (falling back to a draft from the last six messages), lets you edit it and pick references, and starts a new linked chat on the chosen backend. The source keeps its history, backend and accounting and shows a forward marker; the new chat opens with a handoff card linking back. Additive wire: `chat_message.handoff`, `handoff_prepare`/`handoff_prepare_cancel`/`handoff_status`, `handoff_draft`/`handoff_receipt`, message source `handoff` and `ChatSession.handoffFrom`. A repeated handoff key never creates a second session. `ModelPicker` gains an optional `lockedAction`.
- 4c29de7: Require explicit association of unassigned recordings and warn before sign-out deletes account-local work.
- 11c54ba: Explain Actions-limit hygiene pauses and server-confirmed Resume outcomes, with accessible focus and responsive panels.
- 1a8ba32: Present human-started hygiene reviews in Actions with finding evidence, typed repairs, exact previews, confirmed dispositions, recovery controls and review receipts. Reuse the durable inbox stream, and explicitly refresh stale findings through the server-owned replacement operation.
- d89e175: Add agent-authored inline graph blocks with bounded topology, deterministic layout, supplied edges, safe local-file links and accessible replay/static lists. GraphView can disable implicit focus connections and wrap bounded labels.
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
- 416bda6: Compose Markdown fences through CodeBlock with exact source copy and a
  kit-token syntax theme in both themes. CodeBlock accepts highlighted
  children and a host-owned head action; wrapping preserves full commands.

  Pre-1.0 breaking change approved in #1142: CodeBlock no longer defaults to
  bash or a sample command and draws no action-less copy glyph. Consumers
  must pass lang explicitly when wanted, code or children for content, and
  an action for a real control. Native wrap=false scrolling is retained.

- 0c889d7: Stop capture and save the work context before locking protected views on auth expiry; restore it after same-account sign-in without a reload.
- 0f54eea: Add account-partitioned local audio recordings with committed recovery, playback, hard caps and update holds.
- 8d966cf: Transcribe retained recordings only after explicit upload consent through the server. Add optional saved-audio speech support, read-only capability/status discovery, durable account-owned receipts and tombstones, and at most three explicit retries for definitive transient provider failures. Deepgram supports saved containers; Web Speech remains unavailable. Retain local audio through failures and durable transcript review, coordinate tabs, and never upload automatically on reconnect or reload.
- 9857f6f: Render Search and agent search results with the shared search card, preserving all snippet highlights, real scores when available, warnings and root-scoped file navigation. The kit gains optional title, type, selected-state and multi-highlight segment props; existing single-highlight callers remain supported.
- 7b4f62a: Add a bounded data-only `show_block` supporting-files variant rendered through RelatedFiles in chat, replay and static exports. Keep file opening in the current root, omit invented scores and sample metadata, and make actionable rows at least 44px tall.
- b05d556: `show_block` gains a `tracker` block (#1001): issues and pull requests the agent opened, closed, reopened, merged, labeled, commented on or reviewed, as `{ kind: "tracker", events: [{ url, action, qualifier?, title }] }` with 1-20 events.

  - **ui-kit:** `TrackerPillList` draws each event as one tappable line, `action [qualifier] · number · title ↗`, under run headers that name the host and repository. Repository, number and type are derived from a GitHub-shaped `url`; any other address shows only its title, action and host. Long titles truncate instead of wrapping, a refused address draws a withheld line with no anchor, more than six events collapse to five behind `Show all N changes` (a shared image or PDF draws them all, titles in full), and the list always says the changes are as reported by the brain.
  - **ui-sdk:** the schema rejects an event carrying any key besides its four, so a payload cannot state a repository, number or type, and the handler rejects an event whose address the link policy refuses, naming its position and the reason. The `show_block` description tells the model to use `tracker` instead of listing tracker changes in prose; the per-turn brief is unchanged.
  - **ui-react:** the block renderer draws `tracker` blocks.

### Patch Changes

- 07345fa: Connection drops no longer move or reset what is on screen. The composer's hint line stays one line high (text that does not fit ends in an ellipsis), so the offline reason arriving or leaving no longer moves the field. A draft whose save is still on its way keeps the save line's place under the composer. Reconnecting in the middle of a running turn reattaches to it: the host's greeting no longer ends the stream in view, and a history replay keeps the messages already drawn (and their nodes, times and the reader's scroll position), so the answer keeps streaming into the same message. A track upload that fails in transit just before the page sees the connection go now waits and resumes with the connection instead of showing a failure.
- 70af334: On the desktop rail, ⌘2/⌘4/⌘5 and the palette's Jump to rows, Sessions, Files and Settings no longer toggle (D52 N1/N3). Pressing the destination that is already open leaves it open, and each one replaces any other open panel. Files from Actions, which has no Files panel, now lands in Chat with Files drawn rather than setting the flag with nothing shown.
- 42228d3: From 480px up, the Sessions, Files and Settings drawers and their backdrops stop beside the desktop rail instead of covering it, as they already stop above the phone bar. With one of them open, every rail destination is one press away again (D52 §2, "Panel open: 1"). Search, Add and the job panels still cover the rail.
- 3c49d9f: Pressing the destination already shown, by rail row, ⌘1–⌘5, the palette's Jump to or a phone bar slot, now scrolls it to its start and moves focus instead of doing nothing (D52 N3 and its addendum). Chat's start is its latest turn: it does what `Scroll to latest` does, then focuses a waiting approval or question, the latest turn's failure, or the composer with the caret at the end; on a phone focus stays on the Chat tab. Sessions focuses the running session, then the one in view. Actions, Files and Settings focus their selected run, file or section, and fall back to their heading. Nothing is closed or cleared. Run rows in Actions now carry `aria-current` for the run the detail shows.
- 270cb63: Say which backend to fix when Continue on another backend cannot run because the other backends are set up but none of their profiles can run. The entry in the locked model picker, a session row's menu and the desktop palette stays disabled, and now names every such backend, as `useBackendName` does, followed by the reason, for example `pi needs credentials` or `pi, codex need credentials`. It reads `can't run now` instead when any of those profiles reports another reason. `no other backend set up` is now shown only when no other backend reports any profile. `useBackendName` now falls back to the label of a profile that cannot run before it falls back to the backend id.
- 0146922: A new chat that holds only staged track files (GPX, KML, GeoJSON) stays reachable after New chat. Sessions lists it under `Drafts` as `Draft with 1 track file`, with the state line `draft · tracks in this tab only`; a draft that also has text or images reads `draft · {save state} · tracks in this tab only`. A failed upload (`1 track failed`) is shown before one still under way (`uploading 1 track`). Opening the entry brings back the same staged tracks, uploads continuing, and sends nothing. Removing the last track from a chat with no text or images takes it out of Drafts at once and puts focus in the composer field. At 1280 and wider, the Sessions pane's `New conversation` is available while the new chat holds staged tracks. Tracks are never called saved: they live in this tab's memory only.

  `useServiceWorkerUpdates` now also waits while any session or new chat holds a staged track, whichever is in view, and reloads once when the last one is sent or removed.

- dff882e: Ask before leaving the page while staged track files would be lost. While any session or new chat holds a staged track (GPX, KML, GeoJSON), whichever is in view and whatever its upload state, the page asks the browser to confirm a reload, tab close or navigation away, including a reload the app starts itself, such as the one after signing in again. The browser shows its own confirmation, with its own words. Sending or removing the last track removes the guard, and the service-worker update's reload after it never asks.
- d5a5feb: Keep what was dictated when the speech provider ends a dictation on its own. When the Deepgram socket closed (end of stream, an idle timeout, a dropped connection or an expired grant) or the browser's speech recognition ended without a stop, the dictation sheet closed and the words heard so far were lost. They now go to the review card as Done hands them, in the same update that ends the dictation, so a pending app update still waits for them. A dictation whose composer unmounts mid-capture keeps its words the same way, and a replaced recognizer ending late no longer ends the dictation that replaced it.
- 6ce696e: Keep pending approval controls stable as their detail panels mount, so an early phone touch produces its original approval reply. Respect reduced motion for tool details while preserving ordinary expansion animation.
- 5ffb624: Keep tool permissions pending when a decision send is refused, preserve restored approval controls through reconnect history, and avoid false Actions decision or policy-write receipts.
- f341317: After a reload, the chat no longer shows the welcome screen while the next message would go into the previously selected conversation. Until that conversation's history arrives, Chat says "Restoring conversation", the composer keeps the draft and explains why sending waits, and no message can be sent into it from any surface. The history request is confirmed rather than fire-and-forget: it is asked for again on the next connection, and once on the session's next idle status, and a request nothing answers ends after 20 seconds in "Couldn't restore this conversation" with Retry and New chat, as does a load error. Retry only reads the history again; New chat starts a new conversation without the old session id. Nothing is sent automatically once the history arrives. The host logs one `session resume` line per `session_resume`, with the session id and its outcome (`loaded`, `error` or `unauthorized`).
- e159c45: A tool renderer that throws no longer takes down the app. The failing call
  falls back to the generic tool view, including its approval card, and the
  error is reported once.
- a1e007c: Internal: the root crash screen's native button carries a raw-button marker for
  the new lint gate. Behaviour is unchanged.
- 964f7dd: Internal: ui-react's stores, lib and connection modules no longer import its
  components. The pure helpers they used moved into `lib/`. The public exports
  are unchanged.
- 2c3e5bd: The Daily briefing panel now shows the keyless `brain briefing` output from `GET /api/brain/briefing`, the selected root's existing briefing route, with loading, empty, failure and Retry states. The internal `POST /api/brain/whatsup` route is gone, and with it the repo-local script lookup at `private/whatsup.ts` and `scripts/whatsup.ts` and its forced `--gemini` flag: opening the briefing runs no script and no agent turn. Because the briefing cannot spend, the rail, palette, More sheet and welcome chip no longer print `spends` beside it.

  `SuggestionChips` now sets its chip gaps as longhands, so a chip whose reason comes and goes on a rerender no longer makes React report a conflicting `gap`/`rowGap` style.

- dcdda5d: The app shows the brain-kit logo where the lucide Brain icon stood in for it: the desktop side rail's wordmark tile, the login screen and the empty chat. `EmptyState` gains `brand`, which shows the logo on a plain tile in place of the icon. The Chat tab and command palette keep the lucide Brain navigation glyph.
- 810af03: Enter runs a slash command instead of sending it. Typing `/stats` and pressing Enter shows the statistics, as clicking its row in the command palette does; nothing goes to the agent. While the palette is open, Enter runs its highlighted row, the first by default, and the up and down arrows move the highlight, which is marked with `aria-current` and announced. A command typed in full still runs after Escape closes the palette, and a draft that starts with `/` but names no command, such as `/etc/hosts?`, is sent as before.
- 77b9db4: Give the Files drawer close button the accessible name “Close Files” so assistive navigation can identify and dismiss it.
- 067d63c: Paper Buttons in the primary and affirm tones keep their near-black label on hover. `--bk-button-hover-fg-primary` and `--bk-button-hover-fg-affirm` now point at `--bk-on-fill` instead of `--bk-color-canvas`, so the hovered label on the amber and teal lift fills is `#231f1a` (8.64:1 and 9.10:1) instead of the paper canvas colour (1.54:1 and 1.46:1). The dark theme resolves to the same `#0c0e12` as before, and fills, borders and caller-owned `style` are unchanged. ui-react's precompiled stylesheet carries the corrected aliases.
- 2274b9e: Use kit icon, text and row controls in Actions and Queue, keeping pricing status visible on phones and providing consistent touch targets and keyboard focus.
- 0c156cb: Add touch and pen header swipe dismissal to sheet-shaped Overlay surfaces, with bounded feedback, cancellation and reduced-motion support. OverlayCloseReason gains the additive "swipe" reason. Dictation treats swipe as Stop and keeps words for review.
- 17a6f84: Use kit icon and text actions for media, tool timelines and track controls, and kit row interaction for composite timeline and command rows.
- c8b317a: Use kit controls for chat, handoff, draft comparison and share actions, with accessible names, focus rings and touch targets.
- 48e8460: Keep the chat transcript's top spacer until its message area reaches 888px, so the centered reading column clears the New chat target.
- 7e398dc: Use the shared Overlay for app sheets, dialogs, fullscreen tools and panels. Escape dismisses only the topmost surface, modal focus stays inside and returns on dismissal, and destination panels keep the phone bar and rail operable. Palette and More actions run after closing. Expose the overlay surface ref and destination heading for app navigation adapters.

  CommandPalette no longer carries dialog semantics (`role="dialog"` and `aria-modal`); wrap it in Overlay to supply modal semantics and focus management. This standalone-consumer behavior change ships in a pre-1.0 minor.

  Credential and created-handoff focus destinations use deferred focus getters, preserving their targets when the owner unmounts.

- f752ff9: Restore shared Button hover colours while preserving caller-owned styles.
- 2f0c99d: Show a distinct graph unavailable state when the server cannot load core, preserving mode navigation and hiding unusable scene controls.
- b92cdb5: Keep reading server-owned hygiene review state during next-item selection so a final confirmed disposition displays Review complete without reloading, including on another connected device.
- 276a6de: Preserve local hygiene decision attribution across successful intermediate updates until the confirmed lifecycle transition. Fix, manual recheck, Dismiss and Later no longer show a false receipt from another device.
- 5b0c7d6: Keep hygiene decision controls and desktop detail entry unavailable while a REST finding awaits inbox replication. Enable the same pending Action when it arrives, without replaying an earlier response.
- 978031a: Add a deterministic human-started hygiene review backed by durable Actions, with pause/resume, confirmed CLI previews, persisted failure outcomes and check-only interrupted-write recovery. Extend the inbox contract with bounded handler input and hygiene effects. Existing generic cards display the new effect as unavailable until the separate hygiene surface is implemented.
- f91c9e3: Keep both versions of a device-local draft when two tabs edit it concurrently.
- 9adc62e: Move the Working and Pending follow-up sheets and the phone ModelPicker onto the kit Overlay's native modal coordination, preserving their contents and caller actions. Keep existing sheet chrome, inherit subtree themes without sheet portals, and enforce the removal of the two legacy overlay exceptions.
- 97021a4: Use StreamingAnswer for first-content, approval-wait and retry status while
  preserving rich transcript rendering and the composer's single Stop control.
  Show only measured elapsed time and announce only phase changes.

  Approved pre-1.0 breaking migration: StreamingAnswer no longer supplies example
  phase, target, elapsed, answer or cost. Pass those facts explicitly where known.
  The polite live region contains only the phase word. Set the new `pulse` prop
  to false for a static decision-wait dot.

- 65215fb: Keep the principal learned from the host when an older startup storage read
  finishes later. Offline answers can then be saved for the current principal;
  results from before logout or disposal cannot restore admission authority.
- fd01063: Use kit icon and text actions across Files, graph, search, image viewing and voice review. Preserve composite row interaction and keep voice review actions reachable at narrow widths.

  Draw Overlay dismissal with the native mute IconButton, retaining its accessible name and 44px target, including untitled media and dictation close slots.

- ec033c9: Show persistent, dismissible dictation failure explanations with safe copy while keeping captured words for review.
- 5d48d1d: Use the shared Overlay for local-work warnings, diagnostic reviews and draft comparisons, with consistent dialog geometry at 900px and shared focus and dismissal handling.

  Wait for the shared dialog's entrance transition before asserting visibility in the review stories.

- 7b2d470: Keep dense graph nodes distinct with relative exponential sizing, tighter linked clusters and attached reminder branches, clearer reciprocal edges, and responsive labels that prioritize the focused neighborhood. Bound layout work with fewer iterations and stop collision cleanup when marks settle.
- 27671c2: Render Activity run subagents through AgentOrbit using recorded identities and
  needs-you/running/ended rings. Denied and cancelled agents use the neutral
  stopped state; no radius represents progress.

  Pre-1.0 migration approved in #1145: callers must pass agents with stable id
  and state. Remove orbit/angle props; the kit computes placement and accepts
  an optional state ring. Pass coreMeta explicitly. Empty/missing data draws
  no sample agents. RunState now includes stopped, also styled neutrally in
  AgentRunCard. Phone hosts pass compact; labelled pills use onOpen(id) and
  onOverflow callbacks, with a truthful count legend.

- 879352b: Render retained Activity run intervals through LaneChart on one recorded time
  axis. Only explicit approval boundaries hatch; only recorded active work has
  an open tail, and missing terminal timing is disclosed without inference.
  Preserve outcome words and complete readable timing in both themes and on phones.

  Expose LaneChart's existing HATCH_GLYPH constant from the public kit barrel so
  hosts can supply the documented waiting legend. Long lane names and legends wrap.

- 9857f6f: Render real chat and subagent tool permissions through ApprovalCard, retaining full targets, actual input/diffs and risk wording, eligibility-gated remembered grants and focus-scoped decisions. Duplicate or closed requests cannot send a second reply. ApprovalCard accepts input details, wrapped runtime headers and an optional remembered-grant action.
- 2a7de32: Preserve leading dots in bare and inline-code chat links to scratch files and
  directories, and document preview/download through direct links while scratch
  remains hidden from normal file-tree browsing.
- 4c92b91: Render sent validated tracks through AttachmentRow with the same identity and
  known metadata live and after history replay. Preserve image thumbnails/zoom
  and composer retry/remove controls.

  AttachmentRow's approved pre-1.0 breaking migration requires `kind` and `label`.
  Pass optional duration, metadata, extract and provenance explicitly; sample
  facts are no longer defaults. `meta` also accepts a list of wrapping lines.

- a9e934d: Use kit icon buttons, switches and text actions in Settings and Share, and kit keyboard interaction for settings tabs, variant segments and share menu rows.
- Updated dependencies [45326b1]
- Updated dependencies [637d2c4]
- Updated dependencies [07f5a26]
- Updated dependencies [07345fa]
- Updated dependencies [ca68cbc]
- Updated dependencies [9a89d4a]
- Updated dependencies [b0815ec]
- Updated dependencies [daf4546]
- Updated dependencies [341bee1]
- Updated dependencies [9ef25ef]
- Updated dependencies [bddc92b]
- Updated dependencies [2c3e5bd]
- Updated dependencies [1caadca]
- Updated dependencies [02fd0b9]
- Updated dependencies [b68dd15]
- Updated dependencies [b68dd15]
- Updated dependencies [dcdda5d]
- Updated dependencies [a9a3376]
- Updated dependencies [825cd04]
- Updated dependencies [543231e]
- Updated dependencies [5416a22]
- Updated dependencies [618064d]
- Updated dependencies [98baa4c]
- Updated dependencies [2529d28]
- Updated dependencies [f21c430]
- Updated dependencies [2808074]
- Updated dependencies [75e79b6]
- Updated dependencies [067d63c]
- Updated dependencies [18d5dde]
- Updated dependencies [a95f7c2]
- Updated dependencies [6a46e7f]
- Updated dependencies [6f06be8]
- Updated dependencies [84b8e00]
- Updated dependencies [368c318]
- Updated dependencies [0c156cb]
- Updated dependencies [ee4bcf0]
- Updated dependencies [90d83d8]
- Updated dependencies [e7f0ff3]
- Updated dependencies [ef479fd]
- Updated dependencies [7e398dc]
- Updated dependencies [62c912c]
- Updated dependencies [d2436b8]
- Updated dependencies [56cf3e3]
- Updated dependencies [33af7e2]
- Updated dependencies [f752ff9]
- Updated dependencies [b04f98b]
- Updated dependencies [978031a]
- Updated dependencies [e632b50]
- Updated dependencies [1a8ba32]
- Updated dependencies [d89e175]
- Updated dependencies [9adc62e]
- Updated dependencies [533c0a7]
- Updated dependencies [97021a4]
- Updated dependencies [416bda6]
- Updated dependencies [9e8dc3e]
- Updated dependencies [fd01063]
- Updated dependencies [7e398dc]
- Updated dependencies [c1052e2]
- Updated dependencies [5d48d1d]
- Updated dependencies [b180a2f]
- Updated dependencies [a713b14]
- Updated dependencies [5b1cd90]
- Updated dependencies [ad855ce]
- Updated dependencies [374bdd6]
- Updated dependencies [27671c2]
- Updated dependencies [879352b]
- Updated dependencies [9857f6f]
- Updated dependencies [8d966cf]
- Updated dependencies [2a7de32]
- Updated dependencies [9857f6f]
- Updated dependencies [4c92b91]
- Updated dependencies [83585eb]
- Updated dependencies [0e4290f]
- Updated dependencies [0c156cb]
- Updated dependencies [70275b9]
- Updated dependencies [7b4f62a]
- Updated dependencies [693cb3e]
- Updated dependencies [b05d556]
- Updated dependencies [3dddcc9]
- Updated dependencies [96ad470]
  - @schlessera/brain-ui-sdk@0.41.0
  - @schlessera/brain-ui-kit@0.41.0

## 0.40.0

### Minor Changes

- b1b83cd: Report deterministic recorded coverage, broken-link and orphan trend verdicts
  through stats, maintain, briefing and the PWA, with comparison evidence and
  explicit insufficient, stale and incomparable states.
- 0575b1b: Add `ask_user_list`, a bridge tool that asks the user to place up to 30 items on one shared scale of 2–8 options in a single card, for rating, triage and sorting. The result maps item ids to the chosen option, lists the skipped ids, and carries optional per-item notes. It ships as new `ask_user_list_request` / `ask_user_list_response` protocol frames, a kit `AskUserListCard` (inline chip grid, "set the rest to …" with undo, a Submit that states what it will send and never silently does nothing), and a transcript binding that replays the answered summary after a reload. Both backends expose it, and withhold it from turns that have no one to show a card to. `ask_user` is unchanged.
- 830127c: Keep desktop dictation in a bounded panel above the composer, with focused stop controls and an unchanged phone sheet. Add a dictating composer state that preserves the draft and prevents typing or sending until review.
- 0c0c9df: Add `ask_user_form` for conditional questions answered in one card, with shared scale and ranking controls, configurable depth/node/options limits, visible-answer validation and history replay. Keep the existing ask tools available.
- c1a1595: Render recoverable failed-turn cards with reviewed diagnostics, subscription auth instructions, and a latest-turn Retry that retains original inputs and checks delivery after reconnect.
- 60d9690: A `/stats` answer is part of the session (#582): in an existing session it is sent to the host with a plain-text rendering of its figures, so the agent sees them with the next message and a reload or a second device shows the answer again, drawn with the kit. In a draft conversation it is kept with the draft and sent with the message that starts the session. When it cannot be kept (no connection, or the host refused it), the answer still renders and says it was not saved to the conversation.
- 4503591: Add schema-driven module Settings with per-module JSON overrides, validated revision-guarded saves, explicit source-preserving migrations and separate lifecycle/actions. Jobs exposes its complete scoring format, adapter choices and execution settings, preserving legacy scoring representation during migration and edits.
- ccdd301: New chat is now an icon-only disc in the top-right corner of the chat's message area, drawn like the scroll-to-bottom disc, instead of a row of its own above the transcript. The transcript gets that height back. The button is a 44px target named "New chat" (label and title), still shown only once a conversation exists, and it still starts a new chat in one activation. While the message area is narrower than 880px, the transcript's content starts 40px lower so the resting first message clears the disc. That space scrolls away with the content.
- 0064d67: Show observed retries on failed-turn cards and preserve reported future cooldowns across replay. Retry becomes available when the reported reset passes, while pending sends and uncertain delivery retain their existing recovery behavior.
- a01c389: Add per-message reasoning effort with saved profile defaults for Claude and Pi.
  Claude defaults to Opus 5.5 at medium; each resumed turn re-reads its default,
  unsupported levels resolve downward, and retries retain the original override.
  Expose supported levels and honest requested/confirmed effort metadata. The
  existing model chip opens a model/effort picker; overrides clear on correlated
  start or queue acceptance and remain with refused drafts. Older hosts retain
  their existing send behavior.
- 35fb78d: Add ask_user_rank: one list ordered by handle drag, taps or keyboard, with explicit kept-order results, optional top-N cutoff, and answered transcript replay.
- bd19d83: Add a copy control to every raw text block: the run detail's raw trace and pruned rollup, span event payloads, a tool's raw input and its clamped output. The shared copy button stays visible on touch devices instead of only appearing on hover.
- 878e6cf: Record `brain stats` over time (#581). `brain maintain` gains a `stats` step, run after the index and audit, that keeps the day's figures as one line of `.stats-history.jsonl` at the brain root: the counts, the health figures and the size totals, one snapshot per UTC day (a second run the same day replaces it), every day for 90 days and then one per week. The file is committed with the brain, so `brain index --force` and a fresh clone keep it; nothing indexes, validates or audits it. `brain stats --record` records on demand, and `brain stats --history [--since YYYY-MM-DD] [--json]` reads the snapshots back oldest first, one array per field, with `null` where a snapshot has no figure. `brain stats --json` is unchanged.

  `GET /api/brain/stats/history` passes the history through, and the PWA's /stats answer draws trend charts for documents, orphans, stale documents, embedding coverage and the broken-link rate once two snapshots exist, and nothing with fewer.

- 3f0870d: Attach validated GPX, KML and supported GeoJSON originals in chat, preserving incoming names and MIME separately from detected staged names. Keep server-derived file evidence on queued turns and replay. Draw static track blocks with complete metrics, waypoint evidence, explicit unknown and partial values, separate gaps and original references; resolve assets before PNG/PDF export. Generic share intake remains compatible.
- efafbb3: A failed turn is shown as soon as it ends, not only after a reload (#575). The assistant row shows the `**Error:**` line it always showed for an error, and for a Claude subscription auth failure the #254 instruction for what to do next. A turn that fails before any text arrives no longer leaves an empty row. A partial answer stays above the error. One failure is shown once, even when a diagnostic error came first. The same turn reads the same after a reload. While the runtime is retrying a failed call, the row says so ("Retrying (attempt 2 of 10) in 5s after rate_limit, HTTP 429") in place of the thinking indicator.

### Patch Changes

- 6267d4f: Add explicit nonpersistent autonomous turns and synchronous escalation capture.
  Both backends preserve ordinary session behavior while headless attempts keep
  runtime identity and usage in Activity without saving interactive history. This
  supplies turn plumbing; autonomous dispatch remains gated on containment,
  budgets, admission and system verification.
- 7386b7b: Keep frame validation and rate-limit refusals in connection recovery without adding a false failed assistant message to a running conversation.
- 3f6c88f: `useDictation` releases capture through one helper shared by Stop/Cancel and its unmount cleanup. No behaviour change: teardown still invalidates the in-flight start, aborts a pending session request and stops the current ASR client, including one started after the hook mounted.
- cbc683a: Define durable Queue/Action frames and strict v1 effect validation; safely ignore the new frames in clients awaiting subscription wiring.
- 3829fed: Render multi-question ask_user exchanges in one grouped card, with visible validation, preserved free-text answers, and one answered or dismissed record.
- 08321a5: Restore the phone dictation sheet's 200ms upward entrance through both CSS entry points, respecting reduced motion.
- d934fe0: Keep ranking keyboard instructions readable when reordered actions wrap at phone width and preserve 44px touch targets for its footer actions.
- fa6a62c: Add optional `embed: false` type policies that retain keyword search, links and
  audit while skipping chunk contexts and Markdown/image/PDF vectors. Ordinary
  indexing removes existing vectors after a type opts out, even for unchanged
  files; opting back in takes effect on the next embedding-enabled index.

  Change nullable `health.embedding_coverage` to count only eligible chunks and
  their vectors. Total chunk/vector inventory fields keep their meaning, and
  zero eligible chunks remain unmeasured. This is an approved pre-1.0 semantic
  contract change: consumers should use the supplied ratio rather than divide
  the total counters. CLI and chat stats wording now names eligible chunks.

- Updated dependencies [0575b1b]
- Updated dependencies [dee9b10]
- Updated dependencies [6267d4f]
- Updated dependencies [96b2339]
- Updated dependencies [f0b84c0]
- Updated dependencies [0aaabdd]
- Updated dependencies [c849bf2]
- Updated dependencies [830127c]
- Updated dependencies [a4d5ef0]
- Updated dependencies [0c0c9df]
- Updated dependencies [cbc683a]
- Updated dependencies [f19da8b]
- Updated dependencies [c1a1595]
- Updated dependencies [3829fed]
- Updated dependencies [95865d1]
- Updated dependencies [48c87e1]
- Updated dependencies [0506c10]
- Updated dependencies [60d9690]
- Updated dependencies [4503591]
- Updated dependencies [619ee2b]
- Updated dependencies [a01c389]
- Updated dependencies [d934fe0]
- Updated dependencies [35fb78d]
- Updated dependencies [1eaeba2]
- Updated dependencies [49bc6b2]
- Updated dependencies [cf6fee6]
- Updated dependencies [67c7403]
- Updated dependencies [d9e64c9]
- Updated dependencies [3f0870d]
- Updated dependencies [efafbb3]
- Updated dependencies [4c1a424]
  - @schlessera/brain-ui-sdk@0.40.0
  - @schlessera/brain-ui-kit@0.40.0

## 0.39.0

### Minor Changes

- f5a8f81: The model can offer up to two follow-ups under its answer (#40). `show_block` gains a thirteenth kind, `suggestions`: `label?` and `items[1..2]{label, icon?}`, each label one line of 4-80 characters. That is the data of the kit's `SuggestionChips` without `tone`, and a type test holds the two together in both directions. Both backends offer it through the tool description; the per-turn brief is unchanged.

  `@schlessera/brain-ui-react` draws the turn's last valid call as the answer's closing row, a row of chips after the text and share menu, never where the call was made. A chip puts its words in the composer, below any draft, and never sends: no message, no answer to a pending question, no approval. The row is gone once the reader sends anything. It is not drawn while the turn runs, while a question in the turn is unanswered, when the answer ends in a question, while voice holds the composer, or on a turn spoken in a voice conversation. The client also drops duplicates, a restatement of the reader's own question, and generic filler. The decision reads only the transcript and current state, so a replayed session draws what the live one did. Shares and prints leave suggestions out, and the welcome chips are unchanged.

- cf94a81: `show_block` gains a `link` block (#43): one external page the reader may want to open, as `{ kind: "link", url, title?, description? }`.

  - **ui-kit:** `LinkPreviewCard` gains a link mode, switched on by a new `url` prop, with `description`, `expanded`, `onExpandedChange` and `onCopy`. The card derives the host it shows and the `href` it opens from one parse of `url`, so no caller can supply a host that disagrees with the destination. The host is the first line and is never ellipsised; an internationalised name leads with its ASCII (`xn--`) form and adds a "reads as" line. The title and description render as the brain's words, with an attribution line on every card. Nothing is fetched. The card opens the page only from its `Open ↗` anchor (new tab, no opener, no referrer), and the full address sits behind a disclosure. A refused address draws a "Link withheld" card with no anchor. Without `url` the card is unchanged. The policy is `classifyLink`, exported from `@schlessera/brain-ui-kit` and from the new React-free `@schlessera/brain-ui-kit/links` entry.
  - **ui-sdk:** the `show_block` handler rejects a `link` block whose address `classifyLink` refuses (relative, not `http(s)`, carrying credentials, containing invisible or bidi characters, mixing scripts in one hostname label, or longer than 2,048 characters), naming the reason. ui-sdk now depends on `@schlessera/brain-ui-kit` for that function.
  - **ui-react:** the block renderer draws `link` blocks and copies the exact address to the clipboard from the card's Copy control.

- e5d3cc0: A dictated message keeps its dictation badge after a reload or on another device (#549). The composer, the ask-user re-ask and share intake send `source` on every `chat_message`, and a replayed user message takes its `source` from history, defaulting to `typed`.
- b1805ee: A markdown link in prose shows where it goes (#551, D49). Every link `BrainMarkdown` draws, apart from repo file and directory links, is classified by `classifyLink` on every surface: answers, share blocks, `ask_user`, the briefing and the file viewer, autolinks included. An accepted link keeps its text and shows the ASCII host beside it, `your bank (account-check.example)`, with `rel="noopener noreferrer nofollow"` and `referrerpolicy="no-referrer"`. A refused link is inert text followed by `[link withheld — <reason>]`. A `mailto:` link stays live with its address shown, and its query parameters (`subject`, `body`, `cc`, `bcc`) are dropped from the href. While an answer streams, a link that has not closed yet is held back, so no raw address or half-typed autolink is ever drawn.

  `@schlessera/brain-ui-kit/links` gains `classifyMailto`, a check beside `classifyLink` for the one scheme prose keeps live. `classifyLink` is unchanged, and the `link` block still refuses `mailto:`.

- b8c355d: `show_block` gains a `map` block: 1 to 30 named places, drawn on real geography with a numbered list under them that always carries every place (#44). The model supplies places and, when a source states them, coordinates. The surface decides everything the drawing needs: one map, a pair of maps for two groups too far apart for one, or only the list, with a line that says why. The payload has no span, zoom, box, tone or numbering field.

  - **ui-sdk**: `MAP_BLOCK_SCHEMA` joins the block union, and the tool's description and brief name it. `planPlaces` (from `/client`) is the pure plan behind the drawing: rows in payload order, the mode, each frame's geometry box, and whether names fit on the map. A place with no coordinates, at `0, 0` or past ±85° is listed with the reason and never pinned.
  - **ui-kit**: new `PlaceMap` and `PlaceList` blocks. `MapView` gains additive props: `pinMode="number"` (numbered badges, lettered clusters such as `A·5`), `onClusters`, `letterFrom`, `coordChip`, `describe` (an accessible name, with the list as its description), `framed`, and `MapPin.n`. `mapViewBounds` exports the box the view draws. Existing `MapView` output is unchanged.
  - **ui-react**: `BlockCard` draws the `map` block. It fetches each frame's geometry through the existing `/geo/coastline` route and cache. When geometry is empty or unavailable, the frame becomes a one-line note and the list still carries every place. A shared answer draws the list and asks for no geometry. `BlockCard` takes an optional `isStatic` prop for renders nothing will update.

- 4f43158: Show client and server releases and application revisions in stats, including mismatched and unavailable identities.
- 826152e: `/stats` answers with kit blocks instead of a markdown bullet list (#97). It asks both channels at once: the corpus over `GET /api/brain/stats` and the runtime over `GET /api/activity/stats`. Each answers in its own blocks, and either can fail without taking the other down. The answer shows two tile rows (corpus, then runtime), bar lists for documents by type, status and relevance, and receipts for the corpus, the runtime window, the lifetime record and what is on disk. A notice appears above them when a health threshold is crossed or runs failed. The relevance breakdown, broken links, chunks and embeddings, which the old answer dropped, are now shown, along with the health and size figures. The index's per-table row counts and vector slots stay in `brain stats --json`. Costs keep their unpriced runs visible: a partly priced sum reads as a floor (`≥ $4.10`), a wholly unpriced one reads `unknown`, and neither ever reads `$0`. `api.brainStats()` is typed with the full corpus shape (`CorpusStats`), and `api.activityStats(days?)` is new.

### Patch Changes

- Updated dependencies [f5a8f81]
- Updated dependencies [c1ac8c9]
- Updated dependencies [ba23fcc]
- Updated dependencies [cf94a81]
- Updated dependencies [e5d3cc0]
- Updated dependencies [b1805ee]
- Updated dependencies [b8c355d]
- Updated dependencies [9342cd2]
  - @schlessera/brain-ui-sdk@0.39.0
  - @schlessera/brain-ui-kit@0.39.0

## 0.38.0

### Minor Changes

- 0230c6c: The file viewer previews PDFs, audio and video inline instead of offering only a download. A PDF is drawn by pdf.js, one page per canvas down the panel, and tapping a page opens it in the zoom viewer. MP3 and WAV play in a native `<audio>` element, and MP4 and WebM in an inline `<video>`. A PDF, audio or video file the browser cannot open, or a PDF page it cannot draw, falls back to the "Preview not available" card, which any other binary still gets. The binary viewer picks its previewer from a table keyed by MIME type.

  New config field `pdfWorkerUrl`: the URL of pdf.js's worker script, `pdfjs-dist/legacy/build/pdf.worker.min.mjs`, imported by the shell (with Vite, `?url`). Without it, or when it does not start a worker of the bundled pdf.js version, PDFs are parsed on the main thread. `@schlessera/brain-ui-react` now depends on `pdfjs-dist`.

  The raw file route (`/api/files/content?raw=1`) answers a single byte range on a GET with `206 Partial Content`, and a range past the end with `416`. Every raw file response carries `Accept-Ranges: bytes`. iOS Safari plays video and audio only from a server that does this. `/api/files/content` now reports `.pdf`, `.mp3`, `.wav`, `.mp4` and `.webm` files as `binary` whatever their bytes: an uncompressed PDF is plain ASCII, and used to come back as `text`, with its source as the content.

- fe0041f: A shared answer (PNG or PDF) now draws its answer blocks, in a new print theme, where before it contained only the message's markdown. `@schlessera/brain-ui-kit` adds `PRINT_TOKENS`, `printThemeCss()` and a `[data-theme="print"]` block in its stylesheet: a white ground, no washes, and borders that carry the structure. `@schlessera/brain-ui-react` renders each `show_block` block and each classified block to static HTML in the print theme, in the order the answer shows them. A message with no block shares exactly as before.

### Patch Changes

- Updated dependencies [8c1daaa]
- Updated dependencies [aec3dd8]
- Updated dependencies [a9094fb]
- Updated dependencies [1d29fcd]
- Updated dependencies [94fd8c9]
- Updated dependencies [70a5502]
- Updated dependencies [2d985ba]
- Updated dependencies [d350daa]
- Updated dependencies [e4b5251]
- Updated dependencies [fe0041f]
- Updated dependencies [4224247]
  - @schlessera/brain-ui-sdk@0.38.0
  - @schlessera/brain-ui-kit@0.38.0

## 0.37.0

### Minor Changes

- 7fe9bc0: An approval decision records the channel it was made on. `tool_approval` and
  `tool_denial` gain an optional `channel` (`card` | `voice`), stored on the
  `approval_decision` activity event; the host refuses a voice-attributed grant
  and leaves the request pending; the web client's approval cards send `card`;
  and a resolved approval in Actions reads as the decision and its channel
  ("Denied by voice").
- 6ae12e7: A destructive-command approval card now says what the command will do.

  - Added: each default confirm pattern carries an `effect` phrase ("delete a directory and everything inside it"). A `command` approval's reason is that phrase, and both approval cards show it.
  - Changed: `DEFAULT_CONFIRM_BASH_PATTERNS` entries are `{ pattern, effect }`. `confirmBashPatterns` and `compileConfirmPatterns` accept that form or a bare regex source; a bare source keeps the old generic sentence.
  - Changed: `BRAIN_UI_CONFIRM_BASH` accepts the object form too. A non-empty list with no entry of a usable shape now means the defaults rather than "no confirmation". A list whose patterns are all invalid regexes still compiles to none (#251).

- f489482: An approval card no longer offers "Always allow" for a grant the host will not
  keep. `tool_approval_request` gains an optional `rememberable: false`, sent for
  a request outside the turn's enforced allowlist (or by a host with no grant
  store) and again when the card is re-delivered on reconnect; both approval surfaces hide the button for it, and
  the Actions receipt no longer prints "Always allowed" for a decision that was
  not remembered.

### Patch Changes

- 0cb97e3: The Actions pane's printed keys — the "j / k move · d dismiss" footers and the
  "Dismiss · d" hint on each inbox card — now appear only while the device has a
  fine pointer, like the rest of the printed shortcuts. The keys still work in
  both states.
- ab3e1ff: No behaviour change. The `useFinePointer()` doc comment now says a tablet with
  a keyboard but no trackpad prints none of the pointer-gated shortcut hints by decision, and points at
  the D36 addendum in `docs/decisions/design-kit.md` that records why.
- da1c504: Doc comments now cite `docs/decisions/` instead of the removed `.plan/` tree. No
  runtime change.
- 9ffdd23: The printed keyboard shortcuts — the rail's `⌘1`–`⌘5`, the `a` / `d` caps on
  approval buttons, and the "↑ ↓ to pick, ↵ to open" and "Ctrl/Cmd + ↵ to save"
  hints — now appear only while the device has a fine pointer, so a tablet in
  landscape no longer reads five shortcuts it cannot fire. Pairing a fine pointer brings them back live. A keyboard alone does not
  necessarily change the pointer signal. The bindings themselves are unchanged: every
  key still works in both states, and the single-key shortcuts switch in
  Settings stays independent of the pointer.
- 552ad8f: A stray click on the backdrop no longer cancels `brain sync`. `SlidePanel`
  takes a `closedBy` prop in `<dialog closedby>`'s vocabulary — `any` (the
  default, light dismiss), `closerequest` (Escape only) or `none` — and the
  header's X closes the drawer under every value. The sync panel is `none`
  while the job runs and `closerequest` once it has finished, so the log stays
  until it is dismissed deliberately; Settings is `none` while a credential is
  being minted or is still unacknowledged, and its close control now works
  there instead of silently doing nothing. The drawer's X also has an
  accessible name (`Close <title>`).
- 002c0cc: The sync and briefing panels no longer spin forever on a stream that ends
  without a `done` frame. `POST /api/brain/whatsup` now ends on a failed `done`
  frame carrying the error when anything throws before its last send, such as a
  spawn that cannot start (`POST /api/brain/sync` already did). On the client,
  `StreamingPanel` and `WhatsupPanel` treat a stream that closes without `done`
  as failed: they keep the output that arrived, say the connection closed before
  the job reported a result, and offer Close instead of Cancel.
- b953693: A stray click on the backdrop no longer cancels the briefing `/whatsup` is
  loading, nor discards the one it has just produced. The briefing drawer now
  carries the same `closedBy` prop as the sync panel — `none` while the briefing
  loads, so neither the backdrop nor a reflexive Escape can abort a model call
  mid-flight, and `closerequest` once it has arrived, failed or been cancelled,
  so Escape dismisses it but a click beside the drawer does not. The header's X
  closes it in every state, and the footer's Cancel still aborts the request.
- Updated dependencies [7fe9bc0]
- Updated dependencies [907e8bc]
- Updated dependencies [e77ab6f]
- Updated dependencies [206a2a9]
- Updated dependencies [6ae12e7]
- Updated dependencies [d9d4061]
- Updated dependencies [4ed02fb]
- Updated dependencies [7b6b2b0]
- Updated dependencies [ecc93b9]
- Updated dependencies [da1c504]
- Updated dependencies [d33492e]
- Updated dependencies [54eea05]
- Updated dependencies [97837c1]
- Updated dependencies [1de4d6c]
- Updated dependencies [fa09aaa]
- Updated dependencies [3015302]
- Updated dependencies [08d4ed2]
- Updated dependencies [4d409c0]
- Updated dependencies [146d5a9]
- Updated dependencies [92a599d]
- Updated dependencies [09d9f4e]
- Updated dependencies [f489482]
- Updated dependencies [f7b46d3]
- Updated dependencies [1bf00b8]
  - @schlessera/brain-ui-sdk@0.37.0
  - @schlessera/brain-ui-kit@0.37.0

## 0.36.0

### Minor Changes

- da15281: `ask_user` is an exchange, and a mask is a receipt (D38 §1, §2).

  The hand-drawn ask-user card with its collapsed summary row retires for the
  kit `AskUserCard`, one per question, in the three states the design ruled:
  `pending` (options, one focus stop; "Other" opens the kit's field in place of
  the Submit row), `answered` (the chosen answer with when — the alternatives
  are gone, not dimmed, because they were never the record) and `typed`. All
  three stay in the transcript at full contrast; nothing rolls up. A dismissed
  question keeps its card with no options and a neutral note.

  `typed` is new behaviour: a composer send while a single-question exchange is
  pending is the ANSWER to it. The text goes out as `ask_user_response` and the
  card quotes what it took under a neutral border — nothing is sent as a chat
  message. A multi-question prompt keeps its cards' own Submit (the server
  resolves the whole request on the first response, so binding a typed reply to
  one question would strand the rest). Option previews follow focus, as the
  contract says, in both single- and multi-select questions. The exchange records `typed` and
  `answeredAt`; both are live-only, because the persisted tool output carries
  neither, so a resumed transcript shows a typed answer as a plain answered one
  with no time rather than one it made up.

  `request_image_mask` renders through its contract like the location card: a
  hatched source thumb (no remote image inline) above a kit `Receipt` with the
  rows its payload actually carries — source and mask — and a red mono
  `Callout` stating a declined mask from the result's own words. The design
  also draws a region and a coverage figure; the payload has neither yet, and
  the card invents neither.

- e738d3e: In-chat tool results render from their contract, on every backend.

  `bind(contract, Component)` types a component as the contract's payload and
  parses the tool's `output` through the same schema before rendering it. Drift
  is a `tsc` error — binding a component the payload does not fit, or reading a
  field the tool stopped sending, both fail the typecheck — and a result that
  does not parse falls back to its raw output rather than blanking the row, which
  is what a denial, a timeout or an older server actually produces.

  The first binding is `get_current_location`, which also closes a real gap: it
  had a renderer only under Claude's `mcp__brain-ui__` name, so the identical
  tool on the pi backend rendered as raw JSON and a resumed transcript carrying
  the pre-rename prefix did too. A bound contract registers every spelling of its
  name, globally, because the tool is the chat UI's own rather than any one
  backend's.

  `isLocationTool` is gone with it — it was never called, and it could only ever
  recognise one of the three names.

- babc668: Classified blocks render in place (D42). `MarkdownContent` takes the
  `message_blocks` a host sends after a turn, cuts the text part at each
  block's span, and draws the kit block between the markdown pieces through
  the same `BlockCard` that renders `show_block`. History carries the blocks
  on replay. A message without blocks renders exactly as before; a span that
  does not fit the text is ignored rather than rendered blank.

  A `message_blocks` frame is targeted by the turn it belongs to, since a
  queued follow-up may have opened a newer assistant message by the time the
  pass returns, and it never reopens a finished session's running badge.

  The first scoped delta stamps the host's turn id onto the assistant
  message the composer opened optimistically, so the turn-targeted frame
  finds it; a frame whose turn no message carries lands on the last
  finished assistant message, never a streaming one.

- 6b57843: Add independent UI configuration and REST client factories with per-request URL resolution for isolated UI roots.
- 6b57843: Add UI roots and a React provider with independent stores, persistence, request
  caches, renderer/ASR registries and WebSocket lifetimes. Store hooks select from
  the nearest provider; connection handlers close over that same root. Multiple
  consumers share one socket within a root, and disposing it releases its resources.

  Add an ASR registry factory to the SDK. The default application entry points
  remain available. Component API/config migration is still in progress, so this
  does not yet make the entire application safe for separate backends in one page.

- 7e829a8: A `show_block` result renders as the kit block it names, inline in the answer.

  `BlockCard` is one switch typed by the contract's payload, handing each
  variant to its kit component — `ComparisonTable`, `StatTiles`, `TrendChart`,
  `DataTable`, `BarList`, `Receipt`, `StepList`, `TimelineList`,
  `ScheduleList`, `QuoteCard`, `ContactCard` — so a schema field the kit does
  not accept is a `tsc` error, and a type-level test holds the schema's tone
  lists equal to the kit's unions. The transcript draws a parsed block at the
  call's chronological position, the way an `ask_user` exchange is drawn, rather
  than inside the tool timeline; a call whose result does not parse (a rejected
  argument, an older server) stays in the timeline, where the bound fallback
  shows the result's own words. The collapsed summary reads the shape:
  `comparison · 3 columns · 4 rows`. Icon keys the kit does not know are
  dropped before they reach the kit, which would otherwise draw an empty box.

  Omitted optional text fields are handed to the kit as empty strings: the kit
  ports the design's demo defaults, so a quote with no source would otherwise
  cite the fixture world's forecast and a contact with no label would be
  Penelope. Icon keys are checked as own properties, so `constructor` is not
  an icon.

- b1e7640: The app shell follows the light theme (D39).

  `theme.css` declared every utility colour as a literal dark hex, so under
  `data-theme="light"` the kit's cards turned to paper while the page, the rail
  and every `bg-surface` / `text-foreground` element around them stayed dark.
  Every `--color-*` is now the kit's own `--bk-*` token, declared `@theme
inline` so the utility carries the token and it resolves where it is used;
  the prose blocks and the filament use the tokens by name too. The app types
  no colour of its own, in either theme.

  Ink and fill are named apart, as the kit names them: `primary`, `accent` and
  `destructive` are the inks (text, borders, rings) and `primary-fill`,
  `accent-fill`, `destructive-fill` are the fills (backgrounds, solid or with an
  alpha), with `primary-foreground` the ink that sits on a fill, and `primary-mark`, `accent-mark`, `destructive-mark` for a dot of six to eight pixels, where a fill falls under 3:1 on paper. A consumer that
  used `bg-primary` on its own elements should move to `bg-primary-fill`; the
  ink name still exists and is now a dark amber on paper.

  The four component files that used Tailwind's palette (`text-amber-100`,
  `bg-amber-950/90`, the diff's red and emerald) use token utilities instead.
  `tests/theme-neutral.test.ts` holds the package to this: no hex or rgb
  literal in `theme.css`, no palette class in `src/`, and a hex in source only
  in the files that draw on a canvas, each with a written reason.

- 84f26d1: The graph canvas and mermaid diagrams follow the theme, from the kit's canvas
  palette (seventh drop, rulings 1, 3 and 4).

  A real regression first. `useGraphTheme` read the kit's tokens with
  `getComputedStyle` and handed the strings to sigma; since the kit's light
  theme every token is a `light-dark(<paper>, <dark>)` expression, which a
  custom property returns verbatim and a canvas `fillStyle` silently rejects.
  Checked in a browser, the dark theme's node labels were drawing in the canvas
  default black on the dark ground, with a black outline — unreadable — and the
  paper theme's labels were black by the same accident. `lib/light-dark.ts` now
  splits the expression on the scheme in force; `useColorScheme` follows the
  store's preference and, under `system`, the OS, so the hook re-resolves on a
  switch and the canvas re-applies the label ink, the label drawers and every
  node and edge colour in place. Labels always take the ink, never a node's
  colour.

  The palettes are the kit's `--bk-canvas-*` tokens, read for the theme:
  `communityColor`, `distanceColor` and `assignFolderColors` take the resolved
  palette from `useGraphTheme().palette` rather than module constants, the
  maintenance lenses come from the same place, and the legends and the node
  card read the same values as the canvas. On paper the nodes wear the
  design's paper set at 3:1 against the canvas; slot order is unchanged.
  `mermaidThemeVariables` builds both themes from the kit's diagram surfaces,
  the slot series and the accent inks, so a diagram in the transcript is drawn
  for the scheme the page is in (re-rendered on a switch, cached per scheme)
  and a shared export takes the paper surfaces. A bar that carries near-black
  text — an active, done or critical task — is a fill, never an ink.
  Three source files that used to carry hex literals carry none now, and the
  theme gate's allowlist is down to the two files whose colours are not the
  theme's.

  Prose tints follow the kit's rule: a ground takes the fill hue (the table
  row's hover, the blockquote's ground, a file link's hover ground) and a line
  takes the ink hue (a link's underline at rest and hovered, the file link's
  dotted underline). And a bare mark takes the mark value at every size: the
  timeline's status dot, the dictation sheet's live dot, its pulse ring and its
  level bars move from `bg-*-fill` to `bg-*-mark`, because an accent fill sits
  under 3:1 on paper at any diameter. Buttons and badges that put
  `text-primary-foreground` content on a fill are unchanged.

- 4d28f20: The desktop, on the design's ladder: the phone bar to 479px, the rail
  collapsed from 480 and expanded from 900, a fourth pane from 1440. From
  `laptop:` up Settings is a pane with a 216px section column and a 720px
  measure; Files is tree · reading · frontmatter rail; Actions is list ·
  detail · trace rail; Graph is controls column · canvas · node rail with the
  selected node as a `ContactCard`. Below `laptop:` every screen keeps its
  phone shape.
- 004935e: The desktop rail is the kit's `SideRail`: five destinations (Chat, Activity
  with the inbox count, Files, Graph, Settings) reachable by ⌘1–⌘5 or Ctrl,
  collapsed to the 60px icon rail below 900px and expanded above, with the
  socket state on the wordmark's line. The actions the old rail carried — New
  chat, Sessions, Sync, the daily briefing, Search, Add a note, Statistics —
  move to a ⌘K palette on the kit's `CommandPalette`, which filters as you
  type, runs the selected row on ⏎ and closes on esc; Sync shows its effect
  chip, and the commands that need the socket are left out while it is down.

  `theme.css` now imports the kit's `tokens.css` itself, so a Tailwind consumer
  that imports only `theme.css` gets the `--bk-*` values the kit components
  read; before, such a consumer rendered every kit surface colourless.

- 4f36ba3: Five destinations everywhere (D37): Chat · Actions · Files · Graph · Settings
  on the rail and the phone bar, with Settings folded into More — a kit
  `BottomSheet` holding Settings and the acts (Sessions, Sync, Daily briefing,
  Brain statistics). Activity becomes Actions: one queue with three lenses
  (`needs you` — pending approvals from every transcript, then the inbox;
  `running`; `done`), and a drained section becomes the empty state whose
  heading takes focus, with the receipt above it. New chat is the Chat header's
  action and a palette row. The ⌘K palette groups by what ⏎ does (Jump to ·
  Ask · Run), prints a cost chip on the briefing, shows unservable commands
  disabled with their reason, and types into a real input. The composer is the
  kit `Composer`: capture is a menu behind the paperclip, the provider chip
  sits in the hint line, and the connection state drives placeholder, hint and
  send/stop together. The location card passes accuracy and note through to
  the kit map. Settings › Input carries the single-key switch as the design
  draws it.
- 427b735: First step of the app onto the design kit: `@schlessera/brain-ui-kit` is a
  dependency, its `tokens.css` is part of the app stylesheet, and the phone's
  bottom navigation is the kit's `TabBar` (roving tab stop, amber active slot,
  red inbox badge; the More menu stays app-owned). Settings gains a three-way
  theme toggle (system / paper / dark), persisted per root and written to
  `<html data-theme>` by `AppShell`.
- d257ee1: The `get_current_location` result is a map. The card renders the kit's
  `MapView` with the fix as its pin, widens the view when the accuracy is
  coarse, and fetches the shoreline and roads around the fix from the server's
  `/geo/coastline` route, credited to OpenStreetMap when geometry is drawn. With
  no server, an older server or an outage the map keeps its pin, graticule and
  scale bar. The API client gains `geoCoastline(bbox, { width, signal })`, and
  the kit exports the `MapLand` type beside `MapPath` and `MapPin`.
- aaedb6a: The six fetch-on-mount components are split into a container that owns the
  request and its cancellation, and a view rendered from props on kit
  primitives: `PushToggle` renders `PushSwitch`, `LoginScreen` renders
  `LoginForm`, `WebSearchSection` renders `WebSearchChain`, `PasskeyTab` renders
  `PasskeyList`, `SkillsTab` renders `SkillsList` and `SkillEditor`, `AddPanel`
  renders `AddForm`, and the sync and briefing panels render `StreamingOutput`
  and `BriefingOutput`. Switches are the kit's `Toggle`; buttons are the kit's
  `Button`; loading and empty states are the kit's `Placeholder`. The muted
  foreground colour follows the kit's floor to `#9a96a1`.
- 84f26d1: The chat surfaces follow the design's seventh drop.

  - Multi-select `ask_user` questions render on the kit `AskUserCard` with `multi`: checkbox options in a labelled group, "Other" toggling like any row and opening the free-text field while it is on, previews following focus as before. The app's own checkbox rows are gone. An answered multi-select lists every pick and counts them in the head; a typed "Other" answer joins the other picks instead of replacing them.
  - A dismissed question is the kit's gold `dismissed` state rather than a pending head with a note, and it offers "Ask again". The server resolved the request when the turn ended, so asking again reopens the card locally; a submit from a reopened card goes out as an ordinary composer message that quotes the question and the chosen answer(s), and its Dismiss closes it again without sending anything.
  - The `request_image_mask` receipt states an absent region instead of omitting the row: `region · region not recorded`, in gold. When the result reports mask bytes, the mask file is drawn over the hatched thumb from the files API, with the teal region fill showing through its transparent pixels; when it reports none, the thumb shows the source alone under a mono "mask not rendered" line.
  - The Edit tool's diff renders through the kit `DiffBlock` in its tinted mode. The app's word-level highlight inside a changed line pair had no equivalent in the design — the sign column and the row grounds are its whole vocabulary — so it was dropped, and `lib/diff.ts` is a line diff plus `diffText`, the signed text the kit reads.
  - The Actions page's approval card applies the same button rule as the kit card: Allow takes the remaining width, Deny is content-sized with a 96 x 44 floor. Its title already wraps.

- d94ddf9: Single-key shortcuts, focus-scoped. `a` and `d` decide the in-chat approval
  card that holds focus and are printed on its Allow and Deny buttons; `j` and
  `k` move between the Activity inbox's cards and `d` dismisses the focused
  one, printed in the list's footer. A decision hands focus to the next card,
  else the previous, else the composer or the page heading. Settings gains an
  off switch for the letters (WCAG 2.1.4), persisted per root; ⌘K and ⌘1–⌘5
  are not governed by it.
- 6b212a7: The sixth drop's pane rulings (D38 §3, §4, §7, §8).

  The Files evidence rail never collapses: with a file open the column stays
  mounted and each block is drawn only when its data exists. A Modified block
  is built from the file's own `mtime` against a 30-day threshold (the design
  gives no number; the constant is named) and turns gold past it, and the tree
  marks a stale file the same way. "Untrusted only" is drawn disabled with its
  reason — provenance does not exist yet — never omitted. The tree binds `←` /
  `→` to fold through the kit `FileRow`'s new `onFold`, and the footer prints
  `← → fold · ⏎ open` regardless of the single-key switch, since arrows are not
  single keys.

  Dismissing inbox items is silent: no receipt without undo. Approval decisions
  keep theirs, because their effect happens in the run, out of sight.

  The graph's colouring modes gain `entity` (person · company · project, the
  kit's own entity tones) beside topic, distance and folder; the caption and
  the legend follow the active rule.

### Patch Changes

- b9e2390: The map's fetch envelope is 1.5 spans across by 1.0 down (D38 §9), replacing
  the square 2.4-span bleed of which only 23% could ever be drawn. The kit's
  fixture generator and the app's live location card share the rule; all six
  geo fixtures were regenerated and the set stays under its size guard.
- 5405fce: Bind activity lists, run details, digests, device management and remembered tool
  grants to their UI root. Ignore responses from previous roots and superseded
  activity refreshes, clear old detail metadata, and preserve delayed one-time
  credentials in the root that issued them.
- 632f439: Bind login and passkey management to their UI instance's API and configuration.
  Ignore stale login and credential-management responses after switching instances,
  and prevent superseded passkey ceremonies from submitting verification results.
- 77c35a6: Bind media, sharing, branding and remaining session/graph requests to the UI root, and discard stale completion state.
- 886273f: Bind model settings and pi account flows to their UI root. Preserve queued model
  write ordering across root switches, reject stale catalog and login responses,
  and stop cancelled or inactive login polls from replacing a newer flow.
- 20ee5c9: Bind push controls and post-login subscription registration to their UI instance.
  Ignore stale browser and server responses, reset connection-gate probe/retry
  state on instance changes, and require an explicit Enable click before replacing
  a browser subscription bound to a different server key.
- 6f86c62: Bind search, capture, sync and briefing requests to their UI root. Switching
  roots clears stale results and capture completions; cancelling or replacing a
  stream closes its reader without allowing old responses to overwrite the new
  panel or disable its Cancel button.
- 67e37c5: Bind skill management and web-search settings to their UI root. Clear drafts
  when switching roots and ignore late loads, saves, installs and failures so
  another root's editor, API-key draft and pending state remain intact.
- 6230c26: The Settings pane's Close button is inside the viewport again: the kit
  `ScreenHeader` is `width: 100%`, so it needs a shrinking flex child around it
  in the header row, as the Files pane already had. A closed drawer no longer
  casts its 48px shadow into the viewport from just past the right edge: the
  shadow fades with the slide-out, and a closed drawer takes no pointer events.
- Updated dependencies [9827a47]
- Updated dependencies [bbc90ab]
- Updated dependencies [6b57843]
- Updated dependencies [b3a3ffd]
- Updated dependencies [b9e2390]
- Updated dependencies [2c9e5d3]
- Updated dependencies [edb547b]
- Updated dependencies [f5512f7]
- Updated dependencies [9e5469c]
- Updated dependencies [43d7014]
- Updated dependencies [1d67cf1]
- Updated dependencies [9d5c255]
- Updated dependencies [7e829a8]
- Updated dependencies [79dd9cb]
- Updated dependencies [84af26d]
- Updated dependencies [2a58a6f]
- Updated dependencies [bc3a26d]
- Updated dependencies [b5a64a1]
- Updated dependencies [c516e43]
- Updated dependencies [2a58a6f]
- Updated dependencies [c659605]
- Updated dependencies [86a79f2]
- Updated dependencies [2a58a6f]
- Updated dependencies [1d67cf1]
- Updated dependencies [192f004]
- Updated dependencies [d8e3103]
- Updated dependencies [e878d87]
- Updated dependencies [2a58a6f]
- Updated dependencies [d257ee1]
  - @schlessera/brain-ui-sdk@0.36.0
  - @schlessera/brain-ui-kit@0.36.0

## 0.35.0

### Minor Changes

- 23a99d0: Bind push subscriptions to the authenticated principal and stop future delivery after revocation or expiry. Legacy subscriptions are inert until the client re-registers them after login; notifications already delivered to a device cannot be recalled.
- dd12f91: Add Devices & agents settings to list and revoke active access, mint expiring agent credentials, and preserve their one-time values across navigation until explicitly saved.

### Patch Changes

- 3aec83f: Prevent stale search results from opening and cancel superseded requests before debounce.
- 545f2f9: Preserve exact sync paths, prevent overlapping UI sync jobs, keep cron outcomes tied to child exit, and discard stale file-viewer responses.
- 1ddc4bb: Protect export destinations and share cleanup paths, replay missed failure notifications after restart, and keep session histories usable when a backend is unavailable.
- 714f45e: Serialize session startup, preserve draft correlation, expose capture indexing recovery, and deduplicate cyclic wikilink scans and concurrent refreshes.
- Updated dependencies [f89897b]
  - @schlessera/brain-ui-sdk@0.35.0

## 0.34.1

### Patch Changes

- 4ddfc80: Keep run detail from showing the wrong run or applying late updates after leaving Activity, prevent stale Graph scene loads, and cancel wasted scene and note-search requests after leaving their views.
- 9f2e4ae: Split the WebSocket dispatcher, activity stores, and large React surfaces into focused internal modules without changing behavior.
- aade466: Show when the server refuses the live connection, including a specific connection-limit message and a retry action, instead of leaving the composer on “Connecting...” forever.
- Updated dependencies [aade466]
  - @schlessera/brain-ui-sdk@0.34.1

## 0.34.0

### Patch Changes

- 69ce4f5: Add mounted lifecycle regression coverage for the activity and graph pages.
- Updated dependencies [4adb327]
- Updated dependencies [17706aa]
- Updated dependencies [c6d9a30]
- Updated dependencies [a41e81a]
  - @schlessera/brain-ui-sdk@0.34.0

## 0.33.1

### Patch Changes

- Updated dependencies [5b7fb32]
  - @schlessera/brain-ui-sdk@0.33.1

## 0.33.0

### Minor Changes

- 07d63eb: Add the injected service-worker policy and shared hash-routing and update-safe reload hooks.

### Patch Changes

- 396f2e6: Register built-in tool renderers and ASR clients synchronously on first render.
- 5274cd0: Prove the published package imports and typechecks with React 18 and its matching type packages.
- Updated dependencies [95a180c]
- Updated dependencies [07d63eb]
  - @schlessera/brain-ui-sdk@0.33.0

## 0.32.0

### Minor Changes

- f98026c: Password session cookies carry a strict server-side epoch. Signing out or revoking a passkey globally invalidates every outstanding cookie and closes every open WebSocket; callers without a current valid session cannot trigger invalidation. The Security panel now labels the action “Sign out everywhere.”

### Patch Changes

- Updated dependencies [ec340d2]
  - @schlessera/brain-ui-sdk@0.32.0

## 0.31.0

### Minor Changes

- 692f1a4: Chat surface performance: typing and streaming no longer scale with the length of the conversation.

  Typing a character re-rendered every message in the transcript, and each one rebuilt its markdown from scratch — react-markdown constructs a new unified processor per render. Streaming had the same shape, once per token. Both costs grew linearly with the conversation.

  - The composer is its own component, so a keystroke never reaches the message list. The command palette is derived during render rather than through an effect, and the textarea grows by CSS instead of reading `scrollHeight` (a forced document layout on every keystroke).
  - `MessageBubble` and the markdown renderer are memoized, and the remark/rehype plugin lists are module constants.
  - Streamed text and thinking deltas are coalesced into one store write per animation frame. Ordering is preserved on both sides: a kind change starts a new chunk, and any non-delta frame flushes the queue before it is handled.
  - Closed panels render nothing, and the file panel no longer keeps the file tree mounted behind the chat page.
  - Offscreen message bodies get `content-visibility: auto`.
  - The transcript renders a window of 40 messages with a "show earlier" control that preserves scroll position.
  - Syntax highlighting, the graph and activity surfaces, the settings tabs and the file panel load on first use. `GraphPage` and `ActivityPage` carry their own Suspense boundary, so consumers need no change.

  Measured per keystroke at 100 messages: 118.69 ms of React commit time down to 0.15 ms. Per streamed delta at 100 messages: 107.90 ms down to 0.84 ms. Mounting a 400-message transcript: 510 ms down to 65 ms. Entry bundle: 344 KB gzipped down to 265 KB.

### Patch Changes

- @schlessera/brain-ui-sdk@0.31.0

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

## 0.29.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.29.0

## 0.28.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.28.1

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

## 0.27.0

### Patch Changes

- Updated dependencies [afbe784]
  - @schlessera/brain-ui-sdk@0.27.0

## 0.26.0

### Patch Changes

- Updated dependencies [8b41fc3]
  - @schlessera/brain-ui-sdk@0.26.0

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

## 0.22.0

### Minor Changes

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

### Patch Changes

- Updated dependencies [d4261bb]
  - @schlessera/brain-ui-sdk@0.22.0

## 0.21.0

### Minor Changes

- e3a9e60: Activity: name subscription-billed spend, and make the run detail a full view.

  - **`subbed`, not `free`** (span-bits): a $0 effective cost now reads
    `subbed` when the run was subscription-billed and `free` only when the
    rate itself is zero (an OpenRouter free tier, say). Both are $0 additive,
    but only one of them stays $0 once the seat plan lapses, so the run rows
    and the run-detail cost bar say which one it is.
  - **Run detail shows what was recorded** (activity-page): every span
    expands, not only tool spans — a cron or turn root used to be a status
    dot and a duration, which was strictly less than the trace it summarized.
    Expanding a span now shows its model and token usage, its list cost, its
    attributes, its recorded events, and (for tool spans) the input/output
    payload as before. The header carries origin, outcome, start, duration
    and the run's token totals; a failure reason renders in full.
  - **No event type renders nowhere**: `narrativeEventsFor` picks up
    everything the tool-payload expander filters out — transcript excerpts,
    the cron wrapper's `job_output`, and any type a span-sink producer
    invents — and `eventTypeLabel` names it instead of mislabelling it as
    "Output".
  - **Raw trace escape hatch**: the run detail can dump its spans, events and
    rollup as JSON, so the rendered view is never less than the record.

### Patch Changes

- @schlessera/brain-ui-sdk@0.21.0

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

## 0.18.0

### Patch Changes

- Updated dependencies [a29b287]
  - @schlessera/brain-ui-sdk@0.18.0

## 0.17.0

### Patch Changes

- 571a74a: Open the graph view in Clusters instead of Local.

  Local mode is centred on a single node and has no center until the user picks
  one, so opening the graph landed on an empty canvas with a picker — which reads
  as "the graph is broken", not as "choose a starting point". Clusters answers
  the question someone opening a graph view is actually asking: what is in here,
  and what clumps together.

  Local is still one click away, and clicking any node switches to it — that is
  the natural way in, rather than the landing state.

  One consequence worth knowing: Local is exempt from the "needs precomputed
  graph tables" gate, so a repo whose graph has never been computed now lands on
  the "Graph not built yet" panel rather than an empty Local canvas. That is the
  more honest of the two — it names the problem and gives the command to fix it.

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

## 0.15.0

### Minor Changes

- 42789e1: Take backend URL and dev-tools configuration through `configureBrainUi()`
  instead of reading `import.meta.env`.

  `ui-server` already resolves its configuration once at the edge and never
  touches the ambient environment below that point; this is the browser-side
  mirror. The package read `VITE_BACKEND_URL` and `DEV` at module load, which
  pinned it to Vite — a webpack or Next.js consumer had no way to reach a
  split-topology backend at all, and no way to discover that from the types.
  `scripts/check-env-access.ts` gained a fourth rule refusing `import.meta.env`
  anywhere in a package's `src`, so the loophole cannot reopen.

  **Breaking for direct importers:** the `API_BASE` constant is now the
  `apiBase()` function. A constant would freeze the value at import time, and ES
  imports are hoisted, so it would always capture the default rather than what
  the shell configured. `configureBrainUi` gains `backendUrl` (empty = the
  same-origin default) and `devTools`; both are optional.

### Patch Changes

- @schlessera/brain-ui-sdk@0.15.0

## 0.14.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.14.0

## 0.13.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.13.1

## 0.13.0

### Minor Changes

- c79e632: Zoom images the way diagrams zoom, and stop treating quality as a problem

  An inline image is only as wide as the viewport, so a generated one was visible
  but not legible — the same complaint mermaid diagrams had before they got a
  viewer. Images now get that viewer, and the pan/zoom surface behind it is shared
  rather than copied.

  - **`ZoomViewer`** (`components/viewer/`) is the extracted stage: pointer pan,
    pinch and wheel zoom, fit/zoom/close toolbar, Escape, body-scroll lock,
    re-fit-while-untouched. `MermaidViewer` is now a thin wrapper over it and
    behaves exactly as before (diagrams still fit up to 250%; images cap fit at
    100%, since past that a raster shows only interpolation).
  - **Tapping an image opens it** — in chat markdown, in the file viewer's binary
    preview, and on a user message's attachment thumbnails (those are
    object-cover crops, so the full frame was not even visible before).
  - **Sharing an image is now two explicit actions.** "Share original" ships the
    bytes untouched; "Share optimized" re-encodes toward 2048px / 1 MiB for
    messaging, and falls back to the original when the image is already inside
    that target rather than recompressing for show. Nothing is downgraded
    silently, and the file on disk is never touched.
  - The `generate-pdf` skill's size guidance already said the 10 MB server cap is
    the only real ceiling; this makes the UI live up to it, because a
    full-resolution image is what makes zooming worth anything.

- 2be49b8: Pick up a system share and file it, behind one confirmation

  Third phase of the Android share target: the app now claims what the service
  worker stashed, shows it, and — once the user taps "Add to brain" — uploads it
  to the staging directory and starts a chat session whose first turn reads,
  stores and processes it. The user watches the tool timeline and keeps talking in
  the same session.

  **The confirmation is the security boundary, not a nicety.** The share target is
  reachable by any website: a page that auto-submits a cross-site form to it is
  indistinguishable from the system share sheet. Acting on a share automatically
  would let a drive-by write into the knowledge base, spend subscription credit,
  and put attacker-authored text in front of a model with tool access. So nothing
  is uploaded and no turn starts until the arriving share has been shown — title,
  url, text, thumbnails — and confirmed. A real share pays one tap.

  Shares queue and run one at a time. That is also a correctness requirement, not
  just pacing: the client holds a single unbound chat draft, so two turns started
  before the first `session_info` arrives would land in the same buffer and the
  second session's transcript would be dropped for the rest of the connection.

  `?share=<id>` is moved into a localStorage claim and stripped from the URL
  immediately, so the intake survives a login round-trip, a manual reload, and the
  shell's own service-worker auto-reload — a reload preserves the query string,
  and a second pass over the same id while the first upload was in flight would
  file the share twice. `ShareStore.take()` makes the claim atomic underneath
  that. Orphans are recovered from the stash by listing it, because a share whose
  landing page never ran leaves a record nobody holds the id for.

  `sendClientMessage()` is now exported from `use-websocket`: `useWebSocket()`
  owns the socket through a per-instance guard, so a second caller would build a
  second client and orphan the first. Anything that needs to send but not to own
  goes through the module-level sender, which reports failure instead of dropping
  silently.

  `hasPendingShare()` is exported for the deployment shell's reload guard —
  reloading mid-intake is exactly what the claim above protects against.

  The upload does not go through `api-client`: `fetchJson` hardcodes a JSON
  content type, which would break the multipart boundary, and flattens errors to a
  message, discarding the `limit` a 413 carries — the only thing that lets the
  card say which cap was hit.

- 2be49b8: Answer a system share in the service worker

  Second phase of the Android share target: `@schlessera/brain-ui-sdk/share-target`
  is a new export holding the service-worker half — `registerShareTarget()`,
  `handleShareTargetRequest()`, and an IndexedDB store that parks the payload
  until the app can upload it.

  A POST share target is a cross-site POST _navigation_, and it has to be answered
  locally rather than by a server route, for two independent reasons. The session
  cookie is `SameSite=Strict`, which is exactly the case such a navigation does not
  carry — a server route would see an unauthenticated request with the payload
  already consumed and unrecoverable. And answering locally keeps the payload on
  the device until the app is authenticated and online, so a share made offline or
  logged out is queued rather than lost. The handler therefore stashes the payload
  and redirects to the app with `?share=<id>`.

  It never rejects and never hangs: a browser mid-navigation has to land
  somewhere, so a body that will not parse (what Chrome produces when the
  manifest's `accept` lists an extension without its MIME type), an empty share, a
  share past the caps, or a store that refuses — or takes longer than five seconds
  to accept — the write each redirect with `?share_error=` for the app to explain.
  The timeout matters because `indexedDB.open()` can hang with no event at all on
  a corrupted backing store, and an unsettled response promise is a blank tab.

  The caps the server enforces are enforced here too, before anything touches the
  device: an oversized body is refused on `content-length` before `formData()`
  buffers it whole in the worker, and file count, per-file size, total size and
  text length are checked after parsing. Otherwise a share is written to the
  user's own phone first and only refused minutes later, on upload.

  `ShareStore.take()` reads and deletes in one transaction. The shell reloads
  itself when a new worker takes over and a reload keeps the query string, so
  `?share=<id>` can be read twice; the atomic claim is what stops one share being
  filed into the knowledge base twice.

  Anything reachable by the share sheet is also reachable by any website — a page
  that auto-submits a cross-site form to the action URL is indistinguishable from
  a real share, and `Sec-Fetch-Site` cannot tell them apart from inside a worker.
  A stashed share is therefore untrusted input, and the client intake that follows
  shows it on a confirmation card rather than acting on it.

  The stash is bounded: after each successful stash the handler prunes records
  older than `SHARE_STASH_TTL_MS` (24h), so a share abandoned behind a login
  prompt does not sit on the device holding whole files forever.

  No Workbox dependency — a plain `fetch` listener works with or without a router,
  and Workbox's own routes are GET-only by default, so nothing competes for the
  POST. It is a separate export subpath so a service worker can import it without
  dragging in the renderer and ASR registries that `./client` holds. Persistence
  stays concrete — the swap and in-memory implementations are named `*ForTests`
  and are not part of the package's public exports, so this is a test hook and
  not a storage seam.

  `@schlessera/brain-ui-react` gains a dev-only `ShareHarness` component: it posts
  the same multipart body to the same path from inside the page, through exactly
  the same handler, stash and redirect. Everything except the manifest
  registration itself can be verified without reinstalling the PWA — which on
  Android means waiting for a WebAPK update.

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

- Updated dependencies [2be49b8]
- Updated dependencies [2be49b8]
  - @schlessera/brain-ui-sdk@0.13.0

## 0.12.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.12.1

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

- Updated dependencies [4281c59]
  - @schlessera/brain-ui-sdk@0.12.0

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

### Patch Changes

- Updated dependencies [604abbc]
- Updated dependencies [cdfa039]
  - @schlessera/brain-ui-sdk@0.11.0

## 0.10.0

### Patch Changes

- @schlessera/brain-ui-sdk@0.10.0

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

## 0.7.2

### Patch Changes

- Graph view: suppress node hover while a camera gesture (drag pan, pinch zoom/rotate) is in progress, so dragging no longer flickers random nodes in and out of the hover fade.
  - @schlessera/brain-ui-sdk@0.7.2

## 0.7.1

### Patch Changes

- 411bbbc: Graph view UX polish: theme-dark hover label plate (readable light-on-dark
  text), half-strength fade of non-matching nodes during search highlight,
  thin background-color outlines on canvas labels for overlapping text, and
  the node popover's community label rendered as an explicit "Topic:" chip.
  - @schlessera/brain-ui-sdk@0.7.1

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

## 0.6.3

### Patch Changes

- Fix Deepgram voice input: present the minted token as `bearer`, not `token`

  The server mints a short-lived `/v1/auth/grant` access token, but the client
  still offered it with the raw-API-key subprotocol scheme
  (`["token", …]`). Deepgram rejects that handshake outright — no 101, close code
  1002 — so the mic sheet opened, the recorder started, and the sheet closed again
  a moment later with no transcript. Voice has been broken this way since the
  grant-only change removed the master-key fallback: that change swapped the
  credential type without swapping the scheme word.

  - @schlessera/brain-ui-sdk@0.6.3

## 0.6.2

### Patch Changes

- @schlessera/brain-ui-sdk@0.6.2

## 0.6.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.6.1

## 0.6.0

### Minor Changes

- The Search and Add quick actions do something now. Both were stubs that cleared
  the composer and focused it, so the "Search..." card on the new-conversation
  screen (and `/search`, `/add` in the command palette) looked like a no-op that
  dropped you into an empty chat.

  - **Search** opens a panel that queries `brain search` as you type (debounced,
    superseded requests aborted), highlights the matched terms, strips the
    markdown noise out of snippets, and opens the hit in the file viewer. Arrow
    keys pick, Enter opens. Degraded-mode warnings from the CLI are shown.
  - **Add** opens a form — note, optional title, type (completed from the types
    already in the brain) and tags — and posts it to `brain add`.

  Both talk to the brain CLI over REST rather than to the agent, so they stay
  available while a turn is streaming or the socket is down.

### Patch Changes

- @schlessera/brain-ui-sdk@0.6.0

## 0.5.1

### Patch Changes

- - Fixed: hiding or unhiding a model in Settings → Models now updates the
    composer's model picker immediately, instead of only after a page reload.
  - Fixed: a session pinned to a hidden model showed "Default model" in the
    picker; it shows the pinned model's id.
  - @schlessera/brain-ui-sdk@0.5.1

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
