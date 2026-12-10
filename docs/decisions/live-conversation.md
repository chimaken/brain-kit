# Live conversation: two engines, one host boundary

## Shared brain guidance and exact progress — 2026-11-05 (#3623)

Both engines receive the same brain-purpose/capture brief as the default typed
chat append, with native delegation syntax kept separate. A bounded data-only
reader projects selected root interaction/capture guidance, configured backend
append sections, module names and identity/current-focus leads after disclosed
Start. Instructions and knowledge remain classified; no repository code is
executed and unknown/withheld context calls for clarification or host retrieval.
The [source mapping and limits](../live-conversation-guidance.md) specify what
is reused, adapted and left with the host. This does not depend on personas.

A task request is insufficient evidence of acceptance. Minimal provider-facing
queued status follows the exact task's initial durable admission; running
follows host turn admission starting, before governance admission and backend
entry may finish. These facts are necessary new model
context, appended under the existing native identity rather than injected UI
receipts or a fake completed result. Continuing Gemini responses and GPT
commentary/thinking appends retain the binding for the real result. Prompt
guidance asks for a brief spoken acknowledgement and continued conversation;
transport alone cannot guarantee sound or judgment. Reviewed-only fallback,
ordinary permissions, screen grants, append-only history, epoch activation and
no-replay fences remain in force. The
[additive contract](../integration-contract/package-api.md#live-brain-orientation-and-task-status-additive-3623)
does not qualify the separate #3131/#961 real-provider/device behavior.

## Proactive discovery and observed index map — 2026-11-05 (#3630)

The missing-context guidance above is refined: routine requested retrieval and
repository discovery go to the host without asking the caller to supply paths
or confirm the lookup again. Configurable taxonomy and per-directory
`_index.md` purpose/registry navigation guide ordinary host exploration. Real
semantic/recognition ambiguity, missing capture consent and required effects
or permissions retain their clarification and screen-control boundaries.
Each exact accepted task gets one brief acknowledgement naming its pending
work; running does not renew it or establish backend/tool entry.

Startup additionally supplies an **OBSERVED partial content map** from existing
root/top-level index leads, as data rather than effective runtime taxonomy.
TypeScript config presence cannot suppress the map, and nothing evaluates
config/imports/skills or automatically starts host work. Enumeration and reads
must share the existing policy-held root descriptor: listing a mutable root
path under another root's policy could disclose replacement directory names
even when later source reads are anchored. Platforms without anchored
enumeration withhold this supplemental map. Policy, authorization and root
identity changes preserve the existing withholding boundary. Bounded source
selection and whole-row omissions retain the 3,200-byte orientation and total
startup ceilings; whole selected guidance keeps priority. Limits and source
mapping remain in [the guidance reference](../live-conversation-guidance.md).
This is source/serialization proof, not model obedience or listening proof.

## Eleven Realtime as a third engine: not adopted — 2026-11-04 (#3100)

Eleven Realtime v1 Max was evaluated, from documentation only, as a third
engine behind the existing provider seam (`LiveConversationProvider`,
`packages/ui-sdk/src/server/conversation.ts`). The maintainer closed
#3100 on 2026-11-04 without running the prepared live probe. **No production
adapter is approved.** The outcome is unresolved, not unsuitable: no live
session showed a failure.

**API choice, if it is ever revisited.** Use the ElevenAgents native WebSocket
(`/v1/convai/conversation`), opened by the server through a signed URL, with an
agent in Realtime voice mode and exactly one client tool. The browser keeps
talking only to the host, and client tools keep execution in the host: a
`client_tool_call` carries a `tool_call_id`, and the host answers with
`client_tool_result` for that ID. Webhook tools, MCP servers and system tools
would let the provider act on its own and are excluded. The standalone
OpenAI-compatible Realtime endpoint was rejected for four reasons:

- its guide documents only a browser holding a client secret;
- it speaks OpenAI's Realtime protocol, not the Live v1 protocol the GPT-Live
  adapter uses;
- its session schema accepts provider-called MCP tools;
- it documents no tool execution semantics.

**The unresolved question.** The contextual-task path needs a tool call that
does not block the dialogue and whose exact result, returned minutes later, is
spoken in a later reply. The documentation offers two behaviours, and each
misses half of that:

- `expects_response: true` returns an exact result but blocks the conversation.
- `execution_mode: async` keeps talking but is described as fire-and-forget,
  with no statement that a late result is used.

Four things are undocumented:

1. Whether the two can be combined.
2. Whether a late `client_tool_result` is accepted and spoken.
3. What a pending call does on timeout, interruption or close.
4. How a duplicate or stale result for the same ID is treated.

Three stand-ins would look like success and do not meet the requirement:

- `contextual_update`: it has no native ID, and its supersession rewrites
  provider-held history, which conflicts with
  [append-only provider history](provider-history.md).
- A synthetic `user_message`.
- Filler speech.

**Reconsider only** if new documentation or evidence shows continued dialogue
while work is pending, plus exact delayed result return and its spoken
incorporation. Any adoption would also need rulings on three points:

- Brain owning and verifying the vendor-stored agent definition.
- Disclosing the default two-year transcript and audio retention.
- Opening an epoch with prior chat while keeping history append-only.

The full evaluation is kept at a pinned commit, including:

- the seam mapping against the documented protocol;
- model, residency and pricing facts as checked on 2026-11-02;
- the prepared probe, with its caps and steps.

It is in
[the retired plan](https://github.com/schlessera/brain-kit/blob/b77987afb85740fa36b7ab79b123f54edea1a7bf/docs/plans/eleven-realtime-evaluation.md).
Nothing in it qualifies a live behaviour.

## Selected architecture — 2026-10-04

2026-10-04. The maintainer's [October 3 ruling on #317](https://github.com/schlessera/brain-kit/issues/317#issuecomment-5973820627)
selects **Gemini Live and OpenAI GPT-Live behind one live-conversation
interface**. Both are intended implementations within a year, satisfying
ROADMAP's second-implementation rule. This record specifies that direction;
it exports no interface, ships no provider and approves no paid experiment.

## Why an integrated conversation interface

The required experience keeps listening and conversing while host-owned work
is pending, then incorporates an identified result. An asynchronous SDK method
or parallel tool calls alone do not satisfy that requirement. The
[qualification and interface specification](../investigations/live-conversation-investigation.md)
compares `gemini-3.8-live` with GPT-Live `gpt-live-1` client delegation against
the same boundary. Native nonblocking functions and application delegation
are different mechanisms; adapters must preserve those differences.

The existing dictation interfaces mint an input session and collect text
(`export interface SpeechProvider`, `packages/ui-sdk/src/server/speech.ts`;
`export interface AsrClient`, `packages/ui-sdk/src/client/asr.ts`). Keep
phase-1 dictation intact. A conversation owns bidirectional audio, lifecycle,
work correlation and output scheduling. Appending a TTS method to dictation
would hide those responsibilities rather than specify them.

## Authority stays with the host

The host owns context, semantic commit, session/turn/request/tool identities,
tool admission and execution, permissions, cancellation, terminal state and
resynchronization. Engine task requests are advisory until mapped to committed
user input. No native search, code-execution or alternate permission loop is
enabled. Both adapters can delegate through the existing `AgentBackend`
(`export interface AgentBackend`, `packages/ui-sdk/src/server/backend.ts`);
the host serializes work in a session and uses capability-checked follow-ups.

The [voice-permission decision](voice-permission.md) binds this interface.
Voice may refuse and may never grant. New voice turns use enforced declared
tools and `noGrantSurface`; entering voice on an ordinary turn preserves its
posture. A speech provider cannot reinterpret a visual grant, widen an
allowlist, or settle an approval because it generated an answer.

The host resolves pending exchanges when a turn ends
(`drainPendingForTurn`, `packages/ui-server/src/ws/turns.ts`). The
conversation integration must also reconcile client cards and audible claims;
that server method is not proof of a client receipt. Completion requires host
terminal state plus local playback drained or discarded. Provider generation
completion is a separate fact.

## Capabilities are evidence, not promises

Publish a conversation capability profile that distinguishes supported,
unsupported and unproven behavior. Do not call approximate transcript fragments
final user intent, generated words spoken words, a local audio cut a remote
cancellation acknowledgement, or a model paraphrase approved effect copy.
Unknown finalization, overlap or echo isolation requires review or a closed
audio gate. Permission announcements require a host-controlled exact-copy
path; general model commentary does not qualify by prompting alone.

The evidence is documentation, installed SDK serialization and a ten-scenario
keyless scheduling prototype. There were **zero live provider calls and zero
live audio samples**. No latency, recognition quality, acoustic echo rejection
or exact spoken permission copy was measured. The investigation records
bounded device/provider verification separately. The architecture selection
does not certify runtime readiness or approve all proposed controls/timings
in [the interaction proposal](https://github.com/schlessera/brain-kit/blob/801259f5d90fe8f2a13ca81484e013240da05639/docs/plans/voice-conversation.md).

## Alternatives and their costs

- **Cascaded ASR → agent → TTS:** offers explicit text/output boundaries, but
  introduces separate endpoint and speech startup stages. It remains useful
  context and a fallback to evaluate if a specific safety requirement cannot
  be met; the approved spike does not require a third implemented comparator.
- **Choose only one integrated engine:** reduces initial adapter work but
  contradicts the explicit two-engine ruling and loses the intended second
  implementation that justifies the interface.
- **Expose vendor events as the application API:** makes vendor call IDs and
  transcript timing accidental authority, and ties reconnect and permission
  handling to one engine. Normalize evidence while retaining real capability
  limits instead.
- **Standalone TTS seam or speech-side tool executor:** neither is selected.
  Separate pipeline stages do not independently justify interfaces. Shared
  host permission and backend behavior must not be duplicated in speech.
- **OpenAI-managed Responses delegation:** an available vendor mechanism,
  but application-owned client delegation fits existing backend/context
  authority. The selected comparison does not move brain-kit's agent loop
  into the voice service.

## Compatibility boundary

The future conversation interface is additive and separately registered;
neither `SpeechProvider` nor `AsrClient` changes meaning. Conversation lifecycle,
capability/configuration discovery, provenance, confirmed resolution and replay
events will need their own documented SDK/wire contract before implementation.
Keep legacy clients and rev-3 turn-correlation guarantees. Event/configuration
additions require a `CONTRACT:` commit, same-commit integration-contract update
and named minor changeset. A break needs its own prior maintainer ruling.
This documentation-only decision changes none of those published surfaces.

Implementation and release sequencing belong to [epic #54](https://github.com/schlessera/brain-kit/issues/54).
The completed capability record supplies #114's architecture input; final
interaction design and live-device proof remain independent requirements.

## The host contract — 2026-10-05

[#957](https://github.com/schlessera/brain-kit/issues/957) exports the seam as
`LiveConversationProvider` and implements the host side of this record; the
[integration contract](../integration-contract/wire.md#live-conversation-additive-957)
is the normative text. Three choices it made within this record's scope:

- **Commit is a client frame.** The client reviews the recognized text and
  sends `conversation_commit`; nothing else creates work. A provider's work
  request only binds a correlation handle to committed work.
- **One request at a time per conversation, each its own turn.** Host work
  never joins a running turn as a native follow-up, because a merged turn
  would give two requests one result. A busy session queues it, as it queues
  a typed message.
- **Cancelled work is not narrated.** The provider receives completed and
  failed results only; cancellation, withdrawal and a replaced epoch keep the
  host outcome and discard the narration. `returnWork` therefore has no
  `cancelled` or `denied` outcome.

Permission outcomes became host-authoritative for every client that asks
(`tool_resolution`), not only for conversations. No adapter ships; #958 and
#959 implement the two engines against this seam, and #961 still gates
activation on measured device and provider behavior.

## Shared task policy and hands-free admission — 2026-10-28

The [maintainer ruling on #3070](https://github.com/schlessera/brain-kit/issues/3070#issuecomment-6457436905)
supersedes the client-commit-only admission and separate narrower voice posture
for the live-conversation task path. Both selected speech services may propose
background work while dialogue continues. The host forms a task-specific
request from bounded, honestly labeled conversation context, creates new host
identities, binds the exact native handle before dispatch, and executes through
the same ordinary backend/session/principal policy as typed work. This is no
permission grant, authenticated transcript or captured-input ownership claim.
A provider request cannot attach itself by arrival to existing manual work.

Routine permitted work needs no Send or extra voice consent. Ordinary screen
cards remain required wherever typed work requires them; uncertain speech
cannot settle them. Curated and governed writes are allowed exactly where the
ordinary policy permits them. Protected resources, egress, budgets, cancellation,
writer checks, receipts and supported recovery remain binding. See the
[policy supersession](voice-permission.md#live-conversation-policy-supersession--2026-10-28).
Explicit legacy restricted-posture consumers keep their existing enforcement
or safe refusal. Missing provider input finality never becomes fabricated user
finality; #3064 must use honest unassigned recognition for continuity.

#3071 delivers the shared-policy execution portion. Automatic task admission,
new task/native identity binding and continuous Gemini capture remain #3070 and
#3064 work. The October 5 client-commit wire implementation remains in place
until those paths ship; this ruling does not describe them as implemented.


## Contextual work and recognition — 2026-10-28 (#3070)

The [maintainer ruling](https://github.com/schlessera/brain-kit/issues/3070#issuecomment-6457436905)
supersedes client-commit-only admission for negotiated contextual work. The host
may admit a new task from recent recognized/generated conversation context.
Recognition is uncertain evidence, never authenticated operator text or a grant.
The ordinary task backend interprets intent and applies its ordinary session and
principal policy, including screen cards. This applies to both first-party engines.

The existing provider seam negotiates contextual tasks with an optional capability
and opening option. Absent negotiation retains reviewed behavior. Each native
handle binds to a newly minted host task before dispatch, never to manual, running
or future work. Context is frozen and bounded; identity tombstones outlive receipt
eviction. Failed/ambiguous delivery is not replay permission. Replacement epochs
receive historical outcomes only and never replay work. Recovery rechecks the
registered owner after storage awaits, so concurrent resumes share one epoch
counter and use ordinary replacement. Native refusals terminate under their
exact binding without an executed turn, releasing pending slots while keeping
tombstones. A binding/refusal failure closes the epoch rather than borrowing work.

Gemini transcription has no captured-input identity. In contextual mode it is
unassigned from epoch start with unavailable timing and its actual finished signal
preserved only as evidence. Endpoints, output completion and drained playback do
not establish input ownership. GPT keeps actual provider session intervals and
explicit mismatched-ID rejection. Neither stream can settle a permission card.

Both adapters delegate to the host while dialogue continues. Gemini declares
host_task NON_BLOCKING and returns the exact call id with SILENT/WHEN_IDLE and
willContinue:false. GPT uses Live v1 client delegation, SpawnThinking instructions,
and exact delegation_id on bounded thinking/commentary appends. Acceptance and
playback remain distinct; neither a socket send nor an append acknowledgement
proves audible output. Source configuration and keyless fixtures do not qualify
a live account, microphone, interruption, or device.

Contextual recognition remains readable discussion, including after Leave; it
is not an unsent manual task draft. Only genuine reviewed-mode candidates
produce the unsent-fragment notice or move into composer review. Recent context
and retained review have independent finite bounds. Moving recognition is not
submission or resolution of work requested without an input association, so
that separate notice remains truthful.
Unknown-work notices stay with their originating chat or stable draft origin,
including retained-device versions, ordinary accepted composer sends,
retained-dialogue canonicalization and admitted-session adoption; reviewing text does
not resolve them or transfer them to another chat. Their volatile origin
metadata retains at most 128 entries and is cleared at principal/auth
boundaries. The public count projects the selected chat only, without adding
provider input, task admission or durable work state.
A known task's late session identity can bind its notice after Leave without
selecting a chat or authorizing work. Reviewed requests follow notice ownership
into retained aliases before acceptance; their first native binding remains
final even if history is unavailable or returns a canonical owner. A separate
bounded cache keeps the last 128 already-known contextual task identities
across Leave and later entries, without retaining their recognition/submitted
payloads. Only exact conversation/epoch/task/native/request identities can
acquire a late turn and session; unknown inactive receipts cannot introduce
an identity. Principal/auth boundaries and disposal clear this cache.
Ordinary sends transfer the exact accepted draft's origin before consumption
or rotation, regardless of current selection. Correlated owner-history reads
can return a canonical owner, while native-history reads retain their exact
requested session. Stale unsolicited pages cannot change selection or notice
ownership.

Source verification on October 28 used the installed OpenAI Live v1
`DelegationCreatedEvent`, `ThinkingAppendEvent`, `CommentaryAppendEvent` and
matching appended-event declarations, the official [delegation guide](https://developers.openai.com/api/docs/guides/live-delegation)
and [prompting guide](https://developers.openai.com/api/docs/guides/live-prompting),
and Google's [Live WebSocket reference](https://ai.google.dev/api/live) plus
installed `FunctionResponse`/scheduling declarations. Delegation is metadata,
not task text. The literal SpawnThinking instruction is prompt text, not an
invented client event. These sources establish API fields, not live behavior.

## Startup context bounds — 2026-10-30 (#3200)

Historical host outcomes reach a new provider session only as startup context,
so its size and order are part of whether a replacement epoch opens at all. GPT
Live documents at most 128 startup messages and 8,192 combined rendered tokens
([session guide](https://developers.openai.com/api/docs/guides/live-conversations),
[reference](https://developers.openai.com/api/reference/resources/live), installed
`openai` `SessionConfig.input`). It documents no tokenizer, local exact count,
setting or overflow error class, and the [token-counting endpoint](https://developers.openai.com/api/docs/guides/token-counting)
is a Responses network call. Character bounds from #3141 could exceed that cap.

Each adapter therefore applies one ceiling in exact serialized UTF-8 bytes to
the whole block, plus a ceiling on serialized result strings: Gemini 24,000 and
16,000, GPT 7,500 and 5,000. The GPT figures are estimated headroom, not a token
guarantee. A block the previous formatter already produced within both
ceilings is sent unchanged. Otherwise selection uses the byte ceilings alone,
deterministically and newest first, without the older character budget: it uses
the whole budget when nothing else shares it, keeps a request/state shell with
`resultOmitted` for a result that cannot fit whole, and marks dropped older
outcomes, so a rewritten block never blanks a joined result. No reselection or retry follows a provider
error, because no error class is documented to distinguish a size rejection.

Gemini documents ordered initial history ([Live reference](https://ai.google.dev/api/live)
`HistoryConfig.initialHistoryInClientContent`; installed `@google/genai`
declarations): the server processes `clientContent` until `turnComplete` without
a model call before realtime input, whose ordering against `clientContent` is
otherwise not deterministic ([capabilities](https://ai.google.dev/gemini-api/docs/live-api/capabilities)).
The adapter enables it only when context exists. Keyless loopback fixtures prove
the bytes and order sent, not provider acceptance or recall; those remain #961.
A later session-history envelope (#3178) shares the same ceilings by reserving
its actual bounded bytes rather than a fixed share.

## Continuous conversation and audible recovery — 2026-10-29

The [automatic-recovery ruling on #3053](https://github.com/schlessera/brain-kit/issues/3053#issuecomment-6483873750)
selects automatic audible recovery as the product direction, beyond the earlier
evaluation-only approval. The later **Latest continuous-conversation requirement
and report — 2026-10-29** amendment in [#3053](https://github.com/schlessera/brain-kit/issues/3053)
extends that direction: once explicitly entered, conversation keeps listening
and conversing on both Gemini Live and GPT-Live. Capture may remain off only
after manual Mute, manual Leave, or a drastic technical problem. Ordinary
speaking, interruption, silence, task activity, result arrival and recoverable
transitions must not require repeated Unmute/Resume.

This supersedes the blanket capture-off/explicit-Resume choices for ordinary
interruption, hide/background, disconnect and resync in the earlier interaction
proposal and October 5 review. It does not assert that the browser can capture
while suspended or a disconnected provider can receive audio. Temporary
unavailability must be reported honestly; when the same consented scope is
usable again, recoverable transitions should restore conversation without
another unmute. Never buffer and replay disconnected microphone audio as new
intent or replay host effects during recovery.

### Consent and genuine failure boundaries

Manual Mute remains authoritative across callbacks, timers, reconnects and new
epochs until explicit Unmute. Manual Leave ends the conversation; no recovery
path may restart it. Explicit Stop reply stops output and reconciles host work
as applicable; it is not a manual microphone mute or Leave. Automatic adoption
of the conversation's host task/session is routine activity, not renewed consent
or a reason to stop listening. An explicit selection of another conversation
must not silently transfer the microphone's scope or audio destination.

A genuine failure is a concrete unavailable or unsafe prerequisite: revoked or
denied microphone permission, an unavailable capture device, failed capture or
transport that cannot recover safely, lost authentication/authorized scope, an
unrecoverable capacity/correlation failure, or a changed service/audio
destination requiring a fresh disclosure and Start. Stop safely and explain
the actual prerequisite and recovery action. Visibility changes, a reconnect,
ordinary host work or uncertain output cancellation alone are not blanket
consent invalidation. Stale callbacks never establish scope or consent. No
silent provider/destination switch is authorized by continuity.

A browser-retained chat ID is not host identity evidence (#3176). Validate
it before opening live conversation. An absent chat is an unavailable scope,
not permission to create another or replay failed work. Explicit New conversation
uses the existing draft-preserving navigation; catalog/read failures must not be
misreported as absence. Ordinary history recovery still recognizes imported
backend history, while live task/profile admission requires a registered chat.

### Interruption and output recovery

Retain consented capture, applicable conversation context and the initiating
speech bytes. Cut all queued local playback immediately, suppress provider
output while the user speaks, then attempt audible recovery using a bounded
silence check. If that check times out, make output-muted status and an explicit
manual **output recovery** action clear; this timeout is not permission to mute
the microphone. Subsequent audible dialogue is the goal. Permanently muted
output and today's repeated Resume fallback were rejected as the product goal.

Occasional delayed audio from the interrupted answer is an accepted product
tradeoff, conditional on qualification. A silence boundary is a local playback
heuristic, never proof of remote cancellation, a completed answer, trustworthy
per-answer attribution or host terminal state. Generated, locally played and
unknown spoken portions remain distinct. The evaluation's 300 ms silence check
and three-second deadline are starting points requiring qualification, not
production guarantees; this ruling does not mandate exact-zero PCM as the
production silence detector.

Continuous capture does not authorize continuous execution. Preserve the
[shared typed/live policy](voice-permission.md#live-conversation-policy-supersession--2026-10-28),
screen grants, scoped refusal and acoustic-attribution guards, honest unassigned
recognition/manual review, question binding, host-owned identities and
serialization/cancellation. Do not dispatch a replacement mutating turn before
the original work is safely reconciled. An output cut or speech disconnect
cannot undo a completed effect, confirm a denial or settle an unknown outcome.
Pending tasks, questions and approvals must not themselves disable capture.

### Evidence and compatibility

[#3053](https://github.com/schlessera/brain-kit/issues/3053) owns implementation
and qualification: real browser capture/playback through adapter and host,
initiating-speech retention, subsequent audible dialogue, delayed tails/stalls,
silence/timeout, pending work/questions/permissions, task/session adoption,
capacity, visibility, reconnect/resync and manual-Mute/Leave negative controls.
Verify both providers independently; a Gemini report proves no GPT result.
Applicable provider/device and speaker/headphone checks remain with #961/#114;
keyless runtime evidence is not acoustic qualification. Neither the research
PR #3054 nor evaluation prototype #3056 is approved for merge by this decision.

The policy amendment itself changed no code or normative wire text. #3053's
implementation replaces the [client lifecycle contract](../integration-contract/wire.md#shipped-conversation-client-960)
in the same commit as the behavior. Replacing capture-off/Resume with retained
consent changes documented meaning: a pre-1.0 breaking minor under the recorded
October 29 ruling, with CONTRACT prefix/label, breaking label and a changeset
naming the break. Product direction and keyless proof supply no live acoustic
qualification, capability promotion, paid-call authorization or release commitment.

The concrete client separates consent, actual capture and local output recovery.
Visibility suspends local media while retaining a healthy provider epoch/context;
transport loss closes the unavailable epoch and restores only after same-scope
readiness and historical resync. Unavailable audio is dropped. Control-owner leases
keep React effect replay or same-commit remount from impersonating manual Mute.
Opening ownership follows explicit entry/Leave rather than the PCM callback
counter, so hiding cannot turn a valid replacement response into destructive
teardown. Disclosure compares the entry's effective profile and its current
metadata, not a later UI picker pin: task adoption remains routine, while
same-ID backend/model changes or removal require a fresh disclosure and Start.
Recognition review/context caches are bounded independently of the durable
text evidence described below. Incomplete review cannot become an automatic
draft/commit; archival capture continues in either task mode. Identity/replay ledgers keep their finite fail-closed boundaries;
forgetting an identity to extend a session would weaken correlation/replay guards.

The local output heuristic checks 300 ms without nonzero PCM after endpoint, with
a fixed three-second deadline. Digital zero and absent packets permit the check;
late nonzero output resets quiet evidence but never extends the deadline. This
avoids making exact-zero provider packets a prerequisite, while accepting delayed
old audio and possible fast-reply head loss. Neither a timer nor digital quiet
proves an answer ended. Timeout exposes output recovery without revoking capture.

Manual Send, a reviewed question answer and Discard close the current input
through that same endpoint transition before cancelling review timers. They do
not cancel the output recovery deadline. Discard retires its reviewed fragments
so a late final cannot restore discarded text or schedule a send. Mute also
closes input before cancelling review timers, retaining manual capture intent.

## Retained discussion — 2026-10-30 (#3177)

The maintainer requires the complete recognized/generated discussion to remain
visible when reopening its chat, on both Gemini Live and GPT Live, including
same-chat engine changes. This explicitly supersedes #3050's temporary client
presentation/no-durable-reload guarantee. Preserve exact uncertain evidence,
not authenticated quotes or inferred input/reply pairs; generated and played
remain independent. Draft editing/Discard controls the separate draft candidate.

Dialogue stays with its chat. Display pages, provider context and pending-write
memory have finite bounds; those are not permission to expire old dialogue or
routinely stop ongoing conversation at a small archive cap. Actual storage/quota
failure or actual pending-write pressure preserves the committed prefix and exposes the unsaved tail and cause-specific recovery
prerequisite. No general whole-chat deletion feature exists at this source;
#3180 records the [approved explicit local-deletion policy](chat-history-deletion.md),
including the native-preservation exception below; deletion runtime/UI is not built.

The existing operational catalog/write worker owns evidence and order metadata;
the existing root timeline projects it. Native provider transcripts stay intact
during ordinary live operation. The [2026-11-01 amendment](chat-history-deletion.md#native-preservation-amendment)
authorizes their local removal only through an authenticated owner's explicit
delete of its own chat; it does not permit live provider-prefix rewriting.
Reopening history is read-only and conveys no native replay, tool admission or
microphone consent. #3178 owns the separately authorized, bounded historical-data
projection into a new provider epoch, preserving the same-conversation/earlier-
epoch result guard. Rendering restored text proves no model receipt or recall.

This is a recorded pre-1.0 breaking retention/privacy meaning change with additive
negotiated fields, as specified in the integration contract. No paid qualification,
provider capability promotion or release commitment follows from this ruling.


The retained-discussion UI uses the existing closed transcript vocabulary and
reading scope. Unsaved recognized/generated segments have their own compact
qualifier, independent of restoration, original service and local playback.
Known host order never receives an ambiguous-order label. Paging preserves a
surviving canonical member key; it does not create another display authority.
Principal replacement clears volatile failure evidence as well as archive pages.

The fictional browser examples show [compact saved/unsaved evidence](../assets/durable-dialogue-3177/tail-light-320-1.png),
[200% text reflow](../assets/durable-dialogue-3177/tail-dark-320-2.png),
[readable unsaved details](../assets/durable-dialogue-3177/unsaved-details-light-1280-1.png),
and the [text-retention disclosure](../assets/durable-dialogue-3177/consent-retention-gpt-live.png).
They illustrate evidence states using scripted text, not live model output.


Backend range evidence establishes position only after exact reconciliation with
completed native text: start zero, contiguous offsets, final native length and
exact bytes. A failed final background append after Leave therefore keeps the
whole native answer and qualifies its original discussion position. It does not
assert lost voice text. An unclosed voice epoch is separately read as possibly
incomplete before reopening, including when recovery writes cannot commit.
Healthy completed joins require no caution marker.


A typed chat does not acquire a voice-loss warning merely because its session
exists. Legacy qualification needs retained evidence of a prior unjournaled
voice conversation; empty known-chat snapshots stay quiet. Runtime catalog opens
identify healthy active epochs with exact principal/owner/generation/epoch
checks, while restart reads still qualify a prior unclosed source. Failure
coverage takes precedence over that runtime liveness.

A first voice entry during a typed answer begins only the suffix position
witness: pre-owner text contributes its actual character offset, but no invented
archive copy. The complete native answer remains authoritative; missing prefix
position evidence may still qualify original discussion order. Numeric offsets
are retired with each result or backend turn and do not retain prior typed text.


Device takeover orders each native conversation's close before its next open,
including pending-open replacements. The journal drains that owner's observed
callbacks, not unrelated owners, before writing the terminal marker. Close
failure propagates to the waiting open; genuine interrupted/failing coverage is
not suppressed. Other exact healthy live native IDs use the existing catalog
liveness evidence at the write-worker boundary as well as on reads. A same-ID
open cannot use that exemption to bypass a missing close.

Concurrent opens for distinct native IDs of the same chat must also see earlier
pending writer submissions. Their exact committed identities, including the
original engine and generation, prove current liveness without waiting for a
worker acknowledgement. Pre-existing unclosed epochs and same-ID no-close
reopens stay conservative. Reservations retire on settlement and cannot be
revived after an exact close. Canonical adoption keeps sibling live scope
references aligned without clearing genuine failure coverage.

Pending provisional rows remain live after adoption, including adoption before
an open acknowledgement. Classification follows their committed canonical
identity, not the owner's former unbound state. New provisional admissions
still validate that state in their own transaction; no admission rule changes.

Provider diagnostics can contain private content unrelated to the readable
conversation. The client therefore derives close notices from local reason
classes and storage notices from known scoped error codes, never remote message
text. Storage copy describes a failed journal write without inferring loss of a
native answer. Bounded review rollover does not revoke continuous capture;
actual write/unsaved-buffer failure remains a separate visible failure boundary.


## New live epochs receive existing chat text — 2026-10-31 (#3178)

The separately authorized historical-data envelope consumes #3177's canonical
journal and backend-owned native text. It does not widen native resync identity
fences. Opening reads a bounded authorized snapshot and freezes it once for the
native session; read failures stop startup. Typed discussion, uncertain voice
evidence and exact completed facts remain separate data sources. Internal task
wrappers cannot stand in for prior authenticated dialogue. No history read or
seed dispatches work, replays a native response or grants permission.

The [startup selection contract](../integration-contract/package-api.md#existing-chat-live-context-3178)
records dynamic actual-byte allocation, whole-item omissions and honest source
coverage. The additive wire field reports actual bounded selection independently
of restored UI text. Start disclosure covers prior-chat text transfer to either
selected voice service, including engine changes. Captured provider input proves
transport assembly only; #3131/#961 retain semantic/acoustic/device qualification.

The [parent-directed Start correction](https://github.com/schlessera/brain-kit/issues/3178#issuecomment-6536350935)
uses known provider metadata in hello, not a prepare/grant resource. Enter must not
open a provider or transfer chat context before Start. Only an exact disclosed
profile echo admits startup; legacy undisclosed starts now refuse as an explicit
pre-1.0 breaking privacy correction. Prior-text policy is disclosed before Start;
actual selected coverage follows the authorized read. Scope-identical same-entry
recovery preserves that explicit consent separately from microphone intent.


Unwitnessed native prefixes use a slot before journal evidence; an absent request
record is not an authenticated before-owner timestamp, especially with partial
storage coverage. Unknown runs keep native order and gap qualification, while
exact assistant ranges retain their actual positions. If bounded selection drops
text with ambiguous cross-stream recency, `tailOmitted` is conservative and the UI
says the newest context may be missing. Exact later native witnesses can rule out
an older voice tail as a possible newest omission.

Live user text requires a positive source row joined by exact turn identity, or
an ordinal with equal full-native/source duplicate counts when either turn ID is
unavailable. Source reads query only the bounded candidate identities through
existing indexes. Missing legacy/imported or host-prompt provenance replaces the
whole user item in place with a `source_unavailable` gap and partial coverage;
it neither authenticates typed dialogue nor blocks the rest of the chat. Native
assistant text remains historical assistant data. Missing or evicted contextual
receipts cannot classify a user. Actual source read errors and contradictory
positive source/retained receipt identities refuse startup before provider open.

## Choosing the service in Settings — 2026-11-08 (#3616)

A host may register both adapters, so the brain's owner chooses the default
live service in Settings › Voice instead of at host registration. The
maintainer's rulings on #3616 bind it:

- **L1.** The Start screen offers a one-time **Change** when two or more
  services are usable. It applies to that conversation only and is never saved.
- **L2.** A saved default the host no longer registers requires an explicit
  pick at Start. The host default is never substituted, even with a notice;
  the saved value stays until it is changed in Settings.
- **L3.** The shared pane is named **Voice**; the live service is a group
  beside Dictation, with its own route and revision.
- **R1.** A client that reads only `conversationProfile` sees live conversation
  as unavailable on a multi-service host with nothing effective. There is no
  deterministic legacy fallback, which would contradict L2.

The default is brain-wide and server-side, and it takes effect at the next
explicit Start. A save never retargets a running conversation, and a reconnect
keeps the service the conversation opened with: the destination a user agreed
to is the one their audio and history reach. "Usable" means registered at boot,
with no credential probing, so discovery never costs a provider call and a key
that fails later is an ordinary provider error that selects nothing else.
Writing has its own owner-only guard rather than inheriting the Models route's:
the owner's human session or the ambient human, never a delegated principal.
The [wire](../integration-contract/wire.md#live-service-selection-additive-3616)
and [HTTP](../http-api.md#live-conversation-service-default) contracts give
the exact shapes.
