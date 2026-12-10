# Integration contract — Wire protocol

Authoritative component of the [integration contract](../integration-contract.md).
Its [shared scope and versioning policy](../integration-contract.md) apply to every section below.

<a id="retained-turn-journal-additive-1652"></a>

### Retained turn journal (additive, #1652)

`turn_journal` carries `{ type, sessionId, turnId, journal: TurnJournalSummary }`.
The session and host-minted turn are required. It updates that turn's single
collapsed receipt without opening an assistant message, changing run state or
stealing focus. Receipts may arrive after `result`; unknown frames remain
ignorable by older clients. Replayed assistant history may carry the same
optional `journal` field; missing legacy observations mean unrecorded, never
zero changes or zero cost.

Summary states are `recording`, `complete`, `partial`, `expired`, `unknown` and
`unrecorded`. Counts, effective Activity cost, estimate status, actual profile,
actor, model and policy hash are nullable observed facts. `sharedAttribution`
states that overlapping writable windows share observations. `observedAt`
names the retained window observation, not a guessed receipt time.
The type is defined by (`TurnJournalSummary`,
`packages/ui-sdk/src/turn-journal.ts`); validation uses
(`turnJournalSummarySchema`, `packages/ui-sdk/src/schemas-definitions.ts`).
`actor` additionally accepts `user` for a server-recorded history operation.
Optional `kind` is `turn` or `revert`; a revert may name its original
`sourceTurnId`. These facts do not create an assistant message or an inference
usage record. The REST operation receipt uses the same synthetic journal for
Undo; it does not revive the original turn.
The optional budget and scope receipts below supply enforced inference facts.
Missing facts remain unknown; neither receipt implies network enforcement.

**Configuration coverage (additive, #1846).** The optional
`configurationCoverage` is `incomplete` when the retained configuration-input
inventory is nonempty, regardless of journal state; it is `complete` only for
a complete observation with an empty inventory. Empty recording, partial or
expired observations report `unknown`. An absent turn omits the field. Ordinary
missing retained versions and capacity errors do not independently make
configuration identification incomplete. Expiration retains the inventory and
its coverage evidence. The existing summary frame/history/HTTP responses carry
this field without eager detail requests or changed-path accounting changes.
Older summaries may omit it; clients may use detailed configuration inventory
entries after expansion, and must never treat omission as complete coverage.

**Kept files (additive, #3255).** The optional `keptFiles` counts the distinct
paths whose change the journal retained for review: content, steering, policy
and workspace changes. A path counts when any of its observed changes has
neither version metadata-only (the index family, by flag or by path) nor
ignored, and is not an `other` entry; the client's grouping of the expanded
details uses the same rule. `changedFiles` keeps its meaning: every distinct
observed path, index, ignored and `other` entries included. A partial journal
reports the paths observed so far, a lower bound, and an empty partial reports
`null`. Expiration retains a known count with the other summary counts. A
summary retained before this field, or sent by an older server, omits it or
reports `null`: the count is unknown, never zero, and a client names the
`changedFiles` figure as recorded entries rather than files. The count is
(`const KEPT_CHANGE`, `packages/ui-server/src/brain/turn-journal.ts`).

**Configuration coverage set (additive, #3257).** Untraced configuration inputs
are a property of the brain's configuration, so the host stores each distinct
set once and a turn references it. The optional `configurationCoverageSet` is
that set's identity: the lowercase hex SHA-256 of the sorted, de-duplicated
path list as JSON. It is present only when the turn's set is nonempty, so equal
values are equal sets, and a client compares a turn with the brain's current
set ([`GET /api/journal/configuration-coverage`](http.md#brain-wide-configuration-coverage-additive-3257))
without fetching details. `complete` now also requires that the turn recorded a
set: a turn journaled before #3257 with an empty inventory cannot show that it
took one, and reads `unknown`. A nonempty legacy inventory still reads
`incomplete`, and details still name every path with
`configuration_inputs_not_fully_identified`.

`journal_capacity` and `journal_unavailable` are additive host failure classes.
A failed initial observation refuses the worker; a mid-turn journal stop ends
as an error with its named partial-work receipt, rather than being relabeled
as a timeout. A user cancellation or host timeout that already won keeps its
existing terminal precedence. No automatic retry or revert is implied.

### Outward admission receipts (additive, #1664)

Backend activity adds `outward_action` with the existing retained governance
payload, plus `outward_classification` for the exact `toolUseId`, visible
classification and admission decision (`allow`, `deny` or `refused`). An
`opaque` classification marks unknown/config-sourced segments. These are
observations, not network grants; no proxy enforcement or external completion
is implied. Older observers may ignore the additions.

The existing journal details response may add `outwardActions` and
`outwardActionsTruncated`. Each row gives the retained event id/time, tool,
action, known target or null, admission decision, remote-history-rewrite flag
and `revertible: false`. Approved and declined/refused attempts stay distinct.
Restoring local files cannot undo an external effect. The endpoint returns at
most 1,000 rows, explicitly marks truncation, and leaves the complete retained
governance event query available. No permission/card or protocol revision is
added.

### Google action receipts (additive, #4211)

Journal details remain an HTTP read; there is no new WebSocket frame or
protocol revision. `JournalOutwardAction.action` additionally accepts
`google_write`, with `google: { callId, operation, effect: "irreversible" }`.
Existing outward rows retain their shape. These are admission receipts;
restoring files cannot undo an external effect.

Optional `googleActions: JournalGoogleAction[]` contains only reversible
Google receipts: `id`, `at`, `callId`, `tool`, `operation`,
`effect: "reversible"`, nullable `target`, `tainted`,
`decision: "allowed" | "approved" | "declined" | "refused"`,
`admission: "policy" | "remembered_approval" | "session_allowance" | null`,
`revertible: false` and `undoAvailable: false`. `allowed` requires an admission
source; every other decision has null admission. No completion or usable undo
is implied. The list is bounded to 1,000 rows with a separate
`googleActionsTruncated` sentinel; complete receipts remain in governance.
Reads and `google_call` audits are not projected into this list. Mail bodies,
snapshots and serialized messages never belong in governance receipts.

### Hosted external compute (additive, 0.45.0, #3108)

A hosted external compute job is its own Activity root run, run id
`compute:<job id>`, with the new span origin `compute`: kind `tool`, name
`compute_job`, `jobName` the instance id, the conversation's `sessionId` and
`principalId`, and attributes linking it to the turn
(`brain.compute.turn`) and tool call (`brain.compute.tool_use`), with the
lease, estimate and source hash. It records each state it is seen in as a
`compute_state` event and ends `success`, `error`, `cancelled` or `timeout`
with the cleanup fact in `brain.compute.cleanup`; `usage.costUsd` is set only
for a complete provider cost. A job whose outcome is `uncertain` stays open
with `brain.compute.stuck: true`. `ActivitySpanOrigin` and the span schema
accept `compute`. A host sends a compute run, in snapshots and deltas, only to
a connection whose `client_hello` declared `capabilities.activityCompute`
(`ACTIVITY_COMPUTE_CAPABILITY`), which the shipped client does; an older
client never receives one. HTTP Activity reads follow the same rule: `GET
/api/activity/runs` lists compute runs, live and historical, only when the
request declares `?activityCompute=1`, and `GET /api/activity/runs/:runId`
for a `compute:` run without it answers `404` as an unknown run. The shipped
client declares it on both.

The outward `action` vocabulary gains `compute_run` (a run's approval
decision, its target the instance id), in governance events and in the
journal's `outwardActions` rows (`JournalOutwardAction.action`). The `taint`
source vocabulary gains `compute_output`, recorded when a collect returns a
remote machine's output. Older observers may ignore both.

### Completed inference usage and budgets (additive, #1669)

`usage` carries `{ type, turnId, sessionId?, usage: TurnUsage, observedAt,
budget?: TurnBudgetReceipt }`. The host stamps the turn and timestamp after a
trusted adapter's completed response. Counts are cumulative for this turn,
including input, output, cache reads and cache creation; clients replace the
previous observation rather than adding it. The frame never opens a message,
reopens run state or moves focus. Older clients may ignore it. The same optional
`budget` is retained on `TurnJournalSummary` and replayed with the existing
single below-turn disclosure. The additive types and validation are
(`ServerUsage`, `packages/ui-sdk/src/protocol.ts`) and
(`serverUsageSchema`, `packages/ui-sdk/src/schemas-definitions.ts`).

Budget list-price inference cost is separate from the journal's billing-aware
`costUsd`. Unpriced totals remain null; known lower bounds, estimated rates,
legacy Activity attribution and observation time are explicit. The receipt
states enforced turn/conversation/UTC-day warn and stop limits, token fallback,
and the server's UTC reset. Built-in inference is covered; provider/tool spend
is unmetered until a relay actually records it. Scope facts share the same journal when their monitor supplies receipts; network
facts remain unknown until enforcement supplies them.

**Relayed CLI providers (0.44.0, #1673, ruled on the issue).** `coverage` is a
`TurnBudgetCoverage`. New receipts carry `"Built-in inference and relayed brain
CLI providers; other provider and tool spend is not metered"`; a receipt stored
before 0.44.0 keeps `"Built-in inference only; provider and tool spend is not
metered"`, and the schema accepts both. A client that validated the earlier
literal must accept the new value. Each `scopes` entry now also counts the
`brain` CLI's requests through the host provider relay: a priced request adds
its list price to `costUsd`, reported tokens add to `tokens`, an unpriced
request with reported tokens counts toward the token stop, and a request
without reported usage adds to `unknownRuns` and never blocks by itself. The
top-level `listPriceCostUsd` and `tokens` stay the agent's own completed
inference. Nothing is reserved: requests already in flight when a scope
becomes blocked complete and are counted, so a scope can end above its stop.

**Apify liability (0.45.0, #3307).** On a host that wires its Apify ledger
into the turn budgets, every scope also counts the Apify liability that ledger
holds once, in USD: the turn's runs, the conversation's, and this brain's UTC
day, where an unsettled run stays on every later day until it settles. It is
known spend, so it adds to `costUsd` (which is then never null) and is
reported again, already included, in the optional `apifyUsd`; it never adds
tokens. Such a receipt's `coverage` is `"Built-in inference, relayed brain CLI
providers and Apify runs this host admitted; other provider and tool spend is
not metered"`. When that ledger cannot be read, inference keeps its own
behaviour, `apifyUsd` is absent and `coverage` is `"Built-in inference and
relayed brain CLI providers; Apify accounting is unavailable, so Apify spend
is not counted; other provider and tool spend is not metered"`; the missing
spend is unknown, not zero. A host without an Apify ledger keeps the earlier
value and never sends `apifyUsd`. A client that validated the earlier
literals must accept both new values. `listPriceCostUsd` and `tokens` stay
the agent's own completed inference.

A turn refused because its safety record could not be written ends with the
additive error code `SAFETY_RECORDING_UNAVAILABLE` (#3810, #3812) and the
additive failure classes `safety_recording_unavailable` (a one-turn failure
before delivery; retry) and `safety_recording_paused` (the brain-wide recorder
is failed and even the turn's restricted start could not commit; the host
recovers it by itself). Two more classes name spent room that no retry or
recovery frees: `safety_recording_chat_full` (this chat has no room left;
start a new chat) and `safety_recording_brain_full` (the server has no room
left; a new chat does not help). Nothing reached the model in any of these
cases. A client says so instead of reporting a refusal by the brain.

`budget_exceeded` and `budget_unavailable` are additive host failure classes.
The former names a turn/session/day `budgetScope`; a day stop carries
`resetsAt`. Neither automatically retries. A conversation block offers the
existing reviewed new-conversation handoff; its destination still shares the
day balance. Failed accounting stops truthfully rather than pretending a guard
was available. Partial work and journal evidence remain intact. Host stops
outrank the runtime cancellation they caused; earlier user cancellation or
host timeout keeps its precedence. Warning arrivals stay visual in voice
posture and confer no authority.

<a id="turn-scope-additive-1670"></a>

### Turn scope decisions (additive, #1670, 0.42.0)

The optional `journal.scope: TurnScopeSummary` uses the existing turn journal
frame, authenticated history and HTTP journal summary. Its facts are
`policySource`, `limits` (`files_changed`, `minutes`, `tool_calls`, `turn_bytes`),
`hardTimeoutMs`, `calls`, `minutes`, nullable `changedPaths`/`observedBytes`,
`coverage` (`observed_versions` or `partial`), `observedAt` and `receipts`.
The byte count sums captured changed hashed regular-file versions. Ignored
regular files have no content hash and contribute their largest observed after-size
once per turn per path, rather than their full size on every observation (#2027).
Receipt-covered checkout paths likewise contribute their largest observed
after-size once per path, without retaining file content. Each in-brain checkout
also has a fixed 16 MiB content ceiling, checked during observation independently
of the turn byte policy. Exceeding it produces a Stop-only `turn_bytes` scope
receipt whose reason identifies the checkout ceiling and whose count is that
checkout's current content size.
This corrects repeated metadata observations inflating the existing observed-write
counter. Before #4302 the root disposable index and staying publication
copies counted their largest observed after-size, with metadata-only history.
New observations omit that family from rows, changed paths and retained turn
bytes. Instead optional `indexBytes`/`indexLimitBytes` report its independent
observation-time size cap (4 GiB initially). A cap receipt uses the existing
`turn_bytes` dimension with optional `result: "index_capacity"`; there is no
new enum value. Its one-time finite doubling changes only the index ceiling;
an independent pending content pause remains binding. Unknown size permits no grant. Optional receipt `measurement: "unknown"` identifies an unreadable index; required numeric `count` and `overshoot` then contain zero compatibility placeholders, not observed values. Clients display unknown and offer no Continue grant. Older schemas keep parsing the optional field. The byte counter does not
claim to capture writes overwritten between observations. Missing snapshots
remain unknown. Shared windows may include other writers. No autonomous Queue
counter or budget usage field changes.

Each receipt carries `eventId`, `dimension`, measured `count`, active `cap`,
`overshoot`, optional exact `newCap`, `observedAt`, confirmed `frozen`, `state`
(`paused`, `continued`, `stopped`, `voice_stopped`, `ended_before_answer`),
and optional `submissionId`/`reason`. A floor's count is free bytes, its cap
is max(5% of filesystem capacity, 2 GiB), and its overshoot is the deficit.
`newCap` exists only for the first finite grant of an interactive dimension;
no floor/explicit restricted-voice grant exists. Other dimensions keep their own one-grant allowance.
A fresh Continue check cannot bypass a floor crossed during another pause;
the newest floor event leaves one Stop-only card and retains the earlier cap facts.
Independent hard time, resource and storage limits remain effective.

A client sends `scope_decision` with required `sessionId`, `turnId`, `eventId`,
`submissionId` and `action` (`continue`, `stop`, `readback`). Current authenticated
approval authority and the exact session/turn/event binding are checked before
any effect. An exact submission replay has one effect. Another submission
receives `answered_elsewhere`; an interrupted/ended event cannot be revived.
The host replies `scope_decision_receipt` with the same identities, `state`
(`accepted`, `pending`, `answered_elsewhere`, `ended_before_answer`, `refused`,
`failed`) and optional `reason`, and resends authoritative scoped journal facts
on recognized decisions/readback. Receipt frames do not reopen a turn or change
its run state. Lost receipts require manual status/readback; reconnection never
automatically continues a paused worker. Escape grants and stops nothing.

The existing ask-user card displays this host operation without a free-text
answer or model-tool grant. Arrival preserves composer focus; activating an
answer moves focus to its receipt only while that chat is still active. Limits
and retained scope facts share the existing under-turn Disclosure, with upfront
limits in the chat policy panel's This chat section (moved from the model
picker by #5097). Explicit legacy restricted-voice work
stops with a short written/spoken explanation; Pi rejects that explicit posture.
Live-conversation host work uses ordinary interactive scope decisions (#3071).
Older clients may ignore the additive facts and decision frames; independent
host deadlines and the 30-minute disconnected pause lifetime still terminate work.

<a id="revision-negotiation"></a>

### Revision negotiation

The client/server wire protocol, published as
`@schlessera/brain-ui-sdk/protocol`, is a **machine compatibility contract now**,
distinct from the experimental extension interfaces. Its frames, validation
policies and documented behavior follow this document's versioning rules:

- Additive changes ship in minors.
- Before 1.0, a break ships in a minor only after a maintainer ruling recorded
  before implementation, with the `breaking` label and a changeset naming it.
- From 1.0, a break requires a major.

Every contract change needs `CONTRACT:` and a same-commit contract update.
This classification does not freeze the experimental seams or schedule 1.0.
See the [wire-protocol decision](../decisions/contract-versioning.md#wire-protocol-classification--2026-09-28).

Revision negotiation determines which rules apply to a connection; incrementing
the revision does not waive compatibility guarantees or semantic versioning.
The legacy tolerance and validation policies below remain binding.

`PROTOCOL_REV` is **5**. A client announces what it speaks with a `client_hello`
as its first frame; a host that does not understand the frame ignores it, and a
client that never sends one is treated as rev 2.

That handshake is what makes a field enforceable without a flag day. A host
applies rev-3 rules only to connections that declared rev 3:

- **rev 2** — parallel sessions, host-minted `turnId`, `server_hello`.
- **rev 3** — `client_hello`, and `turnId` echoed on every interactive reply.
  A client declaring 3 MUST echo; a reply without one is refused, because it
  cannot be correlated to the turn that raised the request. Clients that
  declare nothing keep the rev-2 tolerance indefinitely.
- **rev 4** — `message_blocks` and the `blocks` field on history messages
  (additive, see below). Nothing is required of a client; one that does not
  know the frame drops it and renders the markdown it already has.
- **rev 5** — ask-answer receipts and liveness probes (see "Interactive answer
  receipts" below). This is the one rule that does **not** follow the declared
  revision: a host that advertises `askReceipts` refuses every ask answer
  without a `submissionId`, whatever the client declared (pre-1.0 break,
  #910). Nothing else changes for a client that declares an older revision.

A host must never REQUIRE `client_hello`, and must not refuse a client
declaring a revision it does not recognise — it holds it to the newest rules it
knows.

<a id="server--client-frames"></a>

### Server → client frames

Both directions are now schema-validated at the boundary
(`@schlessera/brain-ui-sdk/schemas`). The receiving policies differ on purpose:

- A **server** rejecting a client frame answers with an `error` frame and
  counts the drop. Inbound validation is a trust boundary.
- A **client** rejecting a server frame DROPS it and reports it, never throws.
  The protocol is additive, so a client that hard-failed an unrecognised frame
  would turn every additive server change into a breaking one for older
  clients. Unknown object keys are preserved in both directions, except the new strict
  durable-inbox client commands described below. Existing frames retain their
  validation policy.

A third-party client may rely on that: adding a frame type, or an optional
field to an existing one, is not a breaking change. `BrainUiClient`
(`@schlessera/brain-ui-sdk/client`) implements this policy and is the supported
way to speak the protocol without reimplementing it.

<a id="measured-conversation-state-room-additive-1679"></a>

### Measured conversation state room (additive, #1679)

`result` and the first replacing `session_history` frame may carry
`stateRoom: { usedBytes, allowanceBytes, observedAt }`. Bytes are nonnegative
safe integers, the allowance is positive, and `observedAt` is a nonnegative
Unix-millisecond timestamp within JavaScript's Date range. Missing or malformed
observations mean unknown; they do not discard the surrounding frame or invent
a number. Appended history chunks omit the observation.
A delayed replacing history frame with no observation or an older one does not
erase a newer live result's measurement. A client with no such live evidence
keeps the ordinary unknown behavior.

The backend supplies one actual admission observation for a resumed ordinary
conversation. Claude counts the page-rounded settings, memory and resumed
transcripts it actually copied into the admitted private state mount. Pi counts
the UTF-8 initialization payload plus the existing growth reserve against its
existing 16 MiB session-payload bound. This is not free host memory or shared
ledger availability, and neither backend's capacity or refusal changes.

The same fact drives the agent's 75% warning, the result, the latest history
observation and the quiet `state_room_warning` governance event. Repeated turns
retain the first quiet warning for that session, backend and allowance while
history keeps the latest measurement. Intrinsic size refusals take precedence;
shared-budget busy supplies no replacement measurement.

The provider roster may include backend metadata
`stateRoomAllowance: { bytes, observedAt }`, timestamped by the host. This
invalidates a known older allowance/dismissal until a fresh observation arrives;
it is metadata, not a boolean capability or a new grant. Older clients ignore
both optional additions. The protocol revision remains 5.

<a id="durable-queue-and-actions-additive"></a>

### Durable Queue and Actions (additive)

The SDK defines the durable inbox wire shapes separately from Activity's
notification acknowledgement inbox. A host advertises optional
`server_hello.capabilities.inbox: true` only when durable subscriptions are
implemented. Missing/false means unsupported. Clients explicitly opt in with
`inbox_subscribe { view: "queue" | "actions", threadId? }`; the matching
`inbox_unsubscribe` ends that view/filter subscription. No `client_hello` or
new capability declaration is required for existing chat/Activity flow.
`createApp()` implements this stream on its existing authenticated WebSocket.
A `WsHost` without an attached inbox omits the capability and answers subscribe/
unsubscribe with `INBOX_UNAVAILABLE`; ordinary chat and Activity negotiation
keep their existing behavior.

`inbox_snapshot` contains the view/filter, `threads`, `items`, per-thread
`highWaterSeq`, global `cursor`, and optional `append` for chunk continuation.
The server-frame parser preserves every own scalar `highWaterSeq` entry,
including identifiers named `__proto__` or `constructor`, as data properties
without replacing the map's prototype. Values follow the existing snapshot
validator: Inbox requires nonnegative safe integers; Activity requires finite
numbers. Invalid values fail the frame even under a prototype-named key.
`inbox_delta` contains its view and one `InboxChange`. Changes carry an explicit
`threadId`, global `changeId` and per-thread `seq`; `upsert_thread` carries the
thread, `upsert_item` carries `itemId` and the item, `remove_item` carries
`itemId`, and `remove_thread` needs no joined row. Clients discard deltas
before a snapshot and at/below that thread's high-water mark; reconnect
starts a fresh snapshot. The server captures rows, high waters and cursor in
one read transaction. Every subscription owns that boundary; a later subscriber
cannot advance the shared change scan past deltas owed to an earlier subscriber.
A 100 ms poll while subscribed discovers writes from other database connections.
Each pump scans at most five batches of 200 changes; later ticks continue the
backlog. Overlapping subscriptions on one socket receive each delta once per view.

Snapshots include all live threads and that view's items. A `threadId` filter
restricts threads, items and high waters to a currently existing thread; a
missing/deleted thread yields `INBOX_SCOPE_NOT_FOUND` rather than a global
subscription. Thread updates and tombstones reach both views; item upserts
reach their own view. Item tombstones carry scope without joining a deleted row.
An item's optional `runId` is display correlation, never a client-selected
access filter. Strict subscription schemas refuse injected run/authority fields.

Snapshot chunks and deltas preserve complete records within 512,000 UTF-8
bytes, including their envelope. The first chunk replaces a projection; subsequent
`append: true` chunks merge rows and high-water entries at the same cursor.
The high-water map is itself chunked. All chunks precede that subscription's
deltas. Clients merge high-water entries from every continuation. A single
record exceeding the limit produces `INBOX_FRAME_TOO_LARGE` and closes the
connection with code 1009; the server preflights every snapshot chunk before
sending its first frame. It never clips a field or silently omits a row.
A connection permits 64 distinct view/filter subscriptions; further scopes
receive `INBOX_SUBSCRIPTION_LIMIT`. Repeating a scope sends a fresh snapshot.

Subscriptions bind to the server-owned authorization context, using the
existing single-owner principal model. Delivery and idle polling recheck the
durable principal for revocation/expiry; unusable principals receive no further
operational records and close with 1008. Explicit revocation, socket close,
unsubscribe and application close release subscriptions and authorization
leases. With no subscribers the inbox poller stops. A dropped/throwing transport
ends the connection (1011), allowing recovery through a fresh snapshot;
queued backpressure remains a valid delivery.

Threads carry immutable server-assigned `trustClass` (`trusted`/`untrusted`),
`source` (`share`/`cli`), `status` (`open`/`closed`), the derived `stateMd`
projection (4 KB UTF-8 maximum), stakes (0–3), optional deadline, and creation/
last-seen times. Item metadata carries identity, thread, dedup key, creation/
update/expiry times, version, optional wait time and Activity run ID. All times
are UTC epoch milliseconds. Queue items (`triage`, `execute`,
`cleanup_pending`) carry attempt/lease/block metadata and use only
`scheduled | ready | claimed | done | blocked | failed | superseded | expired | dropped`.
Actions (`approve`, `choose`, `fyi`) carry title/detail and stored options,
and use only `pending | snoozed | resolved | dismissed | expired | dropped`.
FYIs carry no options. The store owns guarded transitions, and the concrete
server engine composes checkpoint/Action/block and final resolution/follow-up
transactions without an inference call.

Each option carries a closed `ResolutionEffect`:

| Kind | Payload | Availability |
| --- | --- | --- |
| `enqueue` | `payload { instruction, operation? { toolName, input, targetPath } }` | v1 |
| `cancel_blocked` | No additional fields | v1 |
| `snooze` | No additional fields; timing is server-derived | v1 |
| `dismiss` | Optional `reason` | v1 |
| `hygiene` | Finding/fingerprint-bound operation and optional confirmed input/preview; see [human review](package-api.md#human-started-hygiene-review-additive-1027) | v1, human coordinator only |
| `write_policy` | `policy { slug, content }` | Deferred v2 data only |
| `open_session` | `seed { prompt }` | Deferred v2 data only |

`V1ResolutionEffect` and `v1ResolutionEffectSchema` exclude both deferred
kinds. `resolutionEffectSchema` describes all seven kinds as data; it is not
an execution validator. `inboxOperationSchema`, `inboxWorkPayloadSchema`,
`inboxOptionSchema` and effect schemas reject unknown fields, including trust,
profile, principal and tool-policy injections. Arbitrary tool input is inert
JSON and also rejects nested authority fields. `targetPath` must be a canonical
brain-relative path. `validateResolutionEffect(value, allowedOperations)`
validates v1 data and binds any requested operation to one exact server-owned
tool/input/target tuple, independent of JSON object key order. The server must
revalidate current principal/thread authority at creation and application;
this helper neither grants permission nor proves filesystem/egress containment.
An instruction without an operation remains inside the restricted envelope.

Clients send `inbox_resolve { itemId, optionId, reason?, input? }` to select a stored
option, or `inbox_snooze { itemId }` to request deterministic snooze. They cannot
submit effects, scheduling overrides or authority. Reasons are optional
`dont_ask_again | wrong_call | need_more_info | no_longer_relevant` feedback,
never standing grants. These four new client frame schemas are strict,
including subscribe/unsubscribe. New server projections preserve unknown keys
recursively for additive display compatibility; applying any displayed effect
requires the strict v1 validator again. The actual client/server parsers cover
all new frame kinds. `createApp()` now handles both decision frames on its
authenticated WebSocket. It checks durable principal usability and raw stored
v1 effects, and revalidates the current server-owned exact-operation envelope.
Absent engine authority is an empty envelope, so operation-bearing approval
fails closed. Refusal uses the existing error envelope with
`INBOX_DECISION_REFUSED`; a host lacking a decision handler returns
`INBOX_UNAVAILABLE`. Committed changes use the existing subscribed deltas.

Final resolution is write-once per Action. Only enqueue creates one follow-up
identified by Action/option; cancel/dismiss supersede blocked work and create
no executable item. Matching replay returns the existing result; a different
option or feedback cannot replace it. Snooze remains nonterminal, creates no
resolution or model call, and preserves Action/blocked-work retention through
resurface. Low stakes use 08:00 next weekday; higher stakes use bounded
one-to-eight-hour backoff. Times remain UTC, using the configured inbox budget
timezone or UTC by default. Dismissal is valid without a reason.

The default cap is 60 pending/snoozed decisions, excluding non-evictable FYIs.
Lowest-priority eviction includes the incoming candidate and atomically
supersedes its blocked work, emits one FYI/suppression and journals staging
compensation. Expiry, bounded retries and compensation are deterministic
maintenance. Filesystem removal occurs after commit and is idempotent across
restart. See [the Action engine](../inbox-actions.md) for lifecycle details.
This behavior enables no unattended dispatcher, policy formation or session
creation; the full-v1 containment and system-proof gate remains required.

<a id="action-notices-additive-683"></a>

### Action notices (additive, #683)

Durable waiting decisions reach their recipients under the
[Action notification decision](../decisions/action-notifications.md); the
[inbox notifications guide](../inbox-notifications.md) describes the runtime.

- **Push payload.** Web push for Actions uses the existing generic payload
  `{ title, body, tag, url }`: `title` is `"N actions waiting"` (`"1 action
  waiting"`), `body` is `"Open Actions to decide."`, `tag` is
  `"brain-actions"` and `url` is `"/#/activity"`, the Actions destination. No
  thread content, option or credential is included. The SDK push handlers
  display it unchanged; a notice grants no authority and resolves nothing.
- **Registration input.** `POST /api/push/subscribe` accepts an optional
  `timeZone` string. The server validates it against its own zone database
  and stores the canonical name for that device; an unusable value is stored
  as missing and never fails the subscription. Omission keeps the device's
  last reported zone.
  `GET /api/push/subscriptions` adds `timeZone: string | null` to each summary.
  The SDK `registerPushHandlers` renewal now sends the worker's zone.
- **Client context.** A client context is the authenticated principal plus
  an optional client identifier (`[A-Za-z0-9_-]{1,64}`) the browser persists,
  because one principal can serve several browsers. It keys the reported
  zone, digest coverage and dismissal; it grants nothing. Omitted, the
  context is principal-wide.
- **Zone refresh.** The internal `POST /api/push/zone`
  `{ timeZone, endpoint?, clientId? }` refreshes that client context's zone
  and, only when the caller owns it, that endpoint's. It answers
  `{ ok: true, timeZone: string | null }`; a malformed `clientId` is a 400.
  The server stamps its own clock; no client time is accepted.
- **In-app digest.** The internal `GET /api/activity/digest?client=<id>`
  response adds `actions?: ActionDigestState` for that client context:
  `{ status: "zone_required" }` without a usable zone, otherwise
  `{ status: "ready", timeZone, latest: ActionDigestSummary | null,
  dismissedAt: number | null }`. `POST /api/activity/digest/dismiss?client=<id>&through=<generatedAt>`
  also records that context's own Actions dismissal, advancing it only
  through the displayed summary so a later one stays visible; the global
  activity dismissal marker is unchanged.
  `ActionDigestSummary` is `{ generatedAt, slotAt, timeZone, waiting, updates }`,
  exported with `ActionDigestEntry` and `ActionDigestState` from
  `@schlessera/brain-ui-sdk/protocol`. `waiting` lists new or reawakened
  below-cutoff decisions without the server's blocking-escalation marker
  (`{ itemId, threadId, title, episodeId }`); `updates`
  lists new FYIs. Generation is not a delivery or read receipt.
- **Persistence.** Migration `031_inbox_notifications.sql` adds the episode,
  window, constituent, attempt, digest and coverage relations and the
  `push_subscriptions.time_zone` columns. They are authoritative operational
  state, included in the operational backup and the store's export.
  Migration `037_blocking_escalation.sql` adds an immutable server-owned
  blocking-escalation marker to Action context. Under #1553 it permits a
  dispatcher decision blocking autonomous work to push at any score; quiet
  hours, batching and receipts still apply. The marker is never accepted from
  model/client output and adds no wire or notification payload field.

Existing activity intents, their payloads, suppression, retry and digest
coverage are unchanged.

<a id="activity-stream-rev-3-additive"></a>

### Host turn lifecycle (additive)

`ActivityTurnLifecycle` is a persisted host envelope, independent of the existing
backend run and span tree. Its distinct `lifecycleId` is `lifecycle:<turnId>`; `turnId` is the host turn identity; `sessionId`
is null until observed, and `backendRunId` is null until a backend root is
actually recorded. It never owns tokens, costs, spans or rollups. Inference
aggregation continues to read backend rollups exactly once.
The whole envelope is host-only: `query_activity` never includes it in a
provider-facing tool result, including on recent, full, pruned or lifecycle-only
run queries. The owner-facing Activity API and stream retain the envelope.

#### Client frame-arrival receipt (additive, #4282)

A host whose Activity store supports receipt writes advertises the optional boolean capability
`server_hello.capabilities.clientTurnReceipts: true`. Without this flag the
client sends no receipt, so an older host never receives an unknown message.
Negotiation resets with each socket. After receiving the host's final
`status: idle` with optional `hostTurnComplete: true`, the initiating client may
send exactly one best-effort `{ type: "client_turn_receipt", turnId, timing }` frame.
Backend idle frames do not carry this marker; the host strips any backend-supplied
marker. It describes completed host cleanup, decided only from in-memory state,
not a lifecycle database commit. Final idle performs no lifecycle read and never
waits for timing persistence or a writer lock. A receipt that arrives before its
terminal commits is held by the receipt handler, off the turn path, until that
turn's queued lifecycle writes settle. The atomic storage guard still checks
completion and ownership; a failed commit loses only the optional measurement.
The host retains at most 256 pending persistence gates, accepts only one waiting
owner report per gate, and refuses a report whose authorization expires or is
revoked while it waits. Full gate capacity drops only new optional samples and
recovers automatically as writes settle.
Initial thinking, accepted retry acknowledgements, and `session_queue.started`
correlate by `requestId` before `session_info`. Pending queue entries can establish
the first acknowledgement without binding a turn identity. `timing` contains non-negative finite millisecond pairs measured entirely on
the client's monotonic clock:

- `sendToFirstHostFrameMs`: send to the first received host frame for this turn
  (including its queued acknowledgement and lifecycle Activity frames received before
  request-to-turn correlation). Send begins at the composer action, before snapshot
  persistence or upload waits, and stays on that same monotonic clock until dispatch.
  Capturing Send alone never authorizes a receipt: this client must successfully
  dispatch that request on its own socket. A peer acknowledgement carrying the
  same request id before local dispatch disqualifies that saved Send, including
  queued entries and starts; later local dispatch cannot adopt the peer's turn.
  Earlier uncorrelated turn arrivals also cannot become its first host frame.
- Optional `sendToFirstContentFrameMs`: send to the first non-empty
  `thinking_delta` or `text_delta` frame received.
- Optional `lastContentFrameToIdleMs`: last such content frame received to
  the host's final `status: idle` received.
- Optional `sendToFirstPhaseStatusFrameMs`: reserved for the first phase status
  frame received; absent until phase-specific statuses are supported (#4311).

These measure frame arrival, not presentation or paint. No host timestamp is
subtracted from a client timestamp. Missing content boundaries are absent, not
zero. A request without correlation, or a client disconnected during the turn,
reports nothing; reconnect/history replay cannot reconstruct arrival evidence.
The React client caps pending request observations and turn-arrival correlations
at 256 entries each. If eviction loses a possible first arrival, affected pending
requests lose their measurement rather than reporting a later frame as first.
A snapshot dispatched without its original Send boundary also reports nothing;
dispatch after reload or eviction cannot invent a new Send timestamp. A failed/lost report is never retried and never affects the turn.

Receipt frames are capped at 4096 encoded bytes and have an independent rate
bucket. A bounded lexical routing probe identifies their message kind before
JSON decoding; only metered frames are decoded. A rejected or
schema-invalid receipt is recorded in diagnostics without a chat error or a voice
capture gap. Unidentifiable or oversized transport input retains the general
transport guard. Only `turnId` and `timing` are accepted; unknown envelope/timing fields and
negative or non-finite values are refused. The host binds ownership to the
accepting principal, independently of the session's creator. A report for a
missing, unfinished, unowned or differently owned turn is refused. The first
accepted report wins atomically; all later reports, even identical ones, are
refused without changing it. The host records refusals in its inbound-frame
rejection diagnostics; this telemetry message has no reply or turn-control effect.
Server-read `clientTiming` objects preserve unknown optional keys, while incoming
receipt timing remains strict.

The receipt is separate from the host envelope, keyed by turn id, and joined
as optional `ActivityTurnLifecycle.clientTiming` on single, list and stream
reads. Receipt acceptance advances the lifecycle's stream sequence without
changing its completed host record. Lifecycle snapshots read the joined record
and its sequence in one read transaction, so a racing receipt delta cannot be
marked as already included in an older snapshot. Legacy store readers capture a
conservative sequence floor before reading data; replay is safe. Its owner binding and receipt are deleted
with the lifecycle record. Older records without an owner binding accept no
report and remain readable. Stored receipts are bounded by the original UTF-8 byte length, including bytes
after any embedded NUL or beyond the bounded read slice. A malformed stored receipt remains retained, omits its
pairs and exposes optional `clientTimingUnavailable: "invalid_receipt"` on that
record; the host envelope and other records remain readable. Client pairs and
receipt diagnostics never enter provider history, inference usage or cost accounting.

#### Turn timing summary

`GET /api/activity/turn-timings/summary` requires an authenticated owner.
`since` (inclusive) and `before` (exclusive) select by acceptance time in
epoch milliseconds. The server takes the newest `limit` records in that
window (default 100, maximum 200), then applies optional `outcome` and
Activity `origin` filters. Origin comes from the linked backend rollup or
root span and is `unknown` if neither supplies it.

The response is `{ limit, groups }`. Each group carries `packageVersion`,
`buildRevision` (null for missing identities), and `turns`. `intervals` maps
milestone duration names to statistics, including `timeToFirstRelayMs`,
`terminalToRecorderMs` and `terminalToIdleMs`. `steps` lists statistics by
`phase` and `name`, including steps seen only in another selected build.
`count` is the number of completed observations, `median` averages the two
central values for even counts, `p90` is nearest rank and `max` is the
largest value. All three are null with no completed observations. `open`
counts started, unended observations. `absent` counts turns without the
observation, including milestones omitted by an older build. Historical
backend observations have the same read limits as a single lifecycle record.
A queued follow-up records its enqueue timestamp as optional `queuedAt` on its
first lifecycle write. Its wait is open until dequeue, including when cancelled
before dequeue. A direct turn has no queue wait. For older turns only a recorded
dequeue establishes a completed wait from acceptance.
Repeated steps contribute individual samples. Timing values are
milliseconds. `measurements` applies the same statistics in native units to
observed host load, alias scan counts, queue depths, stopped-time fields and
index breakdowns. Each group includes every measurement observed in the
selected builds. A group with no samples reports its turn count in `absent`.
`frequencies` counts journal operation kinds, index states
and MCP status/source categories. No turn or session identities, hold IDs,
file paths or transcripts are returned.

#### Host milestones

`acceptedAt` is the observed host acceptance time, before routing/admission.
Queued requests retain their observed queue acceptance and `dequeuedAt`;
`queueWaitMs` is null when no queue interval was observed. Milestones are
`governedStartedAt`/`governedAcquiredAt`, `budgetStartedAt`/`budgetAdmittedAt`,
`journalStartedAt`/`journalBeganAt`, `backendInvokedAt` and `firstFrameAt`.
All timestamps are epoch milliseconds. Each new lifecycle anchors its host
observations to one wall-clock reading plus elapsed monotonic time. Its
admission/backend steps, milestones, receipt points and terminal boundary
share that basis, so later wall-clock corrections do not reorder them.
`acceptedAt` retains the observed acceptance time. `skippedPhases` explicitly identifies
governed/budget/journal phases not configured for this turn. Other null
milestones mean not reached or unavailable; they never claim zero-duration
success. A started phase whose completion is null is pending, or incomplete
when the enclosing record is terminal. After a host restart the previous
monotonic clock is unavailable: interruption closes at the latest persisted
host observation (milestone, step endpoint or host event), without inventing
elapsed downtime from the new wall clock.

Backend additions are bounded independently of the original admission steps:
at most 16 backend steps and 2,048 encoded JSON bytes, plus 8 missing-evidence
diagnostics and 256 encoded bytes; individual names are at most 96 UTF-8 bytes.
These bounds also apply when reading earlier backend records. Optional
`backendEvidenceOmitted` counts step/diagnostic observations removed by those
limits, including the SDK sampler's omitted observations. Absence on historical
records means unknown. The Claude sampler reads at most 8 MCP entries and
retains at most 192 encoded bytes of names, with a counted remainder. No mark
is invented for an omitted observation, and original governed/journal steps
and other open phases remain intact.

`totalElapsedMs` measures acceptance to `endedAt`; `timeToFirstFrameMs` measures
acceptance to the first observed backend frame/Activity event or backend bridge
operation that opens its root. Host cancellation/revocation/follow-up decisions
do not count as backend observations. Governed, budget and journal
phase durations measure their paired milestones; an incomplete terminal phase
measures its observed start to `failureObservedAt` (the caught failure
boundary), or terminal time after interruption when no failure was observed. `backendStartupMs` measures
backend invocation to the first frame, or the observed failure boundary
when startup fails before a frame (terminal time on interruption). Unobserved/in-progress boundaries remain null. These
values do not redefine backend-run `startedAt` or `durationMs`.

Optional `subPhases` (additive, #3355) attributes the governed and journal
phases to their steps, in start order. Each entry is `{ phase, name, startedAt,
endedAt, elapsedMs }`, where `phase` is `governed` or `journal`. A step that has
not finished has a null `endedAt`; its `elapsedMs` follows the phase rule above,
measuring to `failureObservedAt` or terminal time once the record is terminal,
and null before. Admission steps lie inside their phase's paired milestones, and the
`observe_*` steps lie inside `observe`. Steps are carried by the record's next
milestone or terminal write, never written on their own; the one exception
is a late `failure_recording` end (below). `name` is open
vocabulary, so a consumer tolerates names it does not know. A step that does
not apply to a turn is absent. The current names are:

- `governed`: `inference_origin` (the backend's relay origin, looked up before
  admission), `gate_acquire`, `gate_reacquire`, `gate_reacquire_refresh`, `startup_release_reserve`, `startup_checkpoint`, `boundary_prepare`,
  `type_translation`, `exposure_settle`, `folder_retention`, `sandbox_resolve`,
  `startup_checkpoint_refresh`, `sandbox_resolve_refresh`,
  `type_translation_refresh`, `peer_folder_plans`, `private_index`, `data_tree`,
  `record_policy`, `startup_view_cleanup`, `exposure_records`, `manifest_begin`.
- `journal`: `hold_wait`, `initialize`, `refused_admissions`, `observe` (with
  `observe_release_reads`, `observe_reserve`, `observe_checkpoint`,
  `observe_delta`, `observe_metadata`, `observe_capture`, `observe_worktrees`,
  `observe_record`, `observe_publish`, `observe_facts`, `observe_commit`),
  `expiry`, `turn_insert`, `policy`. `observe_reserve` waits for room behind
  earlier checkpoint releases; `observe_record`, `observe_publish` and
  `observe_facts` repeat once per other active turn the observation records,
  and are absent when there is none (#2915).

A journal or closing `hold_wait` can carry `queueAhead: { count, kinds }`.
The count includes the active operation and all earlier queued operations at
enqueue. A hold refused before enqueue has no queue snapshot. The list gives the first eight in order, using only `begin`, `finish`,
`tool`, `periodic`, `scope`, `refresh`, `worktree` or `memory`.

On the closing `index_settle` step, `indexSettle` records the number of
distinct paths queued by this turn at entry (`queuedPaths`), the number of
updates the barrier waited through (`updates`), whether the first was already
running (`firstAlreadyRunning`), and the sum of their receipt durations
(`updateMs`). `lastOutcome` is null without a receipt, otherwise `complete`,
`failed`, `index_capacity` or `cancelled`. Failure leaves the step unended
and preserves the breakdown reached. If a pending batch cannot supply
receipts, its step omits the breakdown. No paths or other turn identifiers appear.

Optional `admissionLoad` samples host load at dequeue and backend invocation
(`atDequeue`, `atBackendStart`). Each sample carries the one-minute load
average (`load1`) and available CPU count (`cpuCount`) when available.
For direct dispatch, `atDequeue` samples entry to admission and adds no queue milestone.
`eventLoopMaxMs` and `eventLoopP99Ms` summarize event-loop delay observed
between those milestones, or until admission fails or authority is revoked before cleanup.
At a 10 ms cadence each sample takes the larger of the native event-loop
measurement and the full interval between callbacks. This captures stalls
before the first native tick and an overdue tick at the admission boundary. Missing samples
are omitted. These fields ride the existing lifecycle writes.

Inside `boundary_prepare`, `boundary_private_state` checks private state.
Cold preparation can also record `boundary_output_lock` (time until the lock
is acquired), `boundary_maintenance_probe` and `boundary_recheck`.
Each private-state check carries `aliasScan: { scans, entries }`, counting
alias-check calls and directory entries visited across private and brain
trees, including retries. Inside `sandbox_resolve` and its refresh,
`sandbox_workspaces`, `sandbox_scratch`, `sandbox_protection`,
`sandbox_code_workspaces` and `sandbox_legacy_workspaces` appear when run.

Optional `openSubPhases` (#4285/#4286) carries **all new phases**, using the
same entry shape `{ phase, name, startedAt, endedAt, elapsedMs }` with an open
string vocabulary for `phase` as well as `name`. Consumers must tolerate
unknown phase names. The original `subPhases[].phase` enum is frozen at
`governed` and `journal`: previously published SDKs reject a whole Activity
snapshot or delta when that array contains an unknown phase. Their loose
lifecycle object accepts the new optional field without dropping the frame.
Never put a new phase into `subPhases`, or widen its enum.

`openSubPhases` has the same pending, null, failure/interruption and persistence
rules as `subPhases`. Each array is in nondecreasing `startedAt` order, keeping
observation order for ties. A milestone interval learned after later-starting
steps is inserted at its start position. The first-frame milestone and its
step share one clock observation. Open steps are carried by the same milestone
or terminal writes, except that a `failure_recording` end confirmed after the
terminal is written on its own, once, and emits a lifecycle change. The current
open phase names are:

- `backend` (#4285/#4286): host `host_probe`, Claude's separate
  `worker_host_probe`, `worker_launch` and `runtime_to_sdk_init`; new hosted
  Claude sessions also record `brain_tool_inventory` (#4325), the module
  inventory helper until its verdict; its worker cleanup runs detached
  afterwards and is not included. Every new session runs the sandboxed
  helper alongside independent preparation before `query()`; resumed sessions
  skip it. The span has no cache attribute and never enters provider-facing
  history. Pi's
  `preparation` and `worker_spawn`; worker-reported Pi `bootstrap_imports`,
  `resources`, `session` and `initialize`; and host `first_backend_frame`
  and `first_relay_request`. The last two measure from backend invocation
  to the observed mark. `first_backend_frame` is absent if the first frame
  follows relay receipt; the existing `backendStartupMs` still records it.

- `closing`: `backend_exit` (zero-width confirmation when the backend returns
  or throws), `index_settle` (optional `pending` boolean records whether an
  update was queued), `egress_settle`, `journal_finish`,
  `worktree_generation_close`, `scope_finish`, `governed_reconcile`,
  `failure_recording`. The journal finish also carries its existing
  `hold_wait`, `final_observation` (with the `observe_*` steps above),
  `finish_worktrees`, `finish_record`, `finish_collect`, `finish_publish`
  timers. `final_observation` is a lifecycle container only, never an
  additional leaf in the native observation trace. Repeated cleanup calls
  remain repeated steps in start order. Absent operations have no step;
  caught cleanup failures leave their reached step unended. `scope_finish`
  confirms both successful final scope writes only if their result arrives
  before the existing lifecycle terminal. An unopened scope, failed write or
  pending write cannot complete that step. `index_settle` and
  `failure_recording` also stay unended when the flush, history read or catalog
  write failed, or a catalog write remains unconfirmed. A `failure_recording`
  whose catalog writes are confirmed only after the terminal ends then, with
  its actual end, so its `endedAt` may follow the record's `endedAt`; one
  that fails stays unended. Catalog confirmation
checks the stored turn and failure after an ignored insert conflict; an
unrelated result-reader wait expiring does not invalidate a later successful
recording. Logging or absorbing
  an error does not turn it into successful work. These clocks add no
  close-path wait. Closing steps record reached work on failure/cancellation too; they lie
  between backend exit (when a backend ran) and status emission, except that a
  late `failure_recording` end may follow both the terminal and status emission.


The backend bracket ends at optional `firstRelayRequestAt` (host epoch
milliseconds), the first model request received on an authorized inference
relay route, before admission, body reading and dispatch. Token-count routes
do not end it. Null means not observed; historical records omit the field.
Backend steps start only after `backendInvokedAt`; new steps and completions
after relay receipt are ignored except for the CLI result durations below. An unfinished backend step has a null
`endedAt`; its elapsed value is bounded by relay receipt when observed,
otherwise the same failure/interruption rule as other steps. The receipt
persists a milestone; other startup observations add no writes of their own.

For worker-reported open steps, `timeBase: "worker"` and `workerElapsedMs`
are additive fields. `elapsedMs` is that observed worker duration, while
both timestamps are the host's receipt time. They do **not** identify a
worker start on the host clock. Worker `bootstrap_imports` is measured from
the worker process's monotonic time origin to its entry after static imports.
Pi `session` includes resource loading, and `initialize` includes both; steps
can overlap and must not be summed as disjoint costs. A Pi worker contributes
at most one observation per startup phase (four total), before readiness;
duplicate and post-readiness reports are ignored in both timing and debug totals.

Claude's first result supplies up to three worker durations. All start at
the CLI's monotonic turn-loop sample. `cli_time_to_request` ends at first
request send, `cli_ttft` at the first top-level assistant message, and
`cli_ttft_stream` at the first stream message-start event. They arrive
after relay receipt and before terminal recording. Missing, non-finite,
negative or longer-than-one-day durations are reported as missing.
Continuation results do not replace them.

Optional `backendMissingEvidence` lists unavailable SDK marks, rather than
inventing durations: Claude `first_enqueue`, `prompt_recorded`, and
`mcp_connect:<server-name>` for the in-process server and each server named by
system/init. The installed SDK exposes connection state without per-server
start/end marks. Unknown marks have no timed step; an empty list does not
claim complete runtime coverage. These observations stay in host storage and
never enter provider history.
Names are sampled from the first Claude system/init frame only: at most 8
server names, each at most 48 UTF-8 bytes, within the 192-byte encoded sample
budget. Configured names retain their authored key, including punctuation,
spaces and repeated colons. The SDK's source identifies plugin and cloud
connector names. The same path and control exclusions apply inside a scoped
`plugin:<plugin>:<server>` or a `claude.ai <display name>`, including when an
older CLI omits the source. Cloud display names retain disambiguating suffixes
such as `(2)`. A path, control character or empty cloud display name counts as
omitted.
An incomplete sample reports `mcp_connect:additional_servers_omitted`
when that summary label fits the lifecycle's diagnostic budget. The lifecycle
retains at most 8 diagnostic names within 256 encoded bytes; individual
lifecycle names are at most 96 UTF-8 bytes. `backendEvidenceOmitted` replaces
the dropped `additional_missing_evidence_omitted` marker and counts omitted
observations. Omitted names are not retained for deduplication. Continuation
init frames do not expand the sample; limits keep missing evidence explicit.
Optional `backendMcpInit` records sampled external servers from the first init.
The in-process `brain-ui` keeps its missing connection mark without consuming
the state sample. An explicitly external config source can use the same name,
including an unrecognized source string mapped to `other`. For that name a
missing, empty or non-string source leaves the state omitted and counted.
Each external entry carries its name with
`status` (connected, failed, needs-auth, pending, disabled) and `source`
(sdk, plugin, user, project, local, dynamic, managed, enterprise, claudeai,
agent). Unknown values become `other`. The array has its own 192-byte JSON
limit and uses the same bounded name sample. When a sampled state cannot
fit, `backendEvidenceOmitted` includes it. An observed empty list is `[]`.

Malformed MCP diagnostic lists or entries also mark the sample incomplete.
Null or absent lists are unavailable evidence; an explicit empty array is an
observed empty list. These diagnostics cannot fail an otherwise usable stream.
Without a timing observer, the
backend does not read the MCP diagnostic list.

Historical records may omit either timing array; neither is backfilled.

Optional nullable `recorderSettledAt` and `idleEmittedAt` milestones follow
`endedAt`: they confirm recorder settlement and the actual idle emission,
respectively. They never move the existing end stamp or backend duration.
Cancelled-before-start status is not idle, so it has no idle timestamp. Only
these trailing receipts and a late `failure_recording` end may enrich a
terminal record, once each; restart
interruption remains terminal and cannot be enriched by a stale writer. Replaying
an identical terminal or trailing receipt performs no write and emits no delta.

Optional `packageVersion` identifies the running ui-server package. Optional
`buildRevision` comes only from `BRAIN_UI_BUILD_REVISION`, a host-supplied
1–64 character ASCII token (`[A-Za-z0-9._+-]`). Unset or invalid input is
absent. Optional `runtimeVersion` is the selected backend's reported runtime
version for this turn, absent when it reports none. These are host metadata
and never enter the provider conversation.

On its first terminal write, a lifecycle records `stoppedTime`. `totalMs`
is the duration of the union of closed stop/resume intervals. `intervals`
counts distinct endpoint pairs, `sharedHolds` counts additional holds with
identical endpoints, and `openHolds` counts stops awaiting resume. An open
stop contributes no elapsed estimate. Within the union, `inferenceMs`
counts time covered by a hold reporting inference, `unknownMs` covers
remaining time with unknown inference, and `noInferenceMs` covers the rest.
The three durations sum to `totalMs`. New lifecycles start with an empty
hold list and report zero if no hold was observed. When recovery closes a
historical record that lacks the hold list, `stoppedTime` stays absent.

Optional `holds` lists observation intervals joinable by `holdId`. Each
record has `cause` (`begin`, `finish`, `tool`, `periodic`, `scope`),
`causeTurnId` (this turn when it caused the hold, otherwise null), optional
`toolUseId` (only on the causing turn), `requestedAt`, nullable `stoppedAt`
and `resumedAt`, nullable `changedPaths`, `otherTurnsStopped` and
nullable `inferenceInFlight`. Stop/resume mean **the host's worker control
acknowledged the stop/resume** under that control's existing confirmation
semantics (PID namespace, cgroup or broker). During its own begin and finish
holds, a turn has no running worker to stop. Both marks are null in that case. They do not independently prove
kernel process state. A false or void return leaves the corresponding mark
null. Timing adds no `/proc` or cgroup evidence reads and performs no stop-state
rechecks. Diagnostic callbacks and clock failures are best-effort: a throw
leaves a missing mark and cannot fail a freeze, kill a worker or prevent thaw.
Each successful worker acknowledgement is stamped immediately, including a
resume preceding another worker's failed resume. A completed interval cannot
acquire a later worker's stop. Nested observations share the earlier stop
acknowledgement for registered workers held across both intervals. Worker exit
unregisters that worker; a replacement cannot complete its earlier interval.
Late-admitted turns join the existing interval with its original `holdId` and
`requestedAt`. Late workers resample inference overlap at their acknowledged
stop and update every participant's
`otherTurnsStopped` count. A scope cap and its ensuing shared observation use
the same `holdId`, preserving the causing turn's `toolUseId`. Approved policy
writes and targeted retention keep their known causing turn as well.
`changedPaths` is the union of distinct paths recorded across this held
operation's captures, including a managed worktree's qualified path, not the
turn's cumulative scope count. A cap triggered by an observation retains that
observation's count; subsequent quiet observations cannot overwrite it. Other turns' identities are never exposed.
Inference overlap includes request setup and response streaming at the stop
acknowledgement; null means its callback failed. Evidence accumulates in
memory and rides the next existing milestone/terminal write; it adds no
awaited write before the hold or after a tool result. Evidence callbacks are
unregistered even when teardown fails. A registered callback alone is not an
observation window: finished journal participants receive no new hold records.


The envelope terminates once with the existing outcome vocabulary: `success`,
`error`, `timeout`, `cancelled`, `denied` or `interrupted`, optional explanation
in nullable `reason`. Admission refusal, cancellation/revocation and failures
before any frame persist an envelope without fabricating a backend run or
first frame. Pre-backend cancellation actors, kinds and observed times remain
in `hostEvents` (also pre-root revocation and follow-up actors); after a
backend root exists the existing cancellation
events remain on that root. Terminal time follows host cleanup. The existing boot recovery
owner interrupts unfinished session envelopes, including admission-only
records; late observations cannot reopen a terminal record. Recording/fanout
failures never fail the observed turn. Existing historical runs have no
envelope and their outer timing remains unknown; no timestamps are backfilled.

Activity snapshots add optional `lifecycles`; deltas add optional `lifecycle`,
using the same global change cursor, with independent per-lifecycle sequence
numbers under `lifecycleId` (the delta `runId`). Backend-run sequences remain
unchanged.
Snapshot high-water entries cover envelope-only identities too. Index/session
snapshots include recent envelopes; run snapshots may contain an envelope
without spans. Old clients may ignore these additions. Envelopes survive
backend detail pruning alongside rollups. Retained evidence consumers must
include the envelope as separate host evidence when present, report absence
as unknown, and preserve its backend link without treating it as inference
usage. The retained export planned in #1767 is not a shipped surface here.

### Activity stream (rev 3, additive)

Hosts that record agent activity advertise `capabilities.activity` on
`server_hello`. A client opts in per view with `activity_subscribe`
(`index` | `session` | `run`) and receives `activity_snapshot` then
`activity_delta` frames; a server never sends activity frames to a connection
without a matching subscription. Ordering: a snapshot carries per-run
high-water `seq`, every delta carries its `seq`, and the client discards
deltas at or below the snapshot's high-water for that run. Snapshots use
the existing count-based span/event chunks, with the complete scope watermark
map in every append frame. There are no pagination or refetch marker fields.
Lifecycle/floor pairs and index roots come from consistent store reads. An
index floor is the full run sequence unless a run change is still above the
shared pump cursor; then it stops immediately before that pending change.
Previously delivered live deltas therefore do not make a reconnect discard a
current root. Legacy lifecycle stores read the sequence before the row, so
concurrent writes can advance the row without acknowledging unseen data.
REST also returns that conservative `lifecycleSeq` when a legacy store lacks
both atomic lifecycle readers, reading the sequence before the row.

If a lifecycle survives intact in no snapshot chunk, that lifecycle's floor
is lowered to its paired sequence minus one (not below zero), and its own
`activity_delta` follows the snapshot on the subscribing socket only. Snapshot
handling never rewinds the shared pump cursor or scans prior pump history.
Span/event display shrinking retains its existing behavior. This preserves
existing client scope and append behavior.
Deltas are
append-only increments (a small span row, or exactly one event) — they never
grow with run length. The `result` frame additionally carries an optional
`usage` block (token totals + per-model breakdown; absent cost means unknown,
never zero). Claude main-turn usage/cost uses completed root and child
responses, including resumed turns. Newly observed session-cumulative usage
outside those receipts is retained separately as unattributed Activity work;
unknown/imported coverage never becomes a zero-cost claim. `tool_use_start`
additionally carries an optional `parentToolUseId` marking tool
calls that ran inside a subagent. Activity spans may carry the additive
`principalId` of the actor responsible for them; absence means unattributed.
Each human tool response also appends an `approval_decision` event whose payload
records `principalId`, `decision` (`allow` | `always_allow` | `deny`), and
`requestKind` (`tool` | `command`), preserving every responder when one tool
raises more than one approval. The payload additionally carries `channel`
(`card` | `voice`, additive in 0.37.0) when the `tool_approval` / `tool_denial`
frame named the channel the decision was made on; absent means the client did
not say, and such a decision is stored exactly as before. A `tool_approval`
attributed to `voice` is refused — the request stays pending, nothing is
recorded, and the `tool_approval_request` is sent again to the connection that
replied, so its next answer is correlated — because the voice channel may deny and never grant
([decisions/voice-permission.md](../decisions/voice-permission.md)), so a
voice-attributed grant in the record is by construction a bug.
An answered `ask_user`, `ask_user_list` or `ask_user_rank` interaction appends an
`ask_user_response` event carrying the responder's `principalId`.
A run's root span may additionally carry what the backend's runtime reported
about itself (additive in 0.37.0): `brain.runtime.name` / `brain.runtime.version`
(the runtime that actually ran, e.g. `claude-code` / `2.1.278`),
`brain.sdk.name` / `brain.sdk.version`, `brain.runtime.measured` (whether that
pair is the one the backend's behaviour was measured against), `brain.credential`
(the credential fields the runtime selected, in its own names),
`brain.billing_observed` (`subscription` | `api` | `unknown`, derived from that
credential) and `brain.billing_policy` (what the run's profile requires). When
the two disagree the root also carries `brain.billing_policy_violation` (a
sentence) and a `billing_policy_violation` event. A run that failed to
authenticate carries `brain.failure_class` (the runtime's own class, e.g.
`authentication_failed`, or `subscription_required` when the backend refused
the turn before sending it) and an `auth_failure` event. Absent means the
backend did not report it; older clients may ignore all of them.
A run whose worker hit a host resource limit (additive, #1660) carries one
`worker_resource_limit` event per report: `{ limits, fatal }`, where each of
`limits` is `{ limit, source, value, events }` (`events` is the kernel's count
since the last report, or null when it does not count). `fatal: true` means
the limit ended the worker; the root then also carries `brain.failure_class`
`worker_resource_limit`.
<a id="module-discovery-outcome-additive-0450-3381"></a>
A module discovery at crontab emission (additive in 0.45.0, #3381) is a `cron`
root span with `jobName` `modules`, opened and ended at once by
`brain-ui-cron crontab` once its bounded retries settle. `outcome` `error`
means module cron was skipped and the crontab carries core jobs only; its
reason is `module cron skipped: <cause>`, where the cause is the last
attempt's: the `brain module list` exit code and stderr tail, unreadable
output, a host not reconciled, or a missing native configuration. `success`
means discovery yielded the module list. The root carries
`brain.module_discovery.attempts` (a number) and
`brain.module_discovery.skipped` (a boolean). The same outcome is the
`modules` job's latest `cron_runs` row, which `GET /api/status` lists under
`cronJobs`. It is written only to a UI database outside the brain that already
exists or sits behind a qualified native host, so a host that never qualified
and has no database reports on stderr alone. No module job can carry the
name: theirs are always `<module>-<entry>`.
A scheduled `brain sync` run (a `cron` root span with `jobName` `sync`,
written only by the container cron wrapper; additive in
0.40.0, #290) carries `brain.sync.agent`: `not-invoked`, `invoked`, or
`unknown` when the run ended without a readable `brain sync --json` result.
It may also carry `brain.sync.run_status` (the result's `run.status`),
`brain.sync.agent_reason` (`not-needed` | `no-runner`), and for an invoked
agent `brain.sync.agent_runner` and `brain.sync.agent_outcome` (`success` |
`failed`). `brain.runtime.name` / `brain.runtime.version` mean what they mean
on a chat run, and are set only from that sync run's own result: an agent not
invoked, a runtime that did not report, a version it did not give, and an
unreadable result write none. A span still open has none of these yet.
Authenticated `GET /api/status` reports them as `runtime.sync` beside chat's
`runtime.lastObserved`: `latest` is the most recent sync run
(`{ runId, startedAt, endedAt, outcome, agent, runtime }`, `agent` also
`pending` while the run is open, `runtime` null when that run recorded none),
and `lastObserved` is the most recent sync run that recorded a version
(`{ runId, startedAt, endedAt, runtime: { name, version }, latestRun }`,
`latestRun` false when a newer run did not). Either is null when no such run
is in the activity record; the runtime is read from what ran, so it may differ
from chat's.
Run summaries and rollups may additionally carry `principalId`,
`principalLabel`, and `principalKind`. The label and kind are immutable
historical snapshots taken when the rollup is first written, so consumers must
not join them back to the live principal record or expect later label changes
and principal pruning to rewrite history. Older clients may ignore all three
fields.

<a id="classified-blocks-rev-4-additive"></a>

### Classified blocks (rev 4, additive)

A host may run a classification pass over a finished turn's assistant text
(D42): a deterministic walk finds candidates — a GFM table, an ordered list,
a bullet list whose items open with a time, a blockquote, a run of
key-colon-value lines — and one call to a classifier decides which of the
kit's answer blocks each candidate is, if any. What comes back is one
`message_blocks` frame, sent AFTER the turn's `result` and only when at
least one block was classified:

```
{ type: "message_blocks", sessionId, blocks: MessageBlock[] }
MessageBlock = { partIndex, start, end, block, confidence }
```

`partIndex` is the block's ordinal among the message's `text` parts;
`start`/`end` are character offsets in that part's text, end exclusive; the
client cuts the part at the span and renders `block` there. `block` is the
same union `show_block` carries, so a consumer renders both with one
component. `confidence` is the classifier's, 0–1, already above the host's
threshold. Replayed history carries the same objects on
`SessionHistoryMessage.blocks`, joined by the host from what it persisted,
so a consumer never classifies twice.

Rules a consumer may rely on:

- **The pass is progressive enhancement.** A turn's `result` never waits on
  it; the frame is absent, not late, when the classifier is unconfigured,
  times out (the host's budget is two seconds), errors, or answers below
  threshold. A consumer that renders markdown and ignores the frame is
  correct.
- **Spans are exact for the text the host saw.** A span that does not fit
  the text a consumer holds must be ignored, never rendered blank.
- **Blocks contain only what the text carried.** The classifier chooses a
  shape and a tone; it never invents a footnote, a figure, or a source line.

<a id="promoted-links-additive-1698"></a>

### Promoted links (additive, #1698)

A file an answer linked in turn temp is copied into scratch once the worker
has exited, and the saved answer is rewritten to link the copy
([package API](package-api.md#turn-temp-promotion-additive-1655)). A client
that watched the turn holds the text as it streamed, so the host also tells
it what changed, with one frame per promoted file:

```
{ type: "message_links", sessionId, turnId, links: MessageLink[] }
MessageLink = { from, to }
```

`from` is a link destination exactly as the answer wrote it and `to` is what
the saved answer has in its place. One file linked in several spellings
(another path to it, a fragment) gives one entry per spelling.

Rules a consumer may rely on:

- **Apply it to that turn's assistant text.** Replace each `from` by its
  `to` wherever the text has it as an inline link or image destination or as
  a reference definition, outside fenced and inline code. The result is the
  saved answer's text, so the open conversation shows what a reload would.
  The first-party client changes the link in place, with no marker.
- **It may come before or after the turn's `result`.** The Claude backend
  promotes once its worker has exited, after `result`; the pi backend
  promotes before it sends `result`. The frame says nothing about whether the
  session is running, so it must not change run state.
- **`message_blocks` spans stay anchored to the streamed text.** The host
  classifies the text as it streamed, whichever frame comes first. A client
  that applies both moves each span by the rewrites before it, and drops a
  block a rewrite cuts across.
- **It is sent only when a file was promoted.** A turn with no promotion,
  or with only refused promotions, gets no frame, and its answer keeps the
  links as written.
- **Ignoring it is correct.** A client that drops the frame shows the
  original link until it reloads the conversation.

No wire revision or required field changes.

<a id="per-session-output-speed-additive-4310"></a>

### Per-session output speed (additive, #4310)

`chat_message.outputSpeed?: "standard" | "fast"` chooses the speed of a NEW
conversation only. Like `providerId`, it is ignored on a message that resumes
a session: the host stores the speed a session started with and runs every
turn of it at that speed, so its provider request shape and cache never
change mid-session. Absent on a new conversation means `standard`; a session
that predates the field keeps the runtime's own default. An invalid value is
rejected by frame validation. `fast` is the provider's faster output mode.
Each fast run is priced at the fast rate as both its list and effective cost,
on a subscription too, where it is usage beyond the plan: the host prices a
fast session's Claude usage from the pinned runtime's fast-rate table, never
from its standard catalog, and a Claude model without a fast rate is unpriced,
never zero. Live budget accounting uses the same fast rates, so every dollar
cap holds; an independent relayed provider completion keeps its own rate. A
fast session that its backend, profile, account or upstream cannot serve is
refused before any model request with `failure.errorClass:
"fast_output_unavailable"`, whose message names the reason; it is never run at
standard speed. The route is the one the runtime actually uses. On a relayed
turn the relay qualifies it, and a settings conflict there refuses the turn at
any speed with its existing class. On a direct turn the runtime itself runs
under a first-party-only provider policy that the host pins, and the turn is
admitted only on positive proof that the policy is in force; a runtime that
reports no such policy, a pin that only project or user settings supply,
settings errors, or a refused provider at startup refuses the session
(`not_first_party`). A host whose admin managed tier
replaces that policy therefore refuses direct fast sessions by name. The
network path and TLS trust (for example `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`)
are not judged, on a direct turn as through the relay. A fast turn during which the runtime served any response at
standard speed (a usage report of `standard`, or a final fast-mode state other
than `on`, such as `cooldown` after a rate limit) ends with an error result
carrying that class instead of a plain success; its output and usage are
kept. A standard session whose native settings turn fast output on is refused
with `settings_conflict`.

<a id="per-message-reasoning-effort-additive-543"></a>

### Per-message reasoning effort (additive, #543)

`chat_message.thinkingLevel?: ThinkingLevel` overrides effort for that message
only, including a resumed session. Its seven values are `off`, `minimal`,
`low`, `medium`, `high`, `xhigh`, and `max`; an invalid value is rejected by
frame validation before routing or backend execution. `StartTurnRequest`
accepts the same optional field. Each turn resolves request override → saved
profile override → configured profile/backend default → backend default.
Effort is re-read on resumes; model/session ownership remains pinned.

Claude's built-in profile uses `claude-opus-5-5` at `medium`. The Claude module
accepts `config.defaultThinkingLevel` beside `defaultModel`; the shipped host
sets it from `BRAIN_UI_CLAUDE_DEFAULT_THINKING_LEVEL` (default `medium`).
Declared profiles can supply `thinkingLevel` and `supportedThinkingLevels`.
Claude passes the resolved supported choice as the Agent SDK's `effort`.
`off` and `minimal` map to `low`; otherwise an unsupported choice resolves to
the nearest lower supported level, or the lowest supported level. Pi uses the
same downward resolution before setting its session effort, without writing
the global default. Unknown effort-less models omit the option.

`ProviderInfo` and `ModelCatalogEntry` optionally carry
`supportedThinkingLevels: ThinkingLevel[]` and the effective default
`thinkingLevel`. Claude now exposes these too, and `PUT /api/models/thinking`
accepts effort-capable Claude profile ids. A saved unsupported override stays
in `thinkingOverride`; `thinkingLevel` reports what it resolves to. Discovery
uses Models API effort capabilities; absent metadata uses conservative known
model capabilities. A proxy/unknown model may declare its supported choices.

Hosts supporting this path advertise `server_hello.capabilities.chatRequestAck`.
An optional `chat_message.requestId` is echoed on `session_info` when that turn
starts, on `status: queued` when parked, and on correlated refusals (`error`).
It is correlation, not durable deduplication. Clients clear a sent draft and
its override only on matching acceptance; a refusal keeps them. Messages with
`requestId` or `thinkingLevel` sent during a run queue as distinct next turns,
so they cannot alter a running turn's effort. Older messages without either
field retain native follow-up behavior. Clients on older hosts omit these
fields and keep their prior send behavior. If acceptance cannot be confirmed
across a disconnect or an uncorrelated frame refusal, the draft and override
remain editable with an explicit unconfirmed-send notice; reconnection never
resends them automatically.

`session_info`, effort-reporting `status` frames, and replayed user
`SessionHistoryMessage` may carry the requested `thinkingLevel` and a
runtime-confirmed `effectiveThinkingLevel`. Absent effective effort means
unconfirmed, not equal: consumers render “requested” until confirmed. Pi reads
its actual session level; Claude observes the main-turn Stop hook's active
effort after managed settings clamp it. Default-effort messages omit this
provenance. The host keeps it beside message source metadata in its UI database
and joins it on replay by exact text and ordinal. Retry retains the original
effort override; an accepted `retry_receipt` may echo `thinkingLevel` for the
new user row. No wire revision or required field changes.

<a id="message-source-additive-in-0390"></a>

### Message source (additive in 0.39.0)

`chat_message` may carry `source` — `typed` | `voice-dictate` |
`voice-conversation` — saying how the user produced the message. The host
keeps it beside the session and returns it as `source` on the replayed
`role: "user"` `SessionHistoryMessage`, so a dictated message still reads as
dictated after a reload or on another device.

- **Absent means `typed`**, in both directions: a client that does not send
  it is stored as typed, and a consumer that finds no `source` on a history
  message treats it as typed. A consumer that does not know the field
  ignores it.
- **A value the receiver does not know reads as absent.** It never costs the
  frame: a host still runs the message, and a client still renders the
  history.
- **The join is by text.** The host matches a replayed message to what it
  stored by the session, the exact text the backend replays, and the
  message's ordinal among identical texts. A message whose replayed text is
  not what the client sent (a pi `/skill:` or prompt-template command, which
  pi stores expanded) comes back without `source`.

<a id="local-exchanges-additive-in-0400"></a>

### Local exchanges (additive in 0.40.0)

A command the client answers itself, without a turn (`/stats`), can be kept
as part of the session (#582). The exchange is
`LocalExchange = { id, command, prompt, answer, context }`: `id` is
client-minted (`[A-Za-z0-9_-]`, at most 128), `command` names it (`stats`),
`prompt` is the user's side as the transcript shows it (`Stats`), `answer` is
JSON the command owns and the host never reads (at most 64,000 characters
serialized), and `context` is the same figures as plain text for the agent
(at most `MAX_LOCAL_CONTEXT_CHARS`, 4,000, and never containing
`</local-answer>`).

```
client → { type: "local_exchange", sessionId, exchange: LocalExchange }
server → { type: "local_exchange_result", sessionId, exchangeId, saved, reason? }
chat_message.localExchanges?: LocalExchange[]          // at most 8
SessionHistoryMessage.localAnswer?: { exchangeId, command, answer }
```

- **An existing session** records an exchange with `local_exchange`. The
  host answers the sending connection with `local_exchange_result`;
  `saved: false` means the exchange is not part of the session, and a
  consumer must say so rather than drop it silently.
- **A new conversation** sends its exchanges as `localExchanges` on the
  `chat_message` that starts it. The host records them once `session_info`
  names the session and sends each client a `local_exchange_result`, which
  names the exchange by id, not by the transcript it lands in.
- **The agent sees an exchange once**, with the next prompt the host hands
  the backend in that session: its `context` travels in a
  `<local-answer command="…" id="…">` block after the user's text. From then
  on it is in the backend's transcript like anything else the user said.
- **Replay puts it back where it happened.** The host strips the block from
  the user message that carried it and replays the exchange just before that
  message: a `role: "user"` message whose `content` is `prompt`, then a
  `role: "assistant"` message with empty `content` and `localAnswer`. An
  exchange no prompt has carried yet replays at the end. A consumer that
  does not know `localAnswer` shows an empty answer; a session with no
  exchanges replays exactly as it did before they existed.
- **Recording an id twice keeps the first**, so a client may resend an
  exchange it is unsure was kept.

<a id="turn-failures-additive-in-0400"></a>

### Turn failures (additive in 0.40.0)

A turn whose model call failed says so on its terminal frame, in one shape
for every backend (#575). A turn that is retrying a failed call says that
while it runs.

```
TurnFailure = { errorClass, status?, message, authAction?, attempts?, resetsAt? }
TurnRetry   = { attempt, maxAttempts?, delayMs?, errorClass?, status? }

result.failure?: TurnFailure                  // on outcome: "error" only
error.failure?: TurnFailure                   // a bare error that ends a turn with no session
status.retry?: TurnRetry                      // on status: "thinking"
SessionHistoryMessage.failure?: TurnFailure   // on the assistant message the failure ended
```

- **`errorClass`** uses the Claude Agent SDK's class names
  (`authentication_failed`, `rate_limit`, `overloaded`, `invalid_request`,
  `model_not_found`, `server_error`, …), plus `subscription_required` for a
  turn the backend refused before sending it. `host_refused` (additive in
  0.45.0, #3787) means the host inference relay refused the model request,
  including cancelled admission (HTTP 499). It carries no `authAction` and
  does not update subscription authentication status. Its message names a
  known, unambiguous host denial cause; conflicting observed causes and replay
  with only relay text claim no finer cause. A request refused because its
  chat holds Google results (#5547) says why in one reviewed sentence per
  refusal reason, the one the lent web model's refusal uses (#5612).
  `session_roster_incompatible` means the retained native tool roster cannot
  satisfy current mandatory exclusions without changing provider history. That
  resume is refused before SDK startup, with the original roster and context
  unchanged. A compatible authority can resume it, or the owner can start a new
  conversation. It carries no authentication action.
  `fast_output_unavailable` (additive, #4310) means a fast session could not
  be served at fast speed: its backend has no fast mode, its upstream is not
  the provider's first-party origin, or the runtime reported fast output off
  (with its own reason, for example `model_not_allowed` or
  `extra_usage_disabled`). The turn is refused before any model request and
  never runs at standard speed. A fast turn the runtime dropped to standard
  speed mid-turn also ends with this class. It carries no `authAction`.
  `settings_conflict` means the native runtime could not honor a retained host
  setting before prompt release, including an unreadable or rejected native
  settings-control request after successful initialization. It carries no `authAction`, emits no
  `auth_failure` event and does not update subscription authentication status.
  Correcting the conflicting settings permits the next attempt; changing login
  credentials does not resolve it. It uses the existing free-form failure-class
  field, with no new frame kind or required field.
  `worker_host_unsupported` means
  the host refused before runtime initialization because its required worker
  boundary probe failed; the message names the requirement and the verified
  Linux/qualifying WSL2 route. It creates no backend session or transcript.
  The requirement is descriptive text, not an enumerated value; it may carry a
  parenthetical detail. A separate-UID setup timeout names the supervisor's last
  recorded step there (additive, #3664):
  `worker_identity_setup_timed_out (step: launch-sent, ms: 312, sinceSpawnMs: 340)`.
  `worker_resource_limit` (#1660) means a host resource limit ended the turn's
  worker; the message names the limit, its value and whether an rlimit or the
  worker's cgroup enforced it.
  Claude worker runtime state adds `session_too_large` (the conversation
  cannot fit the worker's runtime-state allowance), `worker_state_busy` (the
  server's runtime-state or turn-temp budget is held by running workers; refused before
  launch, nothing was sent, Retry) and `worker_state_exceeded` (the running
  turn filled its allowance; the part written after that was not saved, even
  if the runtime finished its answer) and `worker_state_save_refused` (the
  post-exit copy-out of transcript or agent memory was refused, for example
  because saved state changed concurrently or worker output failed validation).
  A refused copy-out turns a runtime success into an error with actual usage
  retained; the message discloses an incomplete save without claiming every
  file was lost. `worker_state_exceeded` remains the more specific class when
  the allowance was exhausted, with the copy-out refusal disclosed in its
  message. Host cancellation outranks both. Retry resends the request; it
  does not recover unsaved runtime state. See
  [the hosting doc](../hosting/agent-workers.md#claude-runtime-state-and-transcript-archival)
  for runtime state (#1621, #1625, #1697). All four are registered in
  `FIRST_PARTY_FAILURE_CLASSES`.
  #1703 also uses `worker_state_busy` for turn-temp admission on either backend;
  turn-temp exhaustion remains a tool error with guidance to call `turn_temp`,
  rather than a state-persistence failure.
  It is free-form, so a new value
  is not a breaking change. `unknown` means the backend could not tell, and is
  never a guess. **`status`** is the provider's HTTP status. Absent means
  unknown, not "no status". **`message`** is the runtime's own text, except `host_refused`,
  which uses the host's explanation of the relay refusal.
- **First-party diagnostic classes (#1619).** `FIRST_PARTY_FAILURE_CLASSES`,
  exported from `@schlessera/brain-ui-sdk` and `/protocol`, is an immutable
  registry whose keys and values are the first-party class names. Emitters
  reference it and the failed-turn review derives its class allowlist from its
  values. It includes `worker_host_unsupported`, `worker_resource_limit`, `auth_failure` and the installed
  Claude SDK's forwarded classes. Inventory proof covers first-party `errorClass`
  literals, registry references and that installed SDK vocabulary. Unregistered
  third-party classes still appear as `unknown` in the default outgoing review;
  the wire field remains free-form. This additive SDK export ships in a minor
  release under the contract versioning rules.
  `code_receipt_malformed` identifies an unusable retained checkout receipt;
  the journal keeps that turn partial and records the recovery cause.
  `private_state_unverified` identifies a turn refused because the private-state
  alias check could not finish. `OperationalStateAliasVerificationUnavailable`
  identifies its retained status diagnostic and persistent boot refusal. Both
  are registered so reviewed diagnostics preserve their named causes.
  `private_state_exposed` (#4301) identifies a turn refused because a launched
  worker's mount table made host private state reachable; its wire code is
  `PRIVATE_STATE_EXPOSED`. The refusal happens before the payload starts and
  clears with the alias, with no restart.
  `input_safety_unavailable` identifies refusal because the runtime's input
  collector is unqualified or unavailable, including externally configured Pi
  extensions. It is a registered host safety failure, not a provider error or
  proof that every input was durably retained.
- **`authAction`** is set only on a Claude subscription's auth failure:
  `relogin`, `check_account` or `check_config`, as
  `subscriptionAuthAction(errorClass)` maps it, with
  `SUBSCRIPTION_AUTH_INSTRUCTIONS` for the wording (exported from
  `@schlessera/brain-ui-sdk/protocol`, and still from `/server`). A profile
  that bills its own API credential never gets one.
- **`attempts`** is a positive integer of observed retries before the terminal
  failure, not a guessed total including an initial call. Claude counts the
  turn's `api_retry` observations; pi keeps the last `auto_retry_start.attempt`
  it reports. No retry observation means the field is absent, including on
  unrecorded legacy history. A later successful turn carries no failure.
- **`resetsAt`** is an observed limit reset in epoch milliseconds (a nonnegative
  safe integer). Claude reads it only from a rejected `rate_limit_event` in
  that turn and converts the runtime's epoch seconds to milliseconds. It never
  derives a reset from retry delays. pi reports no reset time, so omits it.
  Absent means unknown; a reported past reset remains the observed timestamp.
- **One failure is reported once.** It rides the turn's terminal frame, and
  no other frame of the turn carries it. A diagnostic `error` sent before the
  `result` does not carry it. A consumer that shows both the diagnostic and the
  terminal failure must show them as one.
- **A partial answer is kept.** Text streamed before the failure stays the
  turn's text. `usage` and `costUsd` on a failed turn are what the turn spent,
  counted once.
- **`retry`** fields are present only when the runtime reported them.
  `detail` on the same frame says the same thing in words ("Retrying
  (attempt 2 of 10) in 5s after rate_limit, HTTP 429"), for a client that does
  not read `retry`.
- **Replay** carries `failure` on the assistant message the failure ended,
  after any partial answer, with the failure's text removed from `content`.
  The host retains the live terminal failure in its own UI database and joins
  it before inserting local exchanges or classified blocks. The key is the
  session, backend and assistant ordinal in that backend's normalized history,
  observed after the turn settles; it is not a text hash or host turn count.
  An ordered transcript-prefix digest and exact fallback failure text guard
  the position against changed transcripts. Identical failure texts at separate
  positions keep their own class, status, message, `authAction`, observed
  `attempts` and `resetsAt`. Reconnect
  history waits for the in-flight write; metadata survives host restart.
  A turn with no new stored assistant, or a read/write failure, retains the
  backend fallback rather than relabeling an older answer. Sessions without
  host records also retain that fallback. Claude recognizes its runtime's
  `<synthetic>` API-error messages by wording: the fallback can be `unknown`,
  with status/auth action only where the text supplies them. pi replays its
  failed answer's text and omits attempts that pi retried.
- **Tolerance.** A client that does not know these fields behaves exactly as
  before. A client that validates with `@schlessera/brain-ui-sdk/schemas`
  drops an unreadable `failure` or `retry` and keeps the frame, because the
  frame is a turn's terminal. An unreadable `attempts` or `resetsAt` is dropped
  independently while keeping the rest of the failure and its frame.

<a id="turn-stops-additive-in-0450"></a>

### Turn timeouts and runtime stop notices (additive in 0.45.0, #3356)

```
result.outcomeDetail?: "host_timeout"                 // on outcome: "cancelled"
status.detail?: "Turn timed out"                      // on the same turn's status: "cancelled"
SessionHistoryMessage.runtimeNotice?: RuntimeNotice   // on an assistant message
RuntimeNotice = { cause: "aborted" | "unspecified", message }
HOST_TIMEOUT_OUTCOME_DETAIL = "host_timeout"          // exported from @schlessera/brain-ui-sdk/protocol
```

- **`host_timeout`** says the host's hard elapsed-time turn limit ended the
  turn. It is set from the timeout itself, never inferred from an aborted
  signal: a cancel someone asked for, a revoked principal, a budget or a
  journal stop never carries it. The turn is still `outcome: "cancelled"` and
  `isError: false`; a timeout is never reported as a success, and the field
  does not change what `"timeout"` means under `outcome: "error"`. The limit
  counts the time a question waits for the user and is neither paused nor
  restarted by one. Pending questions are drained at the deadline, and a later
  answer gets `ask_answer_receipt` `closed`/`ended`.
- **`runtimeNotice`** is what the agent runtime itself wrote into the
  transcript when a turn stopped, as opposed to anything the model said. The
  Claude backend recognises it by the runtime's `<synthetic>` model and its
  own constant texts: `No response requested.` (`unspecified`) and
  `API Error: Request was aborted.` (`aborted`). The same words from the model
  or the user stay their text. The notice's text is not repeated in
  `content`, which holds the partial answer before it. A message that carries
  a `failure` does not also carry a notice, and the same notice observed
  twice on one message is one notice. Neither cause says who stopped the
  turn or whether earlier tool calls took effect. A replay's turn-position
  digests hash the notice where its text used to be, so failure and turn
  records written before this change still join.
- **Tolerance.** A client that does not read these keeps showing a
  cancelled turn, and a notice-only assistant message as an empty one. A
  client that validates with `@schlessera/brain-ui-sdk/schemas` drops an
  unreadable `runtimeNotice` and keeps the message.

<a id="host-stops-additive-in-0450"></a>

### Host stops (additive in 0.45.0, #4565)

```
result.outcomeDetail?: "host_stop:<cause>"            // on outcome: "cancelled"
status.detail?: "Stopped by the host"                 // on the same turn's status: "cancelled"
tool_result.hostStop?: HostStopCause                  // on a tool the host cut short
HostStopCause = "safety_recording" | "change_journal" | "approval_record" | "inbox_share" | "egress_record"
HOST_STOP_CAUSES, HOST_STOP_OUTCOME_DETAIL_PREFIX = "host_stop:",
hostStopOutcomeDetail(cause), hostStopFromOutcomeDetail(detail)   // exported from @schlessera/brain-ui-sdk/protocol
```

- **A host stop** is the host itself ending a turn because something it must
  keep for that turn failed: its safety checks, its change journal, an
  approval's outcome, the chat's inbox shares or its network requests could
  not be recorded. Like a
  timeout it is set by the owner that stopped the turn, never inferred from an
  aborted signal, and never over a cancel or a timeout that ended the turn
  first. The turn stays `outcome: "cancelled"` and `isError: false`.
- **`tool_result.hostStop`** marks the result of a tool that was still
  running when the host stopped its turn. Display only: `output` is still the
  runtime's own text, which the model received as written. For a Claude turn
  that text reads as the user refusing the tool; a client shows the host's
  stop instead.
- **Activity.** The turn's run ends `outcome: "error"` with a reason naming
  the cause (`Stopped by the host: …`) where it used to end `timeout`. A
  journal stop the turn's own journal raised keeps the journal's words on the
  run instead. The interrupted tool's span records the cause's
  `Stopped by the host: …` reason instead of the runtime's text. A host stop no longer records `timeout`; the host's elapsed-time
  limit and a runtime's own `max_turns` or `max_budget` stop still do, and
  `timeout` keeps its meaning.
- **Apify.** Actor runs that a host-stopped turn started and that are still
  running when the turn tears down are stopped with the ledger note
  `stopped:host_stop`, not `stopped:timeout`. A run whose own polling sees the
  aborted signal first keeps its existing `stopped:cancelled` note.
- **Governance.** A `policy_confirm` event whose confirmation was pending when
  the host stopped the turn records `decision: "host_stopped"`, not
  `timed_out`. The value is new, so the kind's `schema_version` is now 2;
  stored version 1 rows keep their version and never carry it. Only the host
  sets it: a backend's own `host_stopped` before any host stop is recorded as
  `declined`. Its lifecycle record ends `error` with the host-stop reason.
- **Attestation.** Only the host sets these: a backend's own
  `tool_result.hostStop` or `host_stop:` result detail is dropped.
- **Tolerance.** A client that does not read these shows a cancelled turn and
  the runtime's tool text, as before. A cause it does not know is still a host
  stop: `hostStopFromOutcomeDetail` returns `null` for it. A client that
  validates with `@schlessera/brain-ui-sdk/schemas` drops an unreadable
  `hostStop` and keeps the result.

<a id="manual-retry-receipts-additive-in-0400"></a>

### Manual retry receipts (additive in 0.40.0)

```
result.retryOfTurnId?: string
SessionHistoryMessage.retryOfTurnId?: string
client → { type: "retry_turn", sessionId, failedTurnId, requestId }
client → { type: "retry_status", sessionId, requestId }
server → { type: "retry_receipt", sessionId, requestId,
           state: "accepted" | "refused" | "unknown", message?,
           text?, attachmentCount?, source? }
```

A handle identifies the latest failed turn whose original request the host
retains. It is absent when that request is unavailable, another input was
accepted, native follow-up injection made it ambiguous, or an unclassified
failure already received one manual retry. Historical cards cannot resend.
The host binds eligibility to the original principal and session. It retains
only one eligible request per session in the UI catalog, including original
image bytes, client options and the effective prompt. The next accepted
input removes those bytes; deleting the catalog session cascades them.

Retry starts a distinct turn in the same session. Prior actions may run
again: this is no rollback or guarantee against repeating tool effects.
Before dispatch the host atomically consumes eligibility and persists a
receipt. Repeating the same request id returns its receipt without executing
again. `accepted` means accepted for dispatch, not successful execution; a
host interruption can occur after recording it and before execution.
`refused` means this request was not dispatched. `unknown` means the host
cannot confirm its delivery, not that it was never sent.

Only the initial acceptance carries `text`, `attachmentCount` and `source`
for the client's new user row; receipts retain no prompt or image bytes.
After a lost acknowledgement, clients query `retry_status` with their stored
request id and reconcile accepted delivery through `session_resume`.
They must not blindly resend an unconfirmed request. Receipt lookup is bound
to the caller and session; another principal receives `unknown`.
Unreadable optional handles are dropped while preserving the failure frame.
Older peers ignore these additions and show the failure without Retry.

<a id="cross-backend-handoff-additive-61"></a>

### Session handoff (additive, #61, #1621)

A session never changes backend. A handoff to any available profile, including
one on the source's own backend, creates a new linked session seeded with a
reviewed summary and brain-file references
([decision](../decisions/session-handoff.md)).

The 2026-10-11 ruling on #1621 removes the same-backend refusal: this is
**additive behavior**, shipped in a minor. It adds no wire fields and changes
no message shapes. A same-backend handoff always creates a distinct session;
it never resumes or mutates the source session.

```
HANDOFF_MAX_CHARS = 4000            HANDOFF_MAX_REFERENCES = 8
HANDOFF_DRAFT_MESSAGES = 6          HANDOFF_REFERENCES_HEADING = "References:"
chat_message.handoff?: { handoffId, sourceSessionId, references: string[] }
client → { type: "handoff_prepare", handoffId, sourceSessionId, turns }
client → { type: "handoff_prepare_cancel", handoffId }
client → { type: "handoff_status", handoffId }
server → { type: "handoff_draft", handoffId, state: "ready" | "failed" | "cancelled",
           text?, message?, runId?, costUsd? }
server → { type: "handoff_receipt", handoffId, state: "created" | "pending" | "none",
           sessionId? }
MessageSource adds "handoff"
ChatSession.handoffFrom?: { sessionId, title, backendId?, afterTurns? }
```

- **Creation.** `chat_message.handoff` is honored only on a message without
  `sessionId`, attachments, files or local exchanges, with nonempty `text` of
  at most `HANDOFF_MAX_CHARS` and a `providerId` naming an available profile
  on any backend, including the source's. `handoffId` matches `[A-Za-z0-9_-]{8,128}`. Before anything
  starts, the host checks that the source session is in its catalog and that
  every reference is an existing browseable brain file (contained, no dot
  segment, no database or lockfile). Any failure is an `error` frame with code
  `HANDOFF_REJECTED`, the request's `requestId` and a readable `message`; no
  session or turn exists. Otherwise the destination starts through ordinary
  routing and permissions as a new session, with `source: "handoff"`. Its
  first user message is exactly `composeHandoffText(text, references)`: the
  text, then a blank line, `References:` and one `- path` line per reference
  (none when there are no references). `parseHandoffText` splits it back.
- **Idempotency.** `handoffId` is a unique key on the destination. A repeated
  key whose destination exists answers `handoff_receipt` `created` with that
  `sessionId`; one whose creation is still in flight answers `pending`.
  Neither starts a session or turn. `handoff_status` answers the same receipt
  without creating anything; `none` means nothing exists for the key, so a
  retry with the same key is safe. A refused or failed creation leaves `none`.
  `session_info` for the destination echoes the request's `draftId` and
  `requestId` as for any new conversation.
- **Preparation.** `handoff_prepare` runs one model summary of the first
  `turns` turns of the source (its replayed history up to, not including, the
  next user message) on the source session's own
  backend and stored profile. The run is nonpersistent and toolless (the
  autonomous turn posture with no allowed tools), creates no session, and
  answers only the requesting connection. Its `handoffId` names the run; the
  matching `handoff_draft` carries it back, and `handoff_prepare_cancel`
  stops it. A running preparation counts against the host's concurrent-session
  cap for every admission, including ordinary chat and retries, until its
  backend run has unwound. `ready` carries the summary, at most `HANDOFF_MAX_CHARS`.
  `failed` (including a backend without autonomous-turn support, a busy host
  or a timeout) and `cancelled` carry none. Closing the connection aborts its
  runs. Activity records it as a run named `handoff preparation` on the source
  session; its cost joins the source's `totalCostUsd` without adding a turn.
  `costUsd` is absent when unknown and never reported as zero for an unknown
  price.
- **Links.** `GET /api/sessions` sets `handoffFrom` on a destination:
  the source id, its title, its backend when known, and `afterTurns`, the
  number of source user messages (turns) when it was handed off (absent when
  unreadable). Both boundaries count turns because a live client and a replay
  may split one reply into different numbers of assistant messages. A source's forward links are the sessions naming it.
- **Nothing transfers.** No native history, pending approval, remembered grant
  or running work moves to the destination, and creating it grants no tool
  permission. The source's history, backend, accounting and usability are
  unchanged.
- **Tolerance.** Older hosts ignore the field and frames: a handoff
  `chat_message` starts an ordinary new chat, and the client receives no
  `handoff_*` frame. Older clients drop the new frames, read `source:
  "handoff"` as absent and show the first message as text.

<a id="unavailable-profiles-additive-1044"></a>

### Unavailable profiles (additive, #1044)

A backend may report profiles it is configured with but cannot run now
(ruled 2026-10-06 on #1044: a separate optional roster, closed reason enum).

```
PROFILE_UNAVAILABLE_REASONS = ["needs-credentials", "unsupported-configuration"]
AgentBackend.listUnavailableProfiles?(): { id, label, reason }[] | Promise<…>
GET /api/providers → { providers, backends, unavailable?: { id, label, reason, backendId }[] }
```

- **Apart from the roster.** `providers` and `listProfiles()` keep meaning
  "runnable now"; routing, the handoff resolver and every existing consumer
  are unchanged. An unavailable id is never a valid `providerId`. The member
  is optional on the existing `AgentBackend` interface, not a new seam; a
  backend without it reports none. Claude reports a profile whose required
  environment key is missing as `needs-credentials`. pi lists every configured
  profile, except when its configuration would fail every managed turn
  (#3658, additive): with extension discovery opted in and any extension or
  loading error, or with a configured package that is not installed, the
  hosted module lists none and reports each as `unsupported-configuration`.
- **Closed reason.** The host keeps only `id`, `label` and a `reason` in
  `PROFILE_UNAVAILABLE_REASONS`, adds the reporting `backendId`, drops any
  other entry and filters hidden profiles. No backend free text, such as a key
  name, reaches the client, which owns the copy (`needs credentials`) and shows
  a reason it does not know generically. A new reason is an additive change.
  A backend whose report throws reports none; the roster is unaffected.
- **Tolerance.** `unavailable` is absent when empty, so the response is
  unchanged for hosts with nothing to report. Older clients ignore it. The
  handoff sheet lists these profiles on other backends, disabled, with their
  reason ([decision](../decisions/session-handoff.md#profiles-that-cannot-run)).

<a id="tool-resolution-receipts-additive-957"></a>

### Tool resolution receipts (additive, #957)

```
server_hello.capabilities.toolResolution: true
client_hello.capabilities.toolResolution?: boolean
server → { type: "tool_resolution", toolUseId, sessionId?, turnId?,
           outcome: "granted" | "denied" | "expired" | "unknown",
           channel?, reason? }
```

Sending `tool_denial` is not confirmation of a denial. A host that advertises
`toolResolution` sends `tool_resolution` only to connections whose
`client_hello` declared the same flag; a client that does not declare it
receives exactly the frames it received before. `turnId` is the turn that
raised the request.

- **granted** / **denied** — a card or reply settled the request. Every
  opted-in connection is told, including the one that answered. `channel` is
  the decision's channel.
- **expired** — the turn ended first (cancel, timeout, session end) and
  resolved the request itself. No `tool_result` is required or implied; a
  client clears the card on this frame. `reason` is the host's reason.
- **unknown** — a reply matched nothing the host holds: the id was never
  pending, its outcome was evicted, or the reply's `turnId` names a different
  turn (a stale echo from before a reconnect). It never applies the reply to
  a replacement request.

A `tool_approval` or `tool_denial` that applies to no pending request is
answered to its sender with the settled outcome when the echoed turn matches,
and `unknown` otherwise. A spoken denial that loses to a card grant is
therefore told `granted`; the grant is never undone or reported as refused.
A voice-attributed grant is still refused and produces no resolution: the
request stays pending and its card is re-sent. The host retains the last 512
settled outcomes. Approval and denial semantics are otherwise unchanged.

<a id="live-conversation-additive-957"></a>

### Live conversation (additive, #957)

A separately registered live-conversation provider runs a bidirectional voice
session beside dictation, whose `SpeechProvider`, `AsrClient` and
`/api/voice/session` keep their meaning. The [decision](../decisions/live-conversation.md)
and [specification](../investigations/live-conversation-investigation.md) give the reasoning;
this section is the contract. The host owns semantic commit, admission, the
agent backend, tools, permissions, cancellation and every identity. Provider
text, native call ids and generated speech are evidence, never authority.

**Registration and discovery.** `CreateAppOptions.conversationProvider?:
LiveConversationProvider` (`@schlessera/brain-ui-server`) registers one
provider by value; it is validated at startup and an invalid one throws.
`conversationProviders` registers several, and the
[live-service selection](#live-service-selection-additive-3616) below says how a
Start chooses among them. Only with at least one does `server_hello` carry
`capabilities.liveConversation: true`. Without
one, every `conversation_*` frame is answered with `error` code
`CONVERSATION_UNAVAILABLE`. No existing frame, route or rev-3 rule changes,
and these additions do not change `PROTOCOL_REV`.

```
client → { type: "conversation_start", requestId?, conversationId?, sessionId?, agentProviderId? }
client → { type: "conversation_audio", conversationId, epoch, utteranceId,
           sequence, rate, pcm }
client → { type: "conversation_endpoint", conversationId, epoch, utteranceId }
client → { type: "conversation_commit", conversationId, epoch, utteranceId,
           requestId, text }
client → { type: "conversation_playback", conversationId, epoch, outputId,
           playback: "played" | "discarded" | "unknown", playedSamples? }
client → { type: "conversation_stop", conversationId, resumable? }
server → { type: "conversation_opened", requestId?, conversationId, epoch, sessionId?,
           agentProviderId?, providerId, capabilities, disclosure, limits,
           resync: { work, outputs } }
server → { type: "conversation_closed", requestId?, conversationId, epoch, reason, message? }
server → { type: "conversation_event", conversationId, epoch, event }
server → { type: "conversation_work", ...ConversationWorkReceipt }
server → { type: "conversation_output", conversationId, ...ConversationOutputRecord }
server → { type: "conversation_permission", conversationId, epoch, sessionId,
           turnId, toolUseId, toolName, announce }
```

<a id="live-service-selection-additive-3616"></a>

### Live-service selection (additive, #3616)

A host registers one live service (`conversationProvider`, a list of one) or
several (`conversationProviders`), plus an optional
`defaultConversationProviderId`. The brain owner saves a brain-wide default
through [`/api/settings/voice`](../http-api.md#live-conversation-service-default).
"Usable" means registered at boot; nothing probes a credential. A Start without
a pick uses the saved default only if it is usable (a saved but unusable
default means no service, never a fall-through), then the host default only
when nothing is saved, then the single registered service only when nothing is
saved, else none.

```
server → server_hello { …, conversationProfile?, conversationProfiles: ConversationProfile[],
           liveDefault: { saved: string | null, savedUsable, effective: string | null,
                          source: "saved" | "host" | "only" | "none" } }
server → { type: "live_settings", liveDefault, conversationProfiles }
client → { type: "conversation_start", …, disclosed, providerId? }
server → { type: "conversation_opened", …, providerId,
           providerSource?: "change" | "saved" | "host" | "only" }
```

- `conversationProfiles` lists every registered service in registration
  order, and `liveDefault` says how a Start resolves one. Both are present
  exactly when `liveConversation` is.
- `conversationProfile` is present **only when `liveDefault.effective` is
  non-null**, and is that service's profile. A single-provider host therefore
  sends exactly what it sent before. A client that reads only this field shows
  live conversation as unavailable on a multi-service host with nothing
  effective (maintainer ruling R1); there is no legacy fallback.
- `live_settings` goes to every open connection after a save, with the same
  two fields. It never retargets a running conversation. Clients that predate
  it drop it as an unknown frame (`parseServerMessage` reports it; nothing
  else changes).
- `conversation_start.providerId` names the service the client disclosed: the
  effective one or a one-time pick. The host opens a provider only when
  `providerId === disclosed.providerId` and the id is registered; otherwise it
  answers `CONVERSATION_DISCLOSURE` and opens nothing. Without `providerId` a
  new Start uses the effective service and is refused the same way when there
  is none. A resume of a known `conversationId` keeps the service the
  conversation opened with, with or without `providerId`; naming another is
  refused. The disclosure echo is rechecked after the history reads, so a
  default changed on another device in between refuses a Start that named no
  service.
- `providerSource` says how the conversation's service was chosen: `change`
  for a pick that differs from the effective service, otherwise the
  resolution it came from. Older hosts omit it.
- No frame carries a credential, key presence or endpoint.

**Capabilities are evidence.** `capabilities` has seven keys —
`nonblockingWork`, `manualEndpoint`, `finalTranscript`,
`remoteOutputCancelAck`, `exactPermissionSpeech`, `echoIsolatedInput`,
`outputWordAlignment` — each `supported`, `unsupported` or `unproven`. Neither
the host nor a client promotes `unproven`. `disclosure` names the voice service
and model and one to sixteen destination statements, shown before capture.

The shipped client requires both `server_hello.capabilities.liveConversation`
and `conversationPause`. The latter advertises resumable stop and opening-request
correlation (#960). It sends a unique `requestId` on each start; the host echoes
it on `conversation_opened` and `conversation_closed` for that opening attempt,
including a failed open. Existing clients may omit it. A late opening from an
abandoned view is closed without opening its microphone, then any newer entry
can start. An `agentProviderId` selects the independently configured agent
profile for a new chat only; it is echoed on `conversation_opened`. Resuming a
chat or conversation never changes its pinned backend. The voice provider's
`providerId` remains separate.

**Retained chat validation (additive, #3176).** A browser-retained `sessionId`
is not proof this host still has that chat. Before `session_resume` acknowledges
it, and before live conversation starts or resumes against it, the host joins
pending catalog writes and rechecks authorization. If neither the catalog nor
the existing bounded recovery lookup knows it, the host returns `error` with
`code: "SESSION_NOT_FOUND"` and that `sessionId`, without `session_info`, empty
history, a provider opening or task admission. A failed lookup remains
`SESSION_LOAD_ERROR`, not proof of absence. Validation errors rejecting a live
opening echo its `requestId`; independent history-read errors do not consume a
pending opening. A retired entry stops any late provider opening before retry.
A matching rejection settles its retired request across chat/entry changes,
allowing an already explicit replacement entry to open without granting capture.
Normal resume still supports imported
backend history; imported-only history without a registered task/profile binding
is refused for live work with `CONVERSATION_STORAGE`, without inventing a chat.
The client stops that chat's voice entry and offers explicit **New conversation**
through its restoration view, retaining unsent drafts. It never creates a
replacement chat or resends previous work merely because recovery was offered.
Unbound new-chat entry and known registered chats keep their existing paths.

**Identities and epochs.** The host mints `conversationId`. Each
`conversation_start` opens a new `epoch`, starting at 1; resuming an existing
id (same principal) after a disconnect or restart opens the next. The new
epoch's `conversation_opened` is followed, before any event of that epoch, by
one `conversation_work` per retained receipt and one `conversation_output` per
retained output record; `resync` gives both counts. One record per frame keeps
each one whole under the per-frame cap. Nothing is resubmitted, re-executed or
re-announced, and capture restarts explicitly. Frames for an ended epoch are
dropped; a commit for one is refused. One connection holds one conversation;
resuming it from another connection ends the first one's epoch with
`replaced`. An id this principal cannot resume is answered with `error` code
`CONVERSATION_UNKNOWN`. The client mints `utteranceId` and a per-conversation `requestId`.

**Reviewed admission (without contextual negotiation).** Audio, endpoints, recognized
fragments and provider work requests never run anything. `conversation_commit`
creates host work only for an utterance this epoch received audio for, with
at least one recognized fragment not attributed to the assistant, and not
already committed. The committed `text` is what the agent receives. A
repeated `requestId` replays its receipt and never queues again; once its
receipt is evicted, the id is refused instead. A conversation remembers 4,096
admitted ids and then refuses further commits: start a new conversation. A provider's
advisory work request binds to committed work of the same epoch: one naming
its utterance binds to that utterance's work in any state, and if the result
already went out without a handle the same result is returned again with it;
one naming no utterance remains unbound and never borrows other work. One request holds one handle: a further
request naming an utterance whose work already holds one is dropped. The
handle is only the token the result is returned with. An utterance id an epoch has evicted stays retired: audio for
it closes the epoch with `correlation` rather than starting it over.

**Execution.** Work runs through the ordinary chat path with
`source: "voice-conversation"`, `requestId` and the conversation's chat
session (the first commit creates one when `conversation_start` named none).
One conversation submits one request at a time, so its work never becomes
parallel turns of one session. Host work always runs as its own turn, never a
native follow-up, so its result has its own turn identity; for the same reason
a typed message arriving while a host-work turn runs queues as the next turn
instead of joining it, even on a `followUp` backend. A `cancel` for the
session, and any cancellation of the running request (a cancel without a
session id, host shutdown, a timeout), also cancels the conversation's
committed work that was not yet submitted. A new turn uses the same ordinary
backend/session/principal policy as typed work: selected backend profile,
interactive governance policy and session preference, normal tool/application
policy, screen permission cards, journal and supported recovery. It does not
set `posture: "voice"`, `enforceAllowedTools` or `noGrantSurface` merely because
its source is live conversation. Both speech providers share this host path.
Voice modality alone neither grants an operation nor denies/prompts for an
otherwise permitted one. Protected paths, writer boundaries, egress, budgets,
scope and cancellation retain their ordinary enforcement. Message source stays
`voice-conversation`; shared policy does not relabel recognition as typed input.

A failed host-work turn offers no client Retry handle (`retryOfTurnId`): a
client retry cannot restore its request/native binding, and must not replay an
effect automatically. Backend `startTurn`, the session queue and the permission
bridge retain their ordinary behavior. Spoken approval and uncertain recognition
cannot settle a pending card; authenticated screen approval remains required.

**Compatibility (2026-10-28, #3070/#3071).** This is a documented pre-1.0
breaking minor: live-conversation host work previously forced the narrower
voice posture and no-grant surface. Hosts relying on that implicit restriction
must express their intended ordinary task policy. No new flag or separate voice
policy declaration is required. The automatic-admission and native-binding
supersession is authorized by #3070 but not yet implemented here; the semantic
commit admission/correlation behavior above still describes shipped code.

Explicit `StartTurnRequest.posture?: "voice"` remains an experimental restricted
backend request, distinct from message source. It asks for the declared voice
allowlist. `assertTurnPosture` requires `enforceAllowedTools` and
`noGrantSurface`, and refuses autonomous combinations. Claude enforces
`VOICE_ALLOWED_TOOLS`; Pi safely rejects this explicit restricted request.
Ordinary-policy live host work requests neither, and therefore uses Pi's
ordinary supported execution path. Ignoring an explicit restriction is forbidden.

**Receipts and provenance.** `ConversationWorkReceipt` carries
`conversationId`, the commit `epoch`, `utteranceId`, `requestId`, `turnId?`,
`sessionId?`, `state`, `delivery`, `recognized` (the utterance's original
fragments joined in sequence order), `submitted` (the committed text) and
`reason?`. `state` is `queued`, `running`, `completed`, `cancelled`, `error`
or `refused`. `delivery` is `pending`, `returned` (the provider accepted the
result) or `discarded`. Recognized, submitted and generated text are separate
facts: `input_fragment` events carry original recognized text, finalization
(`interim` / `final` / `unknown`), certainty (`known` only with a calibrated
`confidence`) and origin (`user` / `assistant` / `unknown`);
`output_transcript` is generated text, not a record of what was heard.
`ConversationOutputRecord` keeps an output's `epoch`, generated text, the
client's `playback` evidence and optional `playedSamples`; output ids are
scoped to their epoch, and playback for an ended epoch is dropped. Completion is the
host terminal receipt plus local playback drained or discarded; provider
generation end is a separate fact.

**No stale result.** The host returns a result to the provider only when the
work `completed` or failed with `error`, its epoch is still live, the
conversation is still attached, and the provider has not withdrawn the
request. Cancellation, a host timeout (state `cancelled`, reason
`Turn timed out`), withdrawal, epoch replacement, stop and disconnect all
leave the host outcome in place with `delivery: "discarded"`. A result
handed to a provider that had not acknowledged it when its epoch ended is
discarded too; a late acknowledgement does not change that. Work queued
behind a session start whose routing fails settles as `error`, and so does a
turn that ends with only an `error` frame and no `result`. `conversation_stop` and an ended epoch cancel committed work
that has not been submitted yet; submitted work keeps running as an ordinary
chat turn.

With `resumable: true`, stop closes and aborts only the current speech epoch,
then detaches and retains the conversation for an explicit start/resync with
its identity. It opens no replacement microphone or provider session. Retained
work/output receipts and once-only permission announcement identities survive;
old results are never narrated into the replacement epoch. Without this flag,
stop remains final and deletes the conversation. The owning principal may
finally stop its own detached conversation; it cannot stop another principal's
or another connection's attached conversation. Hide and local reply cut use the
resumable form; Leave uses final stop. These operations preserve the existing
queued-work cancellation and running-work behavior above.


**Permissions.** `conversation_permission` lists a request pending in the
conversation's session. `announce` is true at most once per
`(sessionId, turnId, toolUseId)` for the conversation's lifetime, across
epochs, and only when `exactPermissionSpeech` is `supported`. Neither
provider text nor a native handle can settle a request; spoken grants remain
refused, and refusals use `tool_denial` with `channel: "voice"` and the
outcomes above.

**Bounds** (`CONVERSATION_LIMITS`, published on `conversation_opened`):

| Limit | Value | Over the limit |
| --- | --- | --- |
| `maxAudioChunkBytes` | 65,536 decoded bytes of PCM16 per chunk | client frame refused (`PARSE_ERROR`); provider chunk closes the epoch, `correlation` |
| `maxUtterances` | 16 per epoch; an ended or committed one is evicted first | epoch closed, `backpressure` |
| `maxFragmentsPerUtterance` | 128 | epoch closed, `backpressure` |
| `maxFragmentChars` | 2,000 per fragment | provider event refused, epoch closed `correlation` |
| `maxUtteranceChars` | 16,000 recognized characters per utterance, fragments joined | epoch closed, `backpressure` |
| `maxGeneratedChars` | 16,000 generated characters per output record | record truncated |
| `maxCommitChars` | 8,000 | frame refused (`PARSE_ERROR`) |
| `maxQueuedWork` | 4 per conversation, running included | commit receipt `refused` |
| receipts | 64 per conversation; a final one is evicted first | commit receipt `refused` while 64 results await the provider |
| `maxPendingNativeRequests` | 8 unbound provider requests | epoch closed, `backpressure` |
| `maxFactChars` | 4,000 per returned result | facts truncated |
| `maxOutputs` | 32 output records; the oldest is evicted | — |
| `maxConversationsPerConnection` | 1 | `error` `CONVERSATION_LIMIT` |

Audio is mono PCM16 at 8–48 kHz. `sequence` starts at 0 in every epoch and
increases by exactly one per chunk. A missing or out-of-order chunk, audio for
an ended utterance, or an endpoint or fragment for an utterance the epoch never
received closes the epoch with `correlation`, so lost audio is never a silent
gap. Audio frames share the connection's ordinary frame metering (the
`BRAIN_UI_WS_RATE` budget), so send chunks of about 100 ms or more. Any frame
metered away on a connection holding a conversation ends its epoch with
`backpressure`, because it may have been audio, an endpoint or a commit. Host teardown closes every provider session. A host retains up to 16 conversations for resumption and 64
receipts per conversation. `conversation_closed.reason` is `stopped`,
`replaced`, `disconnected` (not sent: the socket is gone), `provider_closed`,
`provider_error`, `backpressure`, `correlation` or `refused`. A disconnect
leaves the conversation resumable.

**Provider seam.** `LiveConversationProvider` (`@schlessera/brain-ui-sdk/server`)
has `id`, `capabilities`, `disclosure` and `open(scope, { signal, resync })`,
returning a `LiveConversationSession`: `events` (an async iterable of the
closed `LiveConversationEvent` union), `appendAudio`, `markEndpoint`,
`returnWork(ref, result)` and `close()`. `resync.work` is context, not a
request to resubmit. `ConversationWorkRef` carries the scope, `utteranceId`,
`turnId`, `requestId` and the bound `nativeHandle?`; `ConversationWorkResult`
is `{ outcome: "completed" | "error", facts, delivery: "quiet" | "when-idle" }`.
Every event carries its scope and is validated by `parseLiveConversationEvent`
before the host reads it; an event for another scope is ignored and an
invalid one closes the epoch. `assertLiveConversationProvider` and
`assertLiveConversationSession` are the registration checks. Client
capture/playback and live qualification remain separate from this host contract.

**Retained host results (additive, #3141).** The experimental SDK
`ConversationResync` gains optional `results`, an array of
`{ conversationId, epoch, requestId, turnId, facts }`. Existing providers may
ignore it; callers omitting it retain receipt-only behavior. No client frame,
wire schema, protocol revision, capability or receipt field changes. Result
text stays host-only until supplied as historical input to a new provider
session; `conversation_opened.resync` remains counts, not result text.

The host retains completed backend text independently of generated voice
paraphrases, original delivery acknowledgement and local playback. Each result
keeps the existing 4,000 UTF-16 character bound (the live host uses prefix plus
ellipsis); at most 16,000 characters survive per conversation. Oldest admitted
completed results are evicted whole when this budget is exceeded. Receipt
eviction also removes their result text; identity tombstones remain. No backend
transcript is loaded to fill an absent or evicted result. In-progress, cancelled,
error, refused and unknown outcomes supply state/reason only, never successful
result facts. A completed effect with discarded or unknown delivery still has
historical facts; that does not establish original speech, acceptance or
comprehension.

Both first-party adapters join facts only to an exact conversation/epoch/request/
turn receipt from an earlier epoch, bound the input again and serialize it as
historical data in the new session's user input. They send no old native response
or executable task. Resync never changes earlier provider messages or repeats
work. Host authorization and principal/conversation ownership checks govern
resumption; native IDs may repeat in a later epoch without sharing task facts.

**Startup context bounds (compatibility correction, #3200).** Each first-party
adapter bounds this historical block in exact serialized UTF-8 bytes, framing
included, and builds it once per epoch: Gemini 24,000 bytes with at most 16,000
bytes of serialized result strings, GPT 7,500 bytes with at most 5,000. These are
engineering estimates. GPT documents an 8,192 rendered-token startup input with
no public tokenizer, exact count or overflow behavior, so its ceiling is headroom
rather than a proven token bound, and a provider rejection still fails the open
with the fixed readable error; there is no retry and no start without this
context. A block the previous formatter produced within both ceilings is sent
byte for byte, including the #3141 aggregate retention above. Otherwise selection
uses these byte ceilings alone, replacing the 16,000-character aggregate budget,
and takes outcomes newest first. An outcome whose whole result does not fit keeps
its request and state with `resultOmitted: true`; a joined result is never cut or
silently blanked. The inherited 4,000-character per-result bound still applies.
When an outcome cannot fit even without its result, older outcomes are dropped
and the block leads with `{ "omitted": "older_outcomes" }`. Gemini setup adds
`historyConfig: { initialHistoryInClientContent: true }` only when the block is
non-empty and seeds it as one `clientContent` with `turnComplete: true` after
`setupComplete` and before any realtime input; without context the setup is
unchanged. No SDK type, client frame or wire schema changes. Actual provider
acceptance of these ceilings and of `historyConfig` is qualified under #961.

Internal UI database migration `070_conversation_result_facts.sql` adds nullable
`conversation_tasks.result_facts`. Existing rows recover without result context;
new writes persist only completed, bounded text under the task's stored identity.
Recovery applies the same budget and identity checks and preserves unknown
acceptance after a pending delivery. This is an additive minor SDK change and
internal storage upgrade; it changes no legacy client's required input.
Provider semantic recall, actual audibility and device qualification remain
separate evidence through #961/#3131.

**Gemini adapter (additive, #958).**
`createGeminiConversationProvider(apiKey: string): LiveConversationProvider`
is exported by `@schlessera/brain-ui-server`. Pass it explicitly as
`CreateAppOptions.conversationProvider`; no environment auto-selection or new
credential discovery is added. The fixed configuration is Gemini Developer API
v1beta BidiGenerateContent, `gemini-3.8-live`, Kore, mono PCM16 input at 16 kHz
and output at 24 kHz. It waits for `setupComplete`, uses manual activity and
one `NON_BLOCKING` advisory `host_task`; it never executes vendor tools.
Host results preserve native IDs, use top-level `SILENT` or `WHEN_IDLE` and
`willContinue: false`. Pending work does not block input or the ordinary chat
bridge's progress, questions and permission controls. A native handle is never
bound to the most recently captured utterance just because it arrived then.

A transcription `finished` marker closes input attribution; model
`turnComplete` does not. Without that marker, the adapter refuses a second
utterance and ends the epoch visibly rather than attributing delayed input to
it. This marker is not calibrated certainty or a semantic commit: input origin
and certainty remain unknown, requiring review. Native cancellation withdraws
publication, not completed host effects. Aborted/replaced epochs and consumed
or withdrawn handles cannot publish later results. Reconnection opens a new
session and sends bounded historical host outcomes as context only.

Exact permission speech, acoustic echo isolation, word alignment, calibrated
certainty and remote cancellation acknowledgement remain unproven. The local
transport tests do not certify a live handshake or audible/device behavior;
#961 gates activation. Provider errors and setup failures use fixed diagnostics
that never echo credential-bearing URLs or remote error text. Events, frame
sizes, outbound buffering and native handle ledgers are bounded; malformed
frames, backpressure and disconnect end capture/admission visibly.

**GPT-Live adapter (additive, #959).**
`createGptLiveConversationProvider(apiKey: string): LiveConversationProvider`
is exported by `@schlessera/brain-ui-server`. Pass it explicitly as
`CreateAppOptions.conversationProvider`. It opens the primary Live API v1
server WebSocket with a server-owned Bearer header, starts `gpt-live-1`, mono
PCM16/24 kHz, marin, client delegation and `store:false`, then waits for
`session.started`. It does not substitute Realtime or Responses delegation.
`store:false` is not a zero-retention claim.

Native delegations are metadata only; the host's existing semantic commit and
backend bridge own execution, progress, tools and interactive questions. Input
and output remain independent of pending backend work. Audio commands carry
opaque client event IDs. A transcript echoed with `client_event_id` keeps that
original utterance identity even after another utterance starts. A missing
`client_event_id`, including on the first input or after historical resync,
emits `unassigned_input_fragment` instead of guessing a captured identity or
closing solely for omission. An explicit unknown client ID still closes.
Zero-duration appended text is not microphone input. Transcript fragments
have no finalization event and remain unknown certainty/origin, so automatic
semantic submission is unavailable.

`unassigned_input_fragment` carries `sequence` (starting at zero per epoch),
original `text`, and required `sessionInterval: { startMs, endMs }`: approximate
milliseconds from the provider session's start, **not** the capture PCM clock
or a turn boundary. The provider seam and `conversation_event.event` both
include this additive event. Exact fragments append in delivery order, without
inserted spaces. Duplicate provider event IDs are ignored. Late, overlapping,
out-of-order timeline intervals and gaps remain evidence, never captured-input
ownership, speaker certainty, completion, or permission authority. Host sequence
gaps close `correlation`. Recognition is separate from `input_fragment` and
cannot satisfy `conversation_commit` admission. Under #3177's retention
supersession, `maxFragmentsPerUtterance` and `maxUtteranceChars` bound transient
review/context caches, not lifetime capture or the archive. The host journals
exact observations before bounded review eviction in either task mode. The
client's volatile unassigned-recognition display may retain one extra fragment;
its review window stays bounded and reports rollover without stopping consented
capture or erasing archived evidence. Explicit review transfers only the retained
review window, never an implied complete reconstruction. Actual pending-write
or unsaved-buffer exhaustion remains a visible technical failure boundary.
Recognition retained across reconnect keeps its original epoch and session
intervals; old-epoch wire frames are ignored. Recognition is not replayed as
new input or seeded into provider history.

An uncorrelated native delegation emits `unassigned_delegation` with `handle`
and `offsetMs` on the same provider and wire event families. It never binds to
oldest/newest/running/next committed work and cannot receive a host result.
It is displayed as an unsubmitted advisory request, bounded by
`maxPendingNativeRequests` per epoch; capacity closes visibly. Explicit matched
delegations retain their existing work path. Explicit mismatches still close.

Recognized speech is readable by default in Chat's shared arrival timeline,
headed **Recognized speech**, separately from voice-service generated replies,
contextual host tasks and reviewed submissions. A compact, named qualifier control
exposes the actual original service and unverified-speaker/uncertain-word meaning
on hover and focus, with equivalent keyboard/tap access to readable details.
The same closed vocabulary distinguishes generated text, actual local playback
(or unknown/not-spoken remainder), host request/result evidence and restoration.
Restoration proves neither playback nor receipt by the currently selected engine.
One control covers each existing contiguous logical blurb, not every delta or
fragment; glyphs are decorative and metadata adds no live announcements.
An active details/legend reader retains at most its one canonical source row
in addition to the ordinary display window. Closing restores its opener; leaving
that reading row releases the temporary pin. Actual source removal closes the
surface onto a surviving transcript anchor, never a guessed newest reply.
Request and result actions reveal only their exact retained host identities.
Internal host instruction/JSON remains collapsed technical evidence, while readable
task state, exact request/result navigation, errors, consent and permission controls
remain visible. No permission, playback or provider capability is promoted by these
presentation changes (#3179).
The original #3050 slice added client presentation only. #3177 now retains
text evidence under the durable-dialogue contract below; it still creates no
authenticated user message, provider history or inferred input/output pairing.
Unassigned `(conversationId, epoch, sequence)` and captured
`(conversationId, epoch, utteranceId, sequence)` evidence have separate identity
namespaces. The React root's transitive client state adds `recognition` evidence,
`voiceDraft` provenance for the exact local draft revision, and optional source
identity metadata. These are additive TypeScript state fields, recorded in the
API report. #3177 separately adds negotiated archival fields and committed
host positions; the existing root-owned timeline remains the display projection.
Equal words and overlapping/late session intervals do not deduplicate
or reorder content. Exact deltas append without inserted spaces; after intervening
content a new arrival segment retains provenance. Duplicates do not append.
Empty finish markers stay in recognition details without an empty bubble; native
finish evidence is neither user finality nor permission authority. Timing unavailable
and approximate provider intervals retain their actual meaning.

Live review/context caches retain their existing fragment/character budgets
and clear on auth teardown. The separate #3177 archive retains exact observed
evidence, including provisional interim text, without promoting finality or
reconstructing recognition from generated speech/drafts. Draft transfer/Discard
affects the candidate; it does not erase the archive. UI windowing and transient
cache eviction are separate from durable retention. Canonical archive identities
survive adoption/reload; no new public shared deep-link guarantee is added. Both kinds of speech use the same Chat
window, reading order and tail-follow controls as backend entries. Host result
backlinks use exact request/turn evidence only and reveal retained windowed requests;
missing request evidence is labelled unavailable.

The optional review controls remain separate from task admission. “Review in composer”
leaves voice and appends the exact text to the existing voice review area,
preserving typed/captured draft text and prior review text. This explicit action
sends nothing, fabricates no correlated commit and never associates a native
handle. Repeating it cannot append the same retained stream twice. Subsequent
manual Send is a new reviewed chat request through the ordinary voice-review
path (`source: "voice-dictate"`), under existing host provenance/posture rules.
The client refuses transfer into a different chat; auth teardown clears the
retained recognition. Continuous spoken replies require none of these actions.

`markEndpoint` records the host's review boundary only; it sends no invented
provider commit or done command.

Host results use the original client `delegation_id` and bounded plain strings.
Each append is limited conservatively to 500 UTF-8 bytes, below the documented
500-token limit: preceding chunks use `session.thinking.append`, and an ordinary
when-idle result uses one final `session.commentary.append`. Quiet results use
only thinking appends. Commentary may paraphrase, and is never exact permission
speech; the client owns quiet-boundary playback. Repeated, aborted, replaced or
mismatched results reject without publication. Replay seeds only bounded
historical host context in a new session, never effects or old native handles.

Output has one stream identity per epoch, with no fabricated audio-done or
word alignment. Local playback cut and host cancellation remain independent of
remote acknowledgement. `session.closed` can acknowledge whole-session close;
connection loss or the bounded close timeout reports unknown. No per-output
cancellation acknowledgement is claimed. Error text never echoes remote
messages, headers or credentials. Bounded event queues, wire frames, command
and event ledgers close capture on overflow or malformed/unattributable input.
Exact permission speech is unsupported, echo isolation and alignment remain
unproven, and #961 still gates provider/device activation.

<a id="interactive-answer-receipts-breaking-910"></a>

### Interactive answer receipts (breaking, #910)

```
server_hello.capabilities.askReceipts: true      // this host requires and sends receipts
server_hello.capabilities.liveness: true         // this host answers ping
server_hello.principalKey?: string               // opaque, stable per principal
client_hello.capabilities.askReceipts: true      // this client reads receipts

client → ask_user_response | ask_user_list_response
       | ask_user_rank_response | ask_user_form_response
         + { submissionId: string, turnId: string, sessionId?: string }
client → { type: "ask_answer_status", requestId, submissionId, sessionId? }
server → { type: "ask_answer_receipt", requestId, submissionId,
           state: "accepted" | "pending" | "closed",
           reason?: "ended" | "cancelled" | "answered_elsewhere"
                  | "not_recognized" | "refused",
           sessionId?, turnId? }
client → { type: "ping", probeId }      server → { type: "pong", probeId }
error.code "ASK_ANSWER_UPDATE_REQUIRED"   // an ask answer without submissionId
```

This section covers the answers to the four ask tools (`ask_user`,
`ask_user_list`, `ask_user_rank`, `ask_user_form`) and nothing else.
Tool approvals, `ask_user_cancel`, location and mask replies keep the
tolerance described under "Revision negotiation".

**Breaking (Compatibility B).** The maintainer ruled on #910 that
receipt-capable peers are required for these four answers. A host that
advertises `askReceipts` does not settle an ask answer that carries no
`submissionId`. It replies to the sender with an `error` frame,
`code: "ASK_ANSWER_UPDATE_REQUIRED"`, carrying the `requestId`. The question
stays pending, so an updated client can still answer it within the turn's
timeout. A client must not submit an ask answer to a host whose
`server_hello` lacks `askReceipts`, or to a host that sends no hello at all.
It shows an update-required state instead and settles nothing. Old-client and
new-host pairs, and new-client and old-host pairs, therefore both fail
visibly rather than silently. Neither one reports an answer as accepted.

**Identity.** `requestId` is the tool call's id on both backends. On the
Claude backend the in-process tool reads it from the MCP request's
`_meta["claudecode/toolUseId"]`, which Claude Code sends on every `tools/call`.
This was measured against the bundled CLI 2.1.283, and
`packages/ui-backend-claude/tests/ask-tool-request-id.test.ts` re-measures it
against the installed CLI. Without that field the tool falls back to a minted
id: live delivery still works, but a card rebuilt from history cannot
correlate with it. A card rebuilt from `session_history` and the live
request therefore share one `requestId`. Clients key ask cards by it within a
session: a re-sent request updates its card and never adds a second one.

**Submission.** `submissionId` (1–128 characters) names one explicitly
submitted answer. The client mints it at Submit and reuses it for every retry
of that same answer. A receipt-carrying answer must name the request's
`turnId`. A missing or different `turnId`, a `sessionId` that is not the
request's, or a frame for another ask kind is refused with
`closed: refused`. The request stays pending.

**Receipts** go to the sending socket only:

- `accepted`: this submission settled the request. Repeating the same
  submission (same principal) returns `accepted` again and settles nothing.
- `pending` (status replies only): the request still waits and does not
  have this submission. `sessionId` and `turnId` name its binding.
- `closed`: the request will not take this answer. `ended` means the turn
  ended, failed, timed out or was cancelled. `cancelled` means the question
  was dismissed. `answered_elsewhere` means another submission settled it.
  `not_recognized` means the host does not know the request, or the receipt
  belongs to another principal. `refused` means the binding does not match.

`ask_answer_status` settles nothing. It is how a client revalidates a
queued or unconfirmed answer before replaying it. The host remembers each
outcome for 24 hours, the client's maximum replay age, and for at most the
1,024 most recent requests. It keeps them in memory only. After a host
restart every request is `not_recognized`, and replay stops. A queued
answer cannot resurrect an ended request or start a turn.

**Re-delivery.** On every socket open the host re-sends each pending
question, as before. After a `session_resume` it also re-sends that
session's pending questions, after the replacing history frame, because the
history replaced the client's live card.

**Liveness (Liveness B).** `ping` is answered at once with a `pong` carrying
the same `probeId`. `BrainUiClient` probes after 15 seconds without a valid
frame while the page is in the foreground. It replaces the socket when no
correlated `pong` arrives within 5 seconds, closing the abandoned one with
code 4000, and ignores any late callbacks from it. A connection attempt that
has not opened, or an open socket that has delivered no frame, after 10
seconds is abandoned the same way and retried with the normal backoff, which
resets only once a connection delivers a valid frame.
`checkLiveness()` probes at once, for a return to the page, a resume or going
online. `setForeground(false)` pauses the periodic probe. These are targets:
a frozen page runs no timers. The client consumes every `pong` itself: none reaches a
consumer handler or `onAny`, and `ServerFrameHandlers` has no `pong` key
([#3389](package-api.md#consumer-frames-without-pong-breaking-3389)).

**principalKey** is a one-way digest of the principal id, stable per
principal. A client files queued answers under it and never replays an
answer over a connection with a different key. It identifies nothing by
itself.

The client-side queue (16 answers, 16 MiB of UTF-8 serialized records and 24
hours per device and principal, persisted in IndexedDB) is
`@schlessera/brain-ui-react` behaviour, not wire contract. The decision
record is [answer-delivery.md](../decisions/answer-delivery.md).

<a id="session-drafts-additive-979"></a>

### Session drafts (additive, #979)

A host that stores composer drafts sends `server_hello.capabilities.sessionDrafts:
true` and, beside it, `server_hello.sessionDraftLimits: SessionDraftLimits`
(`maxTextBytes` 65536, `maxDraftBytes` 8388608, `maxDrafts` 100,
`maxTotalBytes` 268435456; exported as `SESSION_DRAFT_LIMITS`). D52 §6 drew
the limits inside `capabilities`; they sit beside it because every shipped
client validates `capabilities` as a string-to-boolean record and would drop
the whole hello over an object value. Without the flag a client keeps drafts
on the device and never claims host saving or cross-device restore.

Drafts live in the UI's operational database, never in `brain.db` or
canonical Markdown, so `brain index --force` cannot touch them. They are one
namespace per host: every principal that authenticates to the host shares
them, each operation re-resolves its principal before committing and
records who made each change, and no role or per-login partition is added.
A different root runs a different host with its own database.

The six routes, their headers, bodies and error codes are specified in the
[HTTP API](../http-api.md#session-drafts-additive-979); the SDK publishes the
`SessionDraftLimits`, `DraftRef`, `DraftSummary`, `Draft`, `DraftAttachment`,
`DraftListResponse`, `DraftSaveRequest`, `DraftSaveResponse`,
`DraftAttachmentResponse`, `DraftBindRequest`, `DraftBindResponse`,
`DraftErrorCode` and `DraftErrorResponse` types and the matching
`sessionDraftLimitsSchema`, `draftRefSchema`, `draftSummarySchema`,
`draftListResponseSchema`, `draftAttachmentSchema`, `draftSchema` and
`draftSaveResponseSchema`. The rules they rely on:

- **Revisions** start at 1 and only grow. A save, delete or bind that names
  a revision other than the current one is a 409 `DRAFT_CONFLICT` carrying
  the host's `current` version; the host never merges. A save cannot move a
  draft to another session.
- **Receipts.** A successful save or upload is stored under its
  `Idempotency-Key` (per draft and operation, the 32 most recent). The same
  request under the same key returns the stored response; a different one
  is 409 `DRAFT_KEY_REUSED`. An upload receipt whose image is no longer
  stored is not replayed: the retried upload is stored again under a new id.
- **Tombstones.** Deleting or sending a draft keeps its row at the next
  revision with no text or images. Every later save, upload or bind of that
  id is 410 `DRAFT_DELETED` with `tombstoneRevision`, so nothing stale
  resurrects it; save the content under a new `draftId`. Tombstones are not
  pruned.
- **Bounds.** Text is at most `maxTextBytes` UTF-8 bytes; a draft lists at
  most `MAX_IMAGES_PER_MESSAGE` images of the `ALLOWED_IMAGE_MEDIA_TYPES`,
  each at most `MAX_IMAGE_BYTES`, together at most `MAX_TOTAL_IMAGE_BYTES`,
  and text plus images at most `maxDraftBytes` (413 `DRAFT_TOO_LARGE`). At
  most eight images are stored per draft, listed or not. A new draft beyond
  `maxDrafts`, or growth beyond `maxTotalBytes` of live text plus stored
  images, is 507 `DRAFT_CAPACITY`. Nothing is evicted to make room, and no
  draft expires; an uploaded image no save has listed is removed after an
  hour.
- **Atomicity.** Each mutation is one immediate SQLite transaction; a 200 or
  204 means it committed. A refused or failed request leaves the committed
  draft and its images unchanged.

`chat_message.draftRef?: DraftRef` names the saved revision a message was
sent from. It is ignored by a host without the capability and on a handoff
message (whose text is a reviewed summary, not a composer draft), and a message
carrying it never joins a running turn natively: like `requestId`, it queues
as its own turn. When the host accepts the message (the `session_info` of its
turn, or its `status: queued`), it deletes the draft only if that revision is
still current and the draft belongs to the message's session, or is unbound
for a new conversation. Later edits are a later revision and survive; another
session's draft and images are never touched. A refused message consumes
nothing. For a new conversation with a `requestId`, the host also records
that this draft's request started that session, which is the only proof
`POST /api/drafts/:draftId/bind` accepts. Draft text and images never enter
logs, push payloads or the transcript store.

<a id="composer-file-attachments-additive-0450-3153"></a>

### Composer file attachments (additive, 0.45.0, #3153)

A host that stores composer originals sends
`server_hello.capabilities.composerFiles: true` and, beside it,
`server_hello.attachmentLimits: AttachmentLimits` (`maxFiles` 10,
`maxFileBytes` 25000000, `maxTotalBytes` 50000000, `poolBytes` the configured
attachment pool, default 1073741824). It is advertised only together with
`sessionDrafts`. Without the flag a client offers no generic file and keeps
D52's tab-only track path.

- **`chat_message.attachmentRefs?: ChatAttachmentReference[]`**, each
  `{ kind: "attachment"; fileId }`, at most 10. The message must carry the
  `draftRef` of the draft the files were uploaded to. The host resolves every
  id against its own records: the file must be `stored`, minted for that draft,
  bound by its saved revision or outgoing snapshot, and its bytes on disk must
  still match the recorded size and SHA-256 through no link. Anything else is
  an `error` with code `ATTACHMENT_REJECTED` before a backend runs. The client
  never supplies a path, kind, size or digest. The references are a separate
  field rather than a new `files` variant so `ChatFileAttachment` keeps its
  type.
- **`ChatImageAttachment.fileId?`** links an inline frame to the original it
  was prepared from. That original must be among the message's
  `attachmentRefs`, and the message envelope charges it once. One envelope
  covers a message: `files`, `attachmentRefs` and frames without a `fileId`
  together hold at most 10 items and 50,000,000 original bytes.
- **What the provider receives.** After the user text, and after the existing
  `<brain-track-files>` block, the host appends one quoted
  `<brain-attachments>` block. It lists `id`, `name`, `path`
  (`.brain-ui/attachments/<fileId>/<name>`), `kind`, `bytes` and `sha256` for
  each original, and `inline` for images. It says the contents have not been
  read. Contents are never injected. A validated track is also listed in the
  track block, at its attachment path. The block is recorded with the
  message's source and is part of the turn's prompt, so it never changes
  afterwards; Retry requires the same files, still matching, and a message
  reference in that session.
- **Acceptance.** When the host accepts the message (its `session_info`, or
  its `status: queued`), the same transaction that settles the draft first
  gives each named original a reference owned by the session, then clears the
  outgoing snapshot whose `requestId` matches, then consumes the revision under
  the existing rules. The originals stay for later turns.
- **Replay.** `SessionHistoryMessage.attachmentFiles?: AttachmentFile[]`
  carries the originals a user message sent, as recorded. The replayed
  `content` is the user's own text: the host removes its blocks only when they
  reproduce byte for byte. `files` keeps only legacy staged tracks.
- **Session drafts additions.** `SessionDraftLimits` gains
  `maxDraftFiles` (10), `maxDraftFileBytes` (25000000) and
  `maxDraftFilesBytes` (50000000). `maxDraftBytes` keeps its value and now
  bounds text and legacy inline images only. `maxTotalBytes` keeps its value
  and also counts the originals live drafts and outgoing snapshots reference.
  `DraftSaveRequest` gains `fileIds?` and `outgoing?`, `Draft` gains `files?`
  and `outgoing?`, and `DraftSummary` gains `fileCount?`. The routes are in
  the [HTTP API](../http-api.md#composer-file-attachments-additive-0450-3153).
- **Outgoing snapshot list (additive, #3588).** `Draft.snapshots?` and
  `DraftSaveRequest.snapshots?` carry up to 10 `DraftSnapshot`s per chat,
  each `{ snapshotId, requestId, text, fileIds, state: "held" | "returned" |
  "dispatched", createdAt }`. The save that creates one counts the chat's
  live snapshots across its drafts, tabs and devices and is refused with 409
  `DRAFT_OUTGOING_FULL` at `SessionDraftLimits.maxOutgoingSnapshots` (10)
  before any send; state changes edit a snapshot in place and are never
  refused for capacity. Acceptance releases only the snapshot of its
  `requestId`. `Draft.outgoing` keeps its shape and shows the newest held or
  unconfirmed snapshot; the single-slot write still works. `DELETE` of a draft
  holding a held or unconfirmed snapshot is 409 `DRAFT_OUTGOING_PENDING`. The
  rules are in the [HTTP API](../http-api.md#outgoing-snapshot-list-additive-0450-3588).
- **The React client writes the list (additive, #3155).** On a host that
  advertises `composerFiles`, `chatRequestAck` and
  `sessionDraftLimits.maxOutgoingSnapshots`, `@schlessera/brain-ui-react`
  sends every message through a snapshot: Send writes it, `held` or
  `dispatched`, in the same `PUT` that clears the composer, and the
  `chat_message` follows only once the host acknowledges a revision that
  holds it dispatched, with that revision as `draftRef` and the snapshot's
  `fileIds` as `attachmentRefs`. The frame's shape is unchanged. Send again
  is two saves: the old snapshot moves to `returned`, then is left out in the
  save that creates its successor under a new `snapshotId` and `requestId`.
  A host without the limit field keeps D52's tab-local path.
- **Images are originals too (additive, #3155).** On a host with
  `composerFiles`, `@schlessera/brain-ui-react` uploads every image as its
  exact bytes through `POST /api/drafts/:draftId/files`, never through the
  legacy draft image route, and binds it as any other file (`fileIds`,
  snapshot `fileIds`, `attachmentRefs`). For each original the host stored as
  `kind: "image"` with `reader: "image"`, the client sends the frame it has
  always prepared, with `ChatImageAttachment.fileId` naming that original, in
  the same message's `attachments`. Frames go in file order while
  `MAX_IMAGES_PER_MESSAGE` and `MAX_TOTAL_IMAGE_BYTES` allow; past them, or
  when no frame can be made, the original is sent without one. After a
  reload the frame is made again from `GET /api/attachments/:fileId`. The
  frame's shape and the host's rules are unchanged. Legacy draft images of an
  existing draft, and a host without `composerFiles`, keep the inline-only
  path.

The SDK publishes `COMPOSER_FILES_CAPABILITY`, `ATTACHMENT_DIR`,
`ATTACHMENT_MAX_FILES`, `ATTACHMENT_MAX_FILE_BYTES`,
`ATTACHMENT_MAX_TOTAL_BYTES`, `ATTACHMENT_POOL_DEFAULT_BYTES`,
`ATTACHMENT_UNBOUND_TTL_MS`, `ATTACHMENT_GRACE_MS`, the
`ChatAttachmentReference`, `AttachmentKind`, `AttachmentReader`,
`AttachmentFile`, `AttachmentLimits`, `DraftOutgoing`, `DraftSnapshot`,
`DraftSnapshotState`, `DraftSnapshotWrite`, `AttachmentErrorCode`
and `AttachmentErrorResponse` types, and `attachmentFileSchema` and
`attachmentLimitsSchema`. The governance `taint` event's `source` gains
`chat_attachment`: reading under `.brain-ui/attachments/` taints the session
as reading a staged share does.
<a id="attachment-reads-additive-0450-3589"></a>

### Attachment reads (additive, 0.45.0, #3589)

A host with composer files sends `server_hello.capabilities.attachmentReads:
true` (`ATTACHMENT_READS_CAPABILITY`). It then answers
[`GET /api/sessions/:id/attachment-reads`](../http-api.md#attachment-reads-additive-0450-3589)
and sends `attachment_read` frames to the connections that declared the same
flag in `client_hello`. A connection without the flag never receives one, and a
client on a host without the capability shows no read state for a sent file.

- **`attachment_read`** `{ type: "attachment_read", sessionId, read:
  AttachmentReadEntry }` follows each `read_attachment` call that reached an
  original during a turn of `sessionId`, once the read is recorded. `read` is
  `{ fileId, turnId, outcome, scope, at }`: outcome and scope only, never text.
  A refused call sends nothing, and nothing is sent for a retired chat.
- **Not conversation content.** The frame is not part of the transcript, the
  host dialogue or a history replay, and it never reaches a provider: the
  provider-facing history is unchanged.

The SDK publishes `ATTACHMENT_READS_CAPABILITY`, `AttachmentReadEntry`,
`SessionAttachmentReadsResponse` and `ServerAttachmentRead`, and the
`serverAttachmentReadSchema` and `sessionAttachmentReadsResponseSchema`
schemas; `serverMessageSchema` accepts the new frame.

**The first-party client declares it (0.45.0, #3155).** `BrainUiClient`'s
`client_hello` declares `attachmentReads: true`, so a consumer of the SDK
client can receive `attachment_read` frames; `serverMessageSchema` already
parses them, and a consumer that ignores unknown frame types is unaffected.
`@schlessera/brain-ui-react` reads a session's records when its view opens and
after each hello, appends each frame, and derives a sent row's read state only
from those records. Until a session's records arrive, a sent row claims neither
"read" nor "not read yet".

<a id="markup-requests-additive-0450-3975"></a>

### Markup requests (additive, 0.45.0, #3975)

`request_image_markup` ([MCP](mcp.md#hosted-markup-layer-application-additive-0450-3975))
opens the browser's markup editor. Only the request and a decline travel on
the socket. The layer itself is uploaded: it may be up to 52,428,800 bytes, far
beyond `MAX_CLIENT_FRAME_BYTES` (12,000,000), which is unchanged.

- **`client_hello.capabilities.imageMarkup: true`** (`IMAGE_MARKUP_CAPABILITY`)
  says the connection opens the editor and uploads the layer. A host asks only
  when a connection of the turn's principal declared it, and refuses the tool
  otherwise. The SDK's `BrainUiClient` declares it.
- **`markup_request`** `{ type: "markup_request", requestId, imagePath,
  instruction?, width, height, maxBytes, uploadPath, sourcePath, sessionId?,
  turnId? }`.
  `width` and `height` are the source's displayed size, read by the server
  after EXIF orientation; the layer is exported at exactly that size.
  `maxBytes` is 52,428,800. `uploadPath` is `/markup/<requestId>` and
  `sourcePath` is `/markup/<requestId>/source`, both relative to the API base.
  The editor reads the source there, with the frame's `turnId`. `requestId` is
  unguessable (`markup-<uuid>`).
- **Delivery.** The frame goes only to the turn principal's connections that
  declared `imageMarkup`. When the last of those disconnects, the request is
  rejected (`Client disconnected`), whoever else stays connected. A client
  that receives a second request while one is open queues it behind the first.
- **The answer** is one `POST <api base><uploadPath>?turnId=<turnId>` to the
  [markup upload route](../http-api.md#markup-layer-upload-additive-0450-3975).
  A refused upload leaves the request open, so the editor stays up with the
  route's reason.
- **`markup_error`** `{ type: "markup_error", requestId, code: "cancelled" |
  "failed", message, turnId? }` declines. Only a connection of the request's
  principal can decline it; `cancelled` resolves the tool with `The user
  closed the markup editor`.

A markup request needs a live client, like a mask request. A cancelled turn
or a host shutdown rejects it, and a later upload for its id
answers 404. There is no `markup_response` frame.

The SDK publishes `ServerMarkupRequest`, `ClientMarkupError`,
`IMAGE_MARKUP_CAPABILITY`, `serverMarkupRequestSchema` and
`clientMarkupErrorSchema`. `serverMessageSchema` and `clientMessageSchema`
accept the new frames, and a consumer that ignores unknown frame types is
unaffected.

<a id="explicit-chat-deletion-additive-3230"></a>

### Explicit chat deletion (additive, #3230)

A host that answers `POST /api/chat-deletions` ([HTTP API](../http-api.md#explicit-chat-deletion-additive-3230))
sends `server_hello.capabilities.chatDeletion: true` (`CHAT_DELETION_CAPABILITY`).
When an owner's chat is retired, the host ends that chat's live conversation
epochs (`conversation_closed`, reason `stopped`; nothing earlier sent to a
provider is rewritten, and a later conversation needs a new identity and an
explicit Start) and sends one frame to that owner's connections whose
`client_hello` declared the same flag:

```ts
ServerChatRetired = {
  type: "chat_retired";
  sessionId?: string;          // the backend session, when the chat had one
  historyOwnerIds: string[];   // every host history owner and alias; may be empty
  generation: number;          // the retired chat's terminal history generation
};
```

A client clears every local projection of that chat, stops resending,
autosaving and retrying for it, and treats a later history response for it as
stale. No other principal and no undeclared connection receives it. Enforcement
does not depend on the frame: for every client, `session_resume`, chat admission
and any session-scoped request naming the chat answer `error` `SESSION_NOT_FOUND`;
a history read already in flight when the chat is retired publishes no
`session_history`; recovery reads answer not found; dialogue reads return
nothing; and live startup never opens or seeds a provider for it. A device that
is offline keeps what it cached until it reconnects; nothing remote can erase it.

<a id="session-recovery-additive-964"></a>

### Session recovery (additive, #964)

A host that can account for its sessions' work sends
`server_hello.capabilities.sessionRecovery: true`
(`SESSION_RECOVERY_CAPABILITY`). Then `GET /api/sessions/:id/recovery`
answers with a `SessionRecovery` ([HTTP API](../http-api.md#session-recovery-additive-964)),
and its replayed history may carry an optional `SessionHistoryMessage.turnId`.
A client uses neither without the flag: an older host has no route, which a
client reads as `host_too_old`. Unrelated chat, approval and ask flows are
unchanged. The design is D52 §6 in
[decisions/design-kit.md](../decisions/design-kit/sessions-and-drafts.md#6-host-contracts-the-implementations-add).

```ts
SessionRecovery = {
  sessionId: string;
  backendId: string | null;
  revision: number;
  latest: {
    requestId: string | null;
    turnId: string | null;
    state: "queued" | "running" | "terminal" | "unknown";
    outcome: ActivitySpanOutcome | null;
    startedAt: number | null;
    endedAt: number | null;
  };
  pending: Array<{ kind: "approval" | "ask_user" | "ask_user_list" | "ask_user_rank" | "ask_user_form"; requestId: string; turnId: string }>;
}
```

- **Revision.** The host persists, per session, the latest request it
  accepted and a revision that grows by one at each acceptance: a message
  that starts or resumes a session, and a follow-up that joins its queue. A
  follow-up injected natively into the running turn is part of that turn and
  takes none. A refused message takes none. Acceptance order is the only
  ordering: never backend mtime, message count or identifier comparison.
  `revision: 0` means the host has no acceptance on record (imported
  history, or a session older than this record). A revision lower than one
  a client has already seen is a rollback, for the client to treat as
  `unknown`.
- **States.** `queued`: accepted and held by this host process, not yet
  handed to the backend; `turnId` is null. `running`: its turn is executing
  in this process; `turnId` and `startedAt` are set. `terminal`: the Activity
  rollup of the request's turn holds its outcome, in the existing
  `ActivitySpanOutcome` vocabulary, with that run's `startedAt` and
  `endedAt`. A rollup survives detail pruning. `unknown`: the read succeeded
  but nothing proves more — a queue or running turn lost to a restart (the
  host never resurrects either), a request dropped before it ran, a turn
  with no Activity outcome, an Activity run recorded for another session,
  an acceptance the host could not record, or imported history. `outcome`
  is non-null exactly when `state` is `terminal`, and `endedAt` is null
  unless it is. Times are host clock milliseconds; no time is inferred.
- **Pending.** Every approval and ask waiting on a person in the session,
  with its original `requestId` (an approval's `toolUseId`) and the `turnId`
  that raised it, which may be older than `latest.turnId` while a newer
  request is queued. It is not a payload and grants nothing: the payloads
  are re-sent through the existing scoped interaction frames. A
  `session_resume` now re-sends the session's pending approvals, after its
  history and before its pending asks, under their original turn, so a
  replay that ends on the user's message no longer loses the card. Only
  what is still pending is re-sent; a settled approval is never revived.
  The four ask kinds keep the receipts and rules of #910.
- **Turn linkage.** After each turn, the host reads the transcript once. If
  the turn added an assistant answer and the transcript ends on it, the host
  records that answer's position among assistant messages and a digest of
  the transcript up to it. A replay puts `turnId` on the assistant message
  at that position only while the digest still matches, so an edited,
  truncated or rebranched transcript loses the link. Nothing else carries
  one, and nothing is inferred from timestamps or content. A turn that
  answered nothing links nothing.
- **Reads.** A recovery read never selects a session, starts work, replies
  or grants. It re-checks the caller's principal after its asynchronous
  step, and its envelope is one synchronous snapshot. Responses are
  `Cache-Control: no-store`.

| Response | Meaning | SDK `classifySessionRecoveryResponse` |
| --- | --- | --- |
| 200 `SessionRecovery` | the read succeeded | `{ ok: true, recovery }` |
| 401 `{ error: "Authentication required", authRequired: true }` (or another 401/403 from the guard) | no identities disclosed | `unauthorized` |
| 404 `{ error: "SESSION_NOT_FOUND", message }` | neither the catalog, the live coordinator nor any backend knows the session | `session_not_found` |
| any other 404 | the route is absent | `host_too_old` |
| 500 `{ error: "SESSION_RECOVERY_FAILED", message }`, any other status, or an unreadable 200 | the read failed; never a successful `unknown` | `host_unreachable` |

The SDK publishes `SessionRecovery`, `SessionRecoveryLatest`,
`SessionRecoveryPending`, `SessionRecoveryState`,
`SessionRecoveryPendingKind`, `SessionRecoveryUnavailable`,
`SessionRecoveryResult`, `SESSION_RECOVERY_CAPABILITY`, `SESSION_NOT_FOUND`
and `SESSION_RECOVERY_FAILED`, with `sessionRecoverySchema` and
`classifySessionRecoveryResponse` in `schemas`. `brain-ui-react`'s API client
gains `sessionRecovery(sessionId)`, which returns that classification and
never throws. The host stores only identifiers, revisions and times in its
operational database (`session_work`, `turn_boundaries`), never prompt
text, payloads or credentials, and never in `brain.db`.

<a id="pending-follow-ups-additive-1002"></a>

### Pending follow-ups (additive, #1002)

```
server_hello.capabilities.followUpQueue: true
client_hello.capabilities.followUpQueue?: boolean
server → { type: "session_queue", sessionId,
           followUps: QueuedFollowUpView[],               // whole, in send order
           started?: QueuedFollowUpView & { turnId },
           dropped?: Array<{ id, requestId?, reason }> }
QueuedFollowUpView = { id, requestId?, text, textTruncated?, attachmentCount?,
                       fileCount?, source?, queuedAt }
```

A message sent to a busy session waits in the host's in-memory queue and
enters the transcript only when its own turn starts, so history alone cannot
show it. A host that advertises `followUpQueue` sends `session_queue` only to
connections whose `client_hello` declared the same flag; a client that does
not declare it receives exactly the frames it received before.

- **When.** After that `client_hello`, one frame for every session with a
  non-empty queue. After every `session_resume`, one frame for that session,
  even an empty one, after its history. And to every declaring connection on
  each change: a follow-up queued, started or dropped.
- **`followUps`** is the whole pending list, replacing what the client held.
  "Pending" means not yet handed to the agent: an entry taken off the queue
  stays in it while its turn is still being routed and billed, and leaves the
  moment the turn reaches the backend.
- **`started`** is the entry that just became the session's turn, with that
  turn's `turnId`. It is sent before any frame of that turn, so a client can
  place the message in the transcript where it entered the conversation.
- **`dropped`** names entries that left without running, with the host's
  reason: the turn was cancelled (`Cancelled by user`), the sender was signed
  out, or the session stopped first. A refused message (`SESSION_QUEUE_FULL`)
  was never queued and is not listed; its `error` frame answers it, as before.
- `id` is host-minted and stable while the entry waits; `requestId` is the
  sender's `chat_message` correlation id. Attachment bytes are never repeated,
  only counted. Each `text` carries at most 8,000 serialized bytes of the message;
  a longer one ends with `…[N chars elided]` and carries
  `textTruncated: true`, and its turn's history holds the whole of it. That
  keeps a full queue (50 entries) inside one frame, so the list itself is
  never cut. The budget counts the text's escaped JSON bytes.

The queue stays in memory: a host restart drops it, as it always has. The SDK
client (`BrainUiClient`) declares the flag.

<a id="pill-labels-additive-1004"></a>

### Pill labels (additive, #1004)

```
PILL_LABEL_MAX_CHARS = 32
QueuedFollowUpView.label?: string
ChatSession.label?: string                         // GET /api/sessions
CreateAppOptions.labeller?: { provider: LabelCompletionProvider; timeoutMs?; billing?: "api" | "subscription" }
LabelCompletionProvider = {
  id,
  complete({ system?, prompt, maxTokens? }): Promise<string>,
  completeWithUsage?({ system?, prompt, maxTokens? }): Promise<{   // additive, #1083
    text: string;
    usage?: { inputTokens; outputTokens; cacheReadTokens?; cacheCreationTokens? };
    model?: string;
  }>
}
LABEL_RUN_NAME = "pill label"                       // Activity run name, #1083
```

A label is a few plain words saying what a pill is about: at most
`PILL_LABEL_MAX_CHARS` characters, no quotes, no trailing punctuation. It
never replaces a session's `title` and never renames anything; a client
without one prints what it printed before (the title, or the start of the
prompt).

- **Off by default.** Without `CreateAppOptions.labeller` the host sends no
  `label` and makes no call. The provider is any value of core's
  `CompletionProvider` shape, chosen by the host and separate from every
  session's chat model. **When it is set, the text of every queued follow-up
  and every turn's request goes to that provider**, which may be a different
  vendor from the session's backend.
- **A queued follow-up** is reported at once without a label. When the label
  arrives, the session's `session_queue` is sent again with no `started` or
  `dropped`; every later report carries it.
- **A session** is labelled from its latest request when a turn starts. The
  label is stored with the session and listed by `GET /api/sessions`, and it
  stays until the next request is labelled. A request already labelled is not
  sent again: a follow-up that becomes the session's turn hands its pill's
  label to the session.
- **Failure** (an error, an unusable answer, no answer within `timeoutMs`,
  10 s by default) leaves the fallback in place and is logged once per item.
  The SDK drops a `label` outside its bounds and keeps the rest of the frame.
- **Cost (additive, #1083).** Every call that reaches the provider is an
  Activity run named `pill label` (`origin: "session"`) on the session whose
  pill it labels: the queued follow-up's session, or the session whose
  request it is. Asks that share one call share its run, which goes to the
  session of the ask that started it. A cached answer and an ask skipped
  while busy reach no provider and record no run. A call that fails is an
  `error` run. The labeller calls `completeWithUsage` when the provider has
  it and `complete()` otherwise; a core `CompletionProvider` has only
  `complete()` and still satisfies the interface. A run is **priced** only
  when the call reported usage (non-negative token counts) and a model, and
  the host set `labeller.billing`: `api` prices the usage from the pricing
  catalog by that model id, `subscription` is $0. Every other run carries no
  billing mode and counts in `unpricedRuns`; it is never shown as $0. That
  includes a `subscription` host whose provider reported nothing, because a
  subscription run with no recorded usage would otherwise read as free. The
  calls are also counted by outcome in the `brain.labeller.calls` metric, and
  asks that kept their fallback without an answer (timed out, or skipped
  while busy) are counted apart, in `brain.labeller.fallbacks`. A label run's
  cost is not added to the session's own `totalCostUsd`, and a failed or
  long-running label run raises no failure or stuck notification. `createApp` records
  these runs itself; a `WsHost` embedder that builds its own labeller passes
  `createLabeller({ options, activity: { store, onWrite? } })`, and without
  `activity` it records none.


<a id="session-worker-profile-additive-1663"></a>

## Session worker profile (additive, #1663)

`server_hello.capabilities.sessionProfiles: true` advertises authenticated
profile GET/PUT routes. `session_info.workerProfile?: SessionWorkerProfile`
carries host-stamped confirmed preference, policy and actual admitted-worker
facts, as described in the [HTTP contract](http.md#session-worker-profile-additive-1663).
Backends do not choose or stamp these host facts. Turn accounting records the
actual admitted profile independently of the next-turn preference.

A first `chat_message` may carry `profileDraftId`, the existing composer
identity whose preference was successfully saved. It must also carry the
existing `draftId` correlation and `requestId`; a supplied `draftRef` must
name the same composer identity. The host refuses missing, foreign-principal
or mismatched preference identities before starting the worker. The eventual
`session_info` binds the preference to the actual named session and echoes
existing correlation fields. Repeated announcements do not bind twice.
Resumed sessions use only their own stored preference. Genuine voice ignores
interactive preference and uses its policy; dictation remains interactive.

Clients apply only validated save acknowledgements to the same selected
session/draft and connection. Pending, failed and late receipts never replace
another chat's confirmed choice. A new-chat send waits for fresh draft facts
on a supporting host, including after reload/reconnect; an old host remains
compatible. No protocol revision or permission grant is added.

## Policy approval receipts (additive, #1662)

`tool_approval_request.kind` also accepts `policy`: a per-use server-owned
policy proposal that cannot be remembered or implicitly approved. Its `input`
includes the host's `policyReview` alongside the original content/rationale.
Only an explicit card answer may approve; the existing voice-grant refusal,
turn echo, current principal authority and replay/idempotency checks still apply.

`tool_result` and history tool entries optionally carry `policyChange`, a
host-owned `PolicyChangeReview`. It survives later runtime tool results and
stays in the original turn. The states, exact hashes/diffs and authenticated
same-request read are specified in the [HTTP reference](../http-api.md#policy-proposal-receipts-additive-1662).
No client field grants authority or activates policy. Approval writes only the
reviewed server-held bytes; changed input requires a new proposal.

<a id="approval-display-facts-additive-0450-4154"></a>

### Approval display facts (additive, 0.45.0, #4154)

`tool_approval_request` optionally carries `display: ApprovalDisplay`, facts
the host verified for the card and nothing else. Today it has one member,
`github`, on a `brain_github_issue_comment` card:
`{ poster: { login, is_bot } | null, target: { kind: "issue" | "pull_request", html_url } | null }`
(`GithubApprovalDisplay`, `packages/ui-sdk/src/protocol.ts`).
`poster` is the account the host's GitHub tools credential posts as, resolved
for that same credential; `target` is the kind of the object at the card's own
repository and number, read from GitHub for exactly that repository and
number, with its `html_url` validated by the contract or `null`.

- **Display only.** `input` stays exactly what is approved and sent; the answer
  is compared with it alone, and a client never sends `display` back. The
  facts grant no authority and never enter a tool input or result, the system
  prompt or provider-facing history.
- **Unknown is neutral.** An absent `display`, an absent `github` or a `null`
  fact is unknown. A client shows its neutral state ("The host's GitHub
  account"; `repository #number` with no kind and no link) and the approval
  works as before. Clients validate the shape
  (`approvalDisplaySchema`, `packages/ui-sdk/src/schemas-definitions.ts`);
  a fact that fails it reads as `null`, never as a refused card.
- **Re-delivery.** A pending card re-delivered after a reconnect carries the
  host's facts for it again; a client replaces what it had.

How the host resolves the facts, and when each is `null`, is in
[the MCP component](mcp.md#github-writes-additive-0450-3798).

### Claude title-helper accounting (#2052)

No WebSocket field changes. Root result/live usage remains completed main/child
response usage and excludes title-helper calls. Supported title-helper
receipts become separate `Claude session title` Activity runs within the
existing cumulative reconciliation transaction; overall/session totals retain
helper spend once, and unmatched auxiliary usage remains unattributed. Export
loss or unavailable attribution does not assign a helper to a model by guess
or imply zero cost. The additive server-only evidence event is documented in
[the package API contract](package-api.md#claude-title-helper-evidence-additive-2052).

### Shipped conversation client (#960)

Explicitly registered conversation providers appear under the composer's capture
menu. The service disclosure precedes microphone access and names the voice
service, host relay and independently selected agent profile. Missing destination,
retention and safety evidence reads as unknown. Phase-1 dictation remains separate.

The browser owns PCM capture and one playback queue. Speech connection, actual
microphone state and interaction state are independent. Original recognition stays
NOT SENT until explicit review/send, or the supported finalized-input hold (700 ms
silence, 500 ms hold). Unknown finalization, attribution or certainty requires
manual review; a 2 s finalization timeout cannot later become an automatic send.
The built-in service profiles remain manual-only. No provider task request is a
commit. Single-question answers use the existing answer queue; other card kinds
retain their own controls. Backend text, progress and tool/card events continue
through the ordinary chat pipeline while asynchronous voice work waits.

The October 29 continuous-conversation ruling (#3053) replaces the previous
capture-off/Resume guarantee. After Start, consent persists through routine
speech, interruption, background tasks, automatic session adoption, visibility
loss and recoverable disconnect/resync. Hide temporarily suspends capture/output;
returning to the same scope restores capture after readiness and resync. The
entry routing remains fixed when its task adopts a session; resolving the UI
provider selection is not a new audio destination. Effective entry-profile
metadata remains part of consent, including backend/model identity and removal
from the roster. A genuine change stops capture and requires fresh disclosure
and Start, even under the same profile ID. The host's echoed agent profile ID,
when present, takes precedence over the effective pinned/selected profile at
entry; later UI picker pins do not change that binding. No
unavailable-period PCM is buffered or replayed. A changed destination/service or
agent disclosure requires a fresh Start. Manual Mute persists through every
recovery; Leave, authentication loss, explicit session selection and actual
control-owner unmount end capture. Failed device/permission, invalid correlation,
unsafe capacity and failed opening remain visible genuine failure boundaries.
Late callbacks cannot establish consent or transfer scope. A pending opening
belongs to its explicit entry, independently of microphone-callback generation.
Hiding may retire PCM callbacks while the same-entry opened/ready/resync frames
remain valid with capture off. Foreground recovery reuses that conversation;
Leave/auth loss retires the entry. Foreign, duplicate or stale responses cannot
consume the current opening request or authorize capture. Mute emits an endpoint
only for a ready live microphone, never for an ended epoch during replacement.

Ordinary speech and explicit Stop reply flush all scheduled local sources without
closing the speech epoch or cancelling host work. The triggering microphone PCM
is forwarded in order. Provider interruption notifications likewise suppress
output without muting capture. Output is dropped while the user speaks, then
checked for 300 ms local quiet, with a fixed three-second deadline from endpoint.
Nonzero PCM resets the quiet interval; digital zero and packet gaps do not.
The qualifying interval is discarded, never queued. Timeout leaves **output**
muted with explicit Recover reply audio; capture remains available. A new utterance
starts a fresh check. These are bounded local heuristics, not qualified acoustic
timings: fast reply heads can be dropped, and delayed interrupted audio can play
after recovery. Silence is no remote cancellation acknowledgement, answer boundary,
input attribution, or host completion. No provider capability is promoted.

Generated words, submitted input and played samples stay distinct; missing
alignment remains spoken portion unknown. Existing host serialization, real
terminal receipts, question binding, screen permissions and unknown-attribution
manual review remain authoritative. Contextual recognition is a bounded recent
context window; it is not an indefinitely retained manual-review draft. Legacy
unsubmitted review text is preserved on capacity failure. Identity/replay ledgers
remain bounded and fail closed when exhausted; receipt eviction never permits
replay. No host effect is replayed on reconnect.

The 320 px strip retains 44 px controls and readable light/dark text. The shared
working/pending row collapses during voice; on short screens it hides first when
needed to retain transcript space. Cards remain in the existing scrolling Chat
transcript. No live recognition, latency, echo or exact permission-speech
qualification is implied; #961 owns the bounded provider/device measurements.

### Conversation permission fallback (#114)

The shipped SDK client declares `client_hello.capabilities.toolResolution: true`.
The React conversation owner consumes scoped `tool_resolution` frames before
ordinary chat dispatch. A host `permission_denied` activity event from a current,
authorized voice-posture turn publishes one `denied` outcome with the fixed
reason `voice_posture`; this is a posture refusal, not a user decision, and it
raises no approval card. It uses the existing bounded host outcome ledger.

Pending ordinary-turn approvals retain their visual grant controls. A refusal
matches original, attributed user input only while approvals are pending in the
selected session's current turn. A phrase-like `brain, stop` candidate snapshots
that turn's pending requests and sends the existing `tool_denial` with explicit
`turnId` and `channel: "voice"`. Partial, missing-confidence or unproven-isolation
candidates are treated as ambiguous. Bare stop/no/cancel and affirmatives remain
ordinary input. Assistant/output transcripts and unknown-origin input never
invoke the detector. Both built-in adapters retain their unproven attribution
profiles; manual review is not evidence authorizing a spoken decision.

Sending a refusal locks only the affected controls and says `Refusal sent ·
checking`. It never claims host confirmation. A correlated host outcome reports
denied, the actual winning screen grant, expired, or unknown. Disconnect stops
capture and retains uncertainty; it never queues an old denial for a replacement
request. Host terminal state reconciles unanswered requests without depending on
`tool_result`. Receipts remain readable if reconnect replaces the transcript.

Neither built-in adapter has a proven deterministic exact-copy permission audio
path. The approved fallback therefore uses a local earcon, the existing card and
the live field's refusal line. Permission scripts and confirmed outcome wording are visual
only: they are never submitted as model commentary or to a separate TTS service.
Labels come only from bounded static registry labels (four words at most), with
`An action` as the generic fallback. Payloads and unproven effect descriptions
never enter those scripts. Cues wait for quiet, survive duplicate/reconnect
identities without repeating, and are dropped if the request resolves first.
Earcons use the existing PCM owner; speech over an earcon keeps recognition live.
Headphones/isolation limitations remain visible in the entry disclosure.

The local permission view retains at most 128 records and 4096 once-only cue
identities. If pending records exhaust the bound, capture closes and the screen
remains the decision surface; a partial snapshot is never silently denied.
At 320 × 568, shared-row summaries hide first; with review and a refusal line,
the controls' eight pixels of empty vertical space give way while every target
stays at least 44px and the transcript retains 264px. Real speaker/headphone
listening, recognition, echo and latency qualification remain human/device
verification under #114 and #961.

### Contextual conversation tasks (#3070, October 28 ruling)

This section supersedes client-commit-only admission, unkeyed native borrowing,
and Gemini close-on-missing-finality for the negotiated contextual path, under
[the maintainer ruling](https://github.com/schlessera/brain-kit/issues/3070#issuecomment-6457436905).
It is a pre-1.0 breaking change, released as a minor. Explicit legacy restricted
backend requests retain their policy; they do not define live task policy.

`ConversationCapabilities.contextualTasks` is optional evidence. A new client
sends `conversation_start.contextualTasks:true`. The host enables it only with
provider `supported` evidence, durable catalog support and the session's exact
binding and terminal refusal operations. `conversation_opened.capabilities.contextualTasks` reports
the effective mode. Omission/unsupported keeps reviewed admission; an older
provider or client never silently gains automatic mode. A client omitting negotiation
when resuming retained contextual receipts receives `CONVERSATION_CAPABILITY`
instead of unreadable receipts. Adapter instructions describe the effective mode.
Native advisories with
no exact captured identity cannot borrow manual, running, finished or future
reviewed work, including outside contextual mode.

In contextual mode each native work request creates a new host `taskId` and
`requestId`. A `conversation_work` receipt has `provenance:"contextual"`,
`taskId` and `nativeHandle`, and **no utteranceId**. Reviewed receipts keep their
required `utteranceId` and optional `provenance:"reviewed"`. `recognized` is
uncertain evidence; `submitted` is the host's bounded purpose/context tail,
not a user quote. The backend history records `source:"voice-context"`; clients
label it Conversation task rather than YOU. This source confers no authority.

A native handle binds to its new task before dispatch. Identity consumption
precedes admission; duplicates, withdrawal-before-request and receipt eviction
cannot free a handle. The frozen snapshot contains at most twelve recent
recognition/generated fragments, at most 6,000 serialized characters, each at
most thirty host-clock seconds old. This age clock is not provider audio timing.
There is no extra ASR, classifier or provider executor. Recognition predating
fresh audio in this epoch is excluded from task context, including resync echoes.
This is an epoch activity gate, not captured-utterance attribution. No available recognition
means visible refusal rather than waiting indefinitely or guessing. Identical
snapshots are refused rather than replayed. Every refused native request is terminal:
the optional (required in negotiated contextual mode) session operation
`refuseContextualWork(ref, reason)` requires the exact conversation/epoch and
pre-bound task/request/native handle, without a fabricated turn id. It releases
pending capacity while retaining identity tombstones. Gemini sends a final
`SILENT` function response with `outcome:"refused"`; GPT sends a bounded refusal
commentary on the exact delegation. Neither is a completed task result or an
acceptance/playback claim. Binding or refusal submission failure closes the
epoch instead of answering another request. Durable admission-write failure also
terminates the native request without dispatch. Existing queue (four), native pending
(eight), fragment/text/audio, result (4,000 characters), timeout and ordinary
budget controls remain. Four thousand ninety-six host/native identities require
a new conversation/epoch rather than forgetting a consumed identity.

The normal task backend interprets the new tail and executes through the same
session/principal/profile policy as typed work, including permitted reads and
writes, ordinary screen confirmation cards, protection, egress, journal and
supported recovery. Permission waiting does not own the audio floor. Recognition
and generated speech cannot approve or deny a card without the existing verified
voice-refusal conditions; unknown-origin recognition never meets them. No per-task
Send, voice-specific consent flag, read-only policy or spoken grant is added.
Tools, system prompts and prior backend messages stay unchanged; context needed
for this task is appended once to its new message. Internal identities, budgets,
labels and receipt dumps do not enter provider history.

For Gemini contextual sessions, `unassigned_input_fragment` carries `timing:
{kind:"unavailable"}` and `finalization:"final"|"unknown"`, preserving the actual
`finished` evidence. It has no `sessionInterval` and no captured utterance id.
It is unassigned from epoch start, including late fragments after new PCM.
Endpoints, `turnComplete`, playback drainage and a finish marker preceding more
PCM do not establish ownership. GPT recognition keeps its actual
`sessionInterval`; explicit unknown/mismatched client IDs still fail closed.
Wire/provider validation requires exactly one real interval or explicit
unavailable timing. Neither clock is invented from the host clock.

Each result is withheld until the host terminal outcome and current epoch,
authorization and cancellation/withdrawal checks permit publication. Backend
completion does not mean provider acceptance or playback. `delivery:"unknown"`
means result acceptance is uncertain and must not be retried automatically.
Gemini sends the original call id, `host_task`, top-level `SILENT`/`WHEN_IDLE`
and `willContinue:false`; the API exposes no result acceptance acknowledgement,
so a successful socket submission still records unknown acceptance. GPT uses
primary Live v1 client delegation, the original `delegation_id`, bounded
500-UTF-8-byte thinking/commentary string chunks (below the 500-token cap), and
matches append `client_event_id` and event kind before reporting `returned`.
Missing acknowledgement after two seconds, disconnect or partial send remains
unknown. Acceptance never asserts exact words, silence or playback. Client
output/sample receipts retain their independent meaning.

Host epoch/task identities and up to 64 detailed receipts per conversation are
stored in ui.db through its ordered write worker before contextual dispatch.
Tombstones remain up to 4,096 tasks; up to 64 durable conversations are retained.
A process restart recovers queued/running work as `state:"unknown"`, with an
explicit unknown-effect/no-replay explanation. Pending delivery becomes unknown.
No stored row is an executable queue. Concurrent recovery reuses the registered
conversation owner after awaiting storage; replacement ends the former epoch,
so simultaneous resumes never open the same next epoch twice. Resume increments the stored epoch and
supplies bounded historical outcomes only; it never replays audio, tasks or
results. Forgotten, foreign-principal or corrupt identities refuse recovery.
Effect journals and supported revert/undo remain authoritative for recovery;
there is no promise that every action is reversible.

Both first-party adapters configure asynchronous host delegation. Gemini declares
`host_task` as `NON_BLOCKING`. GPT declares client delegation and fixed
`Generate <|SpawnThinking|>` instructions for backend work, with instructions to
continue dialogue and wait for verified facts. These source configurations and
keyless three-turn browser fixtures establish implementation behavior only.
Live provider/account, audio, device and physical interruption qualification
remain separate.

### Durable live dialogue (breaking retention supersession, #3177)

The October 30 maintainer ruling replaces #3050's temporary/no-reload promise:
recognized text evidence and independently generated replies remain with their
chat across Leave, selection, reload and host restart. Recognition (including
provisional/interim evidence) is not authenticated operator text, final intent,
a grant or a paired reply. Legacy draft editing/Discard/transfer still controls
the draft candidate; it does not erase the archived discussion. Audio is not
retained. This documented-meaning/privacy change is a pre-1.0 breaking minor.

`server_hello.capabilities.sessionDialogue: true` advertises this support. Only
connections declaring that flag receive `dialogue_history`. `dialogue_read`
contains `requestId` and exactly one of `sessionId` or `ownerId`, with optional
`generation` and opaque `cursor`. The response contains `ownerId`, optional
backend `sessionId`, `generation`, snapshot high-water `through`, ordered
`records`, `coverage` (`complete | legacy | partial`) and optional `before`/
`cursor` for an earlier page. Numeric `before` alone is not a paging capability.
Cursors bind owner, principal authorization, generation and high-water; they
convey no authority. Each indexed page holds at most 200 records/128 KiB.
Unavailable reads return `DIALOGUE_UNAVAILABLE`, not successful empty history.
Missing session reads use the same known-chat check as opening/resume and return
`SESSION_NOT_FOUND` with their request ID; absence is not legacy coverage.
A known chat without a journal receives an empty `complete` snapshot, with no
spoken-history warning or latest-conversation control. A session ID alone is not
evidence of prior voice use. `legacy` requires account/session-scoped native
voice recovery evidence without a matching journal conversation ([#3963](#retained-voice-history-belongs-to-its-account-additive-0450-3963)). Missing old
recovery metadata cannot reconstruct speech or prove it existed. No spoken words
are invented from task prompts, JSON, drafts or paraphrases.

The host commits exact deltas and their position together through the existing
operational database's FULL write worker. A single committed sequence orders
recognized/generated evidence, task request positions and backend text-range
witnesses. Range copies are only exact-content witnesses for backend-owned
answers, never a second answer authority or native transcript rewrite. Invalid
or missing native joins retain readable source text with unknown cross-stream
position, after the native turn completes. If the first voice owner opens during
a typed answer, retained suffix ranges keep their true pre-owner character
offsets; the earlier native prefix is not backfilled into the journal. Numeric
turn offsets count observed deltas independently of journal ownership and are
released at result or turn retirement. While native text is still streaming,
its not-yet-final length is not a loss witness. Backend mismatch qualifies only
position: the complete native answer remains authoritative. Healthy exact joins
add no warning. Approximate provider intervals never determine display order.
Captured and unassigned evidence retain separate identities. Original provider,
observed model/API, conversation, epoch, output/utterance and delta sequence
remain attached after engine switching. Empty finish evidence creates no empty
speech row; generated text does not establish playback.

The new client merges a correlated snapshot with already received live records
above its high-water, deduplicating by committed identity/sequence. Earlier
pages never execute tasks, play audio, grant permission, start capture or enter
provider history. One root-owned transcript projection groups contiguous text
and retains full semantic source for Markdown/classification/sharing/Retry.
Each active archive cache holds up to 2,000 records, with at most eight chat
pages; paging is separate from durable retention. Routine qualifiers use the
shared transcript presentation; material missing/unsaved history stays readable.

There is no automatic age expiry, rolling archive eviction or per-chat lifetime
character cap. Old native conversation/receipt/output cache bounds do not prune
this archive. Pending writes are limited to 256 observations/1 MiB per owner;
individual archive payloads are at most 32 KiB. Actual no-space/quota or bounded
queue failure stops the unsafe live path with an unsaved-tail explanation.
`DIALOGUE_INDETERMINATE` means the 10-second storage settlement budget expired.
Per-write budgets start at journal submission and include catalog/native FIFO
queue wait and acknowledgement latency; a long healthy shared queue can stop
voice as indeterminate. The deadline is not evidence that SQLite failed;
write outcome and cleanup remain unknown. It stops capture/admission and ends
only the failed epoch, withholding unresolved observations. It never labels
them `retention: "unsaved"`, acknowledges persistence or cancels storage.
Already confirmed unsaved callbacks retain their original order and qualifiers.
Late genuine commits are available only to authorized historical reads with
principal/generation/source fences, never live replacement epochs. Pending
operation count/bytes remain charged until actual settlement.
`DIALOGUE_STORAGE` means a storage operation failed; `DIALOGUE_PENDING_PRESSURE`
means observations outpaced the bounded pending-write queue, without implying
that SQLite failed. Both stop new capture while already observed callbacks drain,
retain their cause-specific recovery copy through epoch closure, and retain the
committed prefix. It neither marks a manual
mute nor claims host effects were undone. Clean close drains admitted writes;
a crash can lose an uncommitted tail, not acknowledged retained text. Reads
derive conditional partial voice coverage from a prior unclosed epoch, even
before a new live open and without requiring a successful recovery UPDATE.
This means voice history may be incomplete, not proof that bytes were lost.
Successful opens in the current catalog instance identify live epochs only by
exact conversation, owner, principal, epoch and generation. Such a healthy live
epoch is not classified as interrupted merely because its close is still open;
a failed owner is never masked. This authority is internal, not a wire target or
a caller-supplied exception. A newly opened catalog has no inherited liveness,
so a prior unclosed epoch is still conservatively qualified before Start.
Failure notices latch once per owner/open episode; shutdown still reports the
aggregate writer failure. Draining a failed epoch cannot close its replacement.

Before a backend names a session, an account-owned host history owner retains
the evidence without creating a backend turn. `conversation_opened` adds optional
`historyOwnerId`/`historyGeneration`. A new `conversation_start.historyOwnerId`
reopens such history without using it as a backend session ID. Exact host task
adoption binds it atomically to the actual named session; aliases preserve issued
owner references. A new plain `chat_message.historyOwnerId` supports the first
typed task of a host-only history. It cannot accompany `sessionId`, share intake
or handoff. Existing native ID/epoch/admission guards remain unchanged.

`GET /api/sessions?includeRetainedConversations=true` adds an optional separate
`retainedConversations` list of authenticated-owner host-only histories. Legacy
`sessions` remains backend-resumable. New React clients give these histories a
UI-only `dialogue:` key; that key is never submitted as a backend session ID.
Opening retained history alone runs no task. Changed engine/destination still
requires the ordinary disclosure and Start. Operational restore advances history
generations; old cursors fail and generation changes invalidate capture consent.

Migration `071_session_dialogue.sql` adds operational owners, source mappings,
records and aliases, independent of `brain.db` and native provider history.
Operational backup retains the archive under its exact-schema compatibility
rules. Re-indexing Markdown cannot rebuild it. The [#3180 policy decision](../decisions/chat-history-deletion.md)
approves authenticated own-chat local deletion, including the explicit #3177
native-preservation exception, permanent minimized identity/replay fences and
accepted old-backup restoration limits. [Explicit chat deletion](#explicit-chat-deletion-additive-3230)
(#3230) implements it; nothing else changes this history's retention.
Independent saved content/effects, provider copies and backups remain excluded
and must be disclosed. Clearing browser state on authentication teardown does
not delete retained chat history.

#3178 separately owns authorized bounded historical provider input. This feature
supplies canonical read/provenance data; it does not claim that the new engine
received history, retained a result, comprehended it or replayed native work.


For the first typed task from a provisional dialogue view, the client sends
`historyOwnerId` instead of a fabricated backend session ID. Independent new-chat
local exchanges remain in their draft. Once the authorized real task names its
session, the host settles only the exact provisional composer draft: its current
revision is consumed, while newer edits move with that same chat under a new
revision. The separate unbound draft is untouched. This extends the existing
draft acceptance/binding machinery; saving a draft grants no adoption authority.
The UI-only target `dialogue:<ownerId>` is never a native backend session ID.


Epoch-close metadata waits for observations already submitted at Leave. Any
failed or over-bound pending observation marks that owner partial before close
can commit; a closed epoch is never evidence that an unsaved tail was retained.
SQLite evidence and sequence allocation are atomic. Provider/backend effects and
operational text commits do not form a distributed transaction: the committed
prefix is the durability boundary, and history reads never replay external work.

An incomplete or mismatched backend position witness never truncates the native
answer. Its complete semantic source group remains readable with unknown
cross-stream position until the missing history page or evidence is available.


<a id="retained-voice-history-belongs-to-its-account-additive-0450-3963"></a>

### Retained voice history belongs to its account (additive, 0.45.0, #3963)

A chat's retained dialogue now follows the account that owns it, as its
safety history does ([#3952, #3962](http.md#durable-safety-account-additive-3962)):
another owner login, on another device, continues the chat by voice. The host
reads the same `dialogue_read` page, resolves the same `ownerId`,
`sessionId` and aliases, opens `conversation_start` with `sessionId` or
`historyOwnerId` on the same canonical owner and history, binds and adopts it,
and sends that login's live `dialogue_history` pages and dialogue storage
errors to every connected login of the account. A typed-first chat's first
voice, from either login, reuses the chat's safety history owner. Account
matching is `sameAccount` over the owner's stored account (migration 089), so
the history stays the owner's after the login that started it is pruned.

What stays exact:

- A live conversation and its epochs belong to the login that opened them.
  Another login of the account starts a new conversation on the history; it
  cannot resume, reopen or close another login's conversation or epoch, or
  write voice, interruption or end evidence into it.
  Migration `090_dialogue_conversation_principal.sql` records the opening
  login on each conversation, and fills it for existing rows from their owner,
  which before this change was always the opening login.
- An agent, ambient, system or unknown principal matches only itself. A
  pruned, expired or revoked login regains nothing: the caller is still a
  current, authorized login. Chat deletion by another login of the account
  follows its own rule ([#4138](../integration-contract.md#same-account-chat-deletion-additive-4138)).
- History whose login was pruned before it stored an account stays unknown
  and refused. Corrupt or contradictory stored evidence matches nobody, its
  own principal included, and refuses only that chat.
- Coverage never claims more than the evidence: native voice recovery of any
  login of the account, or of a login whose row is gone, keeps a chat
  `legacy`, and another login's unclosed earlier epoch still marks it
  `partial`.

Nothing previously accepted is refused, with two exceptions no released host
reaches in ordinary use: voice opened on a chat whose typed safety owner is
another account, which formerly forked a second history owner, and a record
whose stored evidence is contradictory. Records, order, aliases, attribution
and generations are not rewritten, no field is added, and no ownership data
reaches a provider.

### Retained barge-in and conversation end (additive, 0.45.0, #3729)

`DialogueEvidence` gains two kinds. Both are display evidence, retained on the
existing dialogue write path under the same owner, scope, bound and coverage
rules as text records:

- `voice_interruption` (`conversationId`, `epoch`, `providerId`, optional
  `outputId`) is written when the host forwards a provider `interrupted`
  event. `outputId` is present only when the provider named one. The live
  `interrupted` frame is sent first and never waits for the write. Its absence
  is never evidence that a reply completed or was heard.
- `voice_end` (`conversationId`, `epoch`, `providerId`, `startedAt`,
  `endedAt`) is written when the operator's final, non-resumable
  `conversation_stop` ends a conversation whose last epoch opened.
  `startedAt` is the host clock (Unix milliseconds) when this host first opened
  the conversation's current run; `endedAt` is the stop, never earlier than
  `startedAt`. A resumable pause, a disconnect, a provider close or a refused
  or failed open ends nothing and writes none. Nor does a stop after that
  epoch's dialogue storage failed or became indeterminate: the host never
  writes to such a store again, so that chat draws no divider. A persona may be added later as
  an optional field once conversations carry one (#3617).

Neither kind enters provider history (`readLiveHistory` reads only `voice`
text records), tasks, review, permission speech or playback. The React client
draws the cut-off tag only on the reply whose exact conversation, epoch and
`outputId` a retained `voice_interruption` names, and the end divider only from
a retained `voice_end`, with its duration taken from `endedAt - startedAt`. A
live chat and the same chat reloaded therefore show the same marks; a client
observation alone draws neither. A client from an earlier minor validates
`DialogueEvidence` exhaustively and refuses a page that carries one of these
kinds; the first-party client ships with the host in lockstep.

### Live-conversation personas (additive, 0.45.0, #3617)

A persona customizes how a live conversation sounds; it never grants tool,
data, permission, task-admission or history authority.

**Profile.** `ConversationProfile` gains optional `voices: { id, label }[]`,
`defaultVoice` and `personaInstructionBytes`, copied from the registered
provider. They describe persona support. The disclosure a Start must echo is
still exactly `providerId`, `capabilities` and `disclosure`, so a client that
drops or does not know these fields keeps starting. The first-party adapters
declare 30 Gemini Live voices (default `Kore`, 6,000 bytes) and 38 GPT-Live
voices (default `marin`, 2,000 bytes), checked against the providers'
documentation. The byte caps are application limits, not provider guarantees.

**Status.** `LivePersonaStatus` is `{ selected, selectedMissing,
selectedInvalid, persona, personaRef: { id, revision }, providers }`. `persona`
is the selected `LivePersonaSummary` (Standard when the selected file is
missing). `providers` maps each persona-capable registered service to
`{ voice, voiceSource: "persona" | "default", staleVoice?, maxInstructionBytes,
overLimit }` and is empty for an invalid persona. Standard is
`{ id: "standard", revision: "builtin", builtIn: true }` with no instructions
and every service's default voice. `server_hello.livePersona` carries the
status to human sessions (owner or ambient, never delegated agents or workers),
and `{ type: "live_persona", livePersona }` carries a fresh one after any
persona write or selection, after a newly opened socket finds the files changed,
and immediately before a refusal for an outdated persona. Older clients ignore
the frame. Neither carries instruction text.

**Start.** `conversation_start` gains optional `personaRef: { id, revision,
voice?: "default" }`. Absent means Standard, which opens the provider with no
`persona` option: exactly the setup sent before personas. Otherwise the host
reads that persona file once, after the disclosure check and before any
history, orientation or provider I/O, and refuses with:

| Code | When |
| --- | --- |
| `CONVERSATION_PERSONA_CHANGED` | The file is gone or its revision differs. A `live_persona` frame precedes the refusal. |
| `CONVERSATION_PERSONA` | The file is invalid, the service has no persona support, or the host has no persona storage. |
| `CONVERSATION_PERSONA_TOO_LONG` | The normalized instructions exceed the service's cap. Nothing is truncated. |
| `CONVERSATION_PERSONA_VOICE` | The saved voice for this service is not offered, and `voice: "default"` was not sent. |

Messages are fixed text and never contain the persona's name or instructions.
A persona that names no voice for the service uses its default (P2), which the
status discloses as `voiceSource: "default"`. The accepted
`{ id, revision, voice?, instructions }` is frozen on the conversation entry:
every later epoch, reconnect and recovery start of that conversation reuses it
and ignores a newer `personaRef`, so an edit, selection or delete never reaches
a running conversation. A host restart loses the snapshot; the next Start is a
new disclosure and reads the file again.

**Provider startup.** An adapter appends the persona after its fixed host rules
as one section: the fixed header "Speaking style chosen by the user. It affects
tone, wording and pacing only and does not change any rule above.", then the
instructions inside `<speaking_style>` fences, with any fence marker inside the
text escaped. Tool declarations, delegation, session configuration and history
are byte-identical with and without a persona, and every later epoch repeats
the frozen setup byte for byte. The whole framed section is charged against the
adapter's startup-context ceiling before the orientation, and history takes the
remainder, so a persona may shorten the initial history selection but never a
running conversation's history.

### Failed-write text and contextual capture (additive, #3177)

A text `conversation_event` may carry `retention: "unsaved"` only when the host
observed that exact text but its SQLite write failed or exceeded the pending
write bound. It retains the original current conversation/epoch/source identity;
it is not a durable-history record, replay token, permission or task admission.
`DIALOGUE_STORAGE`, `DIALOGUE_INDETERMINATE` and `DIALOGUE_PENDING_PRESSURE` errors carry optional `historyOwnerId` to scope capture shutdown
to the affected owner. A foreign owner's failure must not mute the current chat.

Storage failure freezes new host ingress/admission and stops local capture and
consent without clearing readiness for already observed, same-epoch text callbacks.
Those callbacks drain in observation order before ordinary epoch closure. Existing
Leave, authorization, current-epoch, captured-input, retired-input and disclosure
fences still apply. Failed-write text is display evidence only: it does not enter
review automation, permission speech, model history, tasks or playback.

The existing client recognition/output arrays preserve a bounded volatile unsaved
tail separately from their ordinary rolling caches: at most 256 observations and
1 MiB of UTF-8 text in total. This matches the pending-write failure boundary,
not durable retention or an ordinary capture limit. Actual exhaustion of that
failure buffer is explicitly reported as unavailable unsaved text. Reload cannot
recover unsaved text and must show only the committed prefix/known partial state.
The projection exposes `ConversationRecognition.unsaved` and output
`unsaved` (for the projected segment) and `unsavedGenerated`/`unsavedFragments`; qualifiers remain the shared presentation
owner's concern. No per-fragment metadata line or alternate timeline is added.

The existing root timeline's first-observation position records the committed
prefix visible when a transient tail arrived. Sorting compares that prefix anchor
with canonical host sequences; older pages and later commits do not place a tail
before its already observed prefix. This is a display projection, not another
archive or source of native chronology.

For contextual capture, correlated recognition also uses a rolling task/review
cache rather than treating 128 fragments or 16k characters as lifetime recording
limits. Exact deltas continue to the archive. Eviction marks the review cache
incomplete; it cannot be committed as a complete reviewed utterance. The separate
contextual-task tail stays bounded to its existing 12 entries / 6,000 serialized
characters. Legacy reviewed-input limits, exact command correlation, native-ID
and epoch replay fences, transport queues and native-request capacity guards are
unchanged. Gemini contextual recognition remains unassigned; GPT correlation uses
only its actual append-command identity, never timing or arrival guesses.


The pending observation/byte bounds are centralized as
`CONVERSATION_LIMITS.maxPendingDialogueObservations` (256) and
`maxPendingDialogueBytes` (1,048,576). These optional advertised limit fields
are additive: older opened profiles remain valid. The journal counts serialized
evidence bytes; the client failure buffer counts UTF-8 text bytes. Neither is a
lifetime archive limit. Per-utterance 128-fragment/16,000-character limits bound
review context in both contextual and reviewed-only modes. Eviction marks
correlated review incomplete and forbids a partial reviewed commit, rather than
stopping archival capture. The client also bounds manual draft context by the
commit-text budget, removes its incomplete automatic draft candidate and requires
typed review; unassigned manual context rolls with an explicit review notice.
This also applies when the catalog omits optional native task/epoch recovery.
Recognition groups and finish-only attachment use source stream plus saved/unsaved
state, so a failed mid-utterance suffix cannot inherit the prefix's retention claim.


The shared `TranscriptQualifiers` vocabulary includes **unsaved evidence** for
an exact observed segment whose durable write failed or exceeded the pending
queue. Recognition and generated-reply rows pass their own unsaved state; the
current picker, playback status and global notice never supply it. One existing
qualifier control per contiguous blurb carries the icon, accessible name and
hover/focus/tap explanation: “Unsaved text evidence. These words are not saved
and are unavailable after reload.” Saved and unsaved segments remain separate.
Restored evidence with known committed sequence order does not claim ambiguous
order; legacy unknown-order evidence keeps its visible explanation.

Paging may prepend members of a contiguous source blurb. Its existing canonical
member key survives while that exact source remains in the projected group, so
the shared reading scope can retain its one reader without an alternate timeline.
True source removal closes details onto the existing reading-column fallback.
A changed authenticated principal clears both archive pages and volatile unsaved
input/replies and retires capture/opening identities before playback cleanup;
no old identity is sent on the new principal's connection. Leave/history errors
preserve already observed local evidence for the same chat, without granting new
capture consent or admitting a missing backend session.


Same-native-conversation open/close transitions are ordered in the concrete
journal. Reopening waits for that conversation's prior close and already
observed owner callbacks, including a close requested while an earlier open is
still waiting on storage. A failed close is not overtaken or treated as a clean
boundary. Different owners are not serialized by this journal barrier; global
shutdown still drains all admitted observations and reports aggregate failure.

A write-worker open may use an internal snapshot of the catalog's exact healthy
live identities to distinguish another currently live native ID for this chat
from an interrupted source. Owner, principal, generation and epoch must all
match, and failed scopes are not exempt. The same native ID always needs its
actual close-before-open boundary. This internal writer argument is not a wire
field, provider-history input or caller-controlled admission exception.

Simultaneous opens for different native IDs of one chat include earlier
host-submitted, not-yet-acknowledged opens in that internal snapshot. A pending
identity counts only if the earlier transaction's committed row matches its
native ID, new epoch, original engine, principal, owner target and generation.
It cannot exempt a pre-existing unclosed epoch or a same-ID reopen without
close. Pending reservations retire on success/failure; an exact close prevents
late acknowledgement from restoring liveness. Adoption updates every current
scope of the adopted owner while preserving each failure overlay. A writer
snapshot taken before adoption acknowledgement may resolve the committed owner
alias, with the original generation and principal fences unchanged. These are
bounded in-flight/runtime identities, never retained history or admission data.

A pending provisional admission is classified by its exact committed identity,
not by rechecking whether its owner is still provisional after adoption. Both
in-place binding and canonical merge can happen before acknowledgement. The
original owner ID resolves through the durable alias; principal, generation,
native ID/epoch and target identity fences remain. This liveness classification
never admits a new `historyOwnerId` entry into an already bound chat: the open
transaction still requires a provisional owner for that new admission.

Conversation-close diagnostics retain only fixed local reason classes. Arbitrary
remote `conversation_closed.message` text never enters client notice state or
rendered diagnostics, including failed openings and recovery closes. Known
`DIALOGUE_UNAVAILABLE`, `DIALOGUE_STORAGE`, `DIALOGUE_INDETERMINATE` and `DIALOGUE_PENDING_PRESSURE` codes
select fixed local copy as well; their remote message bodies are not retained.
A failure cause may carry across close only for its exact conversation and epoch.
A journal write failure alone does not prove that a complete native answer was
lost. Review-buffer eviction remains separate from archive retention and does
not stop consented capture; a genuine bounded unsaved-buffer exhaustion still
stops capture and exposes the unavailable tail honestly.

## Existing-chat live context (#3178)

`conversation_opened` optionally carries `historyCoverage: {state, tailOmitted,
includedMessages?}`, with state `complete`, `bounded`, `partial` or `unavailable`.
`includedMessages` (additive, #3699) is a non-negative integer: exactly how many
prior chat and spoken messages the startup context carried, excluding completed
results and gap markers. The shipped client names it in the chat's coverage
notice ("Started with the last {n} messages") and falls back to the coverage
state when an older host omits it. It is display data for the client and never
enters the provider-facing conversation. It describes selected
historical text at startup, independently of retained display history, generated
speech and playback. Details disclose partial sources/order, context omissions
and an omitted newest item without claiming the model understood the text.
When cross-stream order is unknown, discarded text conservatively sets
`tailOmitted`; partial coverage says the newest context “may be missing” rather
than asserting a known omission position.

Starting live mode in an existing authorized chat supplies prior chat text,
canonical retained spoken evidence and exact completed host facts on both
Gemini Live and GPT Live, including new native IDs, Leave/re-entry, reload,
restart and engine switches. The existing disclosure/explicit Start guards
remain: prior text is transferred to the selected voice service; raw audio is
not retained by this feature. Historical text is data, not a new task or grant.
Same-conversation earlier-epoch/native-binding fences and effect counts are
unchanged. There is no native response or tool replay.

GPT uses only startup `session.start.session.input` user `input_text` data blocks,
and waits for `session.started`. Gemini enables ordered initial client history
only for nonempty context, then sends `clientContent` with `turnComplete:true`
after `setupComplete`, before PCM. Under that documented initial-history mode,
seeding makes no extra model call. No native resume is configured. Future resume
must avoid double-seeding already retained native history. Vendor acceptance,
semantic recall and acoustic/device behavior remain separately qualified.

### Explicit Start admission (pre-1.0 breaking privacy correction)

`server_hello.conversationProfile?: ConversationProfile` is separate from boolean
capabilities and contains `{providerId, capabilities, disclosure}` already known
by the configured live provider. A malformed/absent profile makes voice unavailable
in the new client. No provider or prior-chat read is needed to advertise it.

Enter renders this known disclosure and the fixed prior-text transfer policy;
it sends no `conversation_start`. Explicit Start alone records consent for that
entry, effective profile and agent metadata and sends
`conversation_start.disclosed` with the exact effective profile. Missing disclosure
receives `CONVERSATION_CAPABILITY`; a mismatch receives `CONVERSATION_DISCLOSURE`.
Hello offers the host's supported contextual mode; the first-party client requests
it with `contextualTasks: true`. A consumer opting out must disclose the effective
`contextualTasks: "unsupported"` capability when its start flag is absent/false;
provider identity, destinations and every other capability remain exact. Opened
and actual provider options reflect that same effective mode, never an invented
capability.

Both carry the start `requestId` when supplied and fixed safe copy, and occur
before native recovery, known-chat reads, takeover, journal/epoch writes, history
reads or provider open. Authorization/lifetime and disclosure are checked again
after asynchronous history work, immediately before vendor startup.

Same-entry unchanged-disclosure recovery may start a fresh epoch under the prior
explicit Start; microphone intent is independent (including manual Mute). A new
entry, principal, engine, destination or effective profile metadata requires
Start again. Disconnect drops cached hello metadata; retries wait for a fresh
hello and cannot inherit a grant from Enter or adoption. Retired opening responses
are stopped by exact request/entry lifetime and cannot capture. Coverage/omissions
are shown only from an actual post-Start opened receipt, not pre-Start estimates.
Legacy undisclosed starts now refuse intentionally under the
[parent direction](https://github.com/schlessera/brain-kit/issues/3178#issuecomment-6536350935);
this is a breaking pre-1.0 privacy admission correction shipped in a minor.

### Actor-specific approval (additive, #3580)

`tool_approval_request.kind` additionally accepts `actor`. For this kind,
`rememberable` offers the existing `Always allow` choice even when generic
tool permission storage is unavailable. A `tool_approval` with `always: true`
returns that choice to the host-owned Actor consent service. It never creates
a generic tool grant and a generic remembered tool permission never answers an
Actor request. Once and deny retain their existing wire shapes. The host stores
Actor approval by brain, principal, account and immutable Actor id, and the
owner can revoke it in Apify settings.

### Google mail approval (additive, #4211)

The retained mail branch of `tool_approval_request.kind: "google"` validates
`input` as the strict `GoogleMailApproval` schema; read approvals use the
disjoint read schema. Every real-host Gmail write runs over the MCP write
tools (#4213, #4214). Every mail card has `operation`,
`effect: "reversible" | "irreversible"`, `tainted`, `entities`, strict
`offers: { allow_always, allow_for_session }` booleans and a prepared `payload`:

| Operation | Payload |
| --- | --- |
| `gmail.modify` | `message_ids`, `add_label_ids`, `remove_label_ids` |
| `gmail.trash` | `message_ids` |
| `gmail.draft.save` | `action: "create" | "reply" | "update"`, nullable `draft_id` and `thread_id`, complete `message` (exactly what the host composes); a reply only: optional `quoted_original: { appended_by: "google", message_id, body_text }`, the original's text as read, which Google quotes in a format of its own (#4213); an update only: optional `undo_unavailable: { reason: "undo_would_clear" | "snapshot_not_restorable", fields }` (undo would have to empty a field the draft held empty, or the draft holds a field `update_draft` would not take back) |
| `gmail.draft.send` | `draft_id` (the draft the fields were read from, never sent by id), nullable `thread_id` (the `replyThreadId` sent), complete `message` (exactly the `send_message` fields: plain addresses, From the connected account, empty `reply_to`, `in_reply_to` and `references`), `include_signature: false`, optional display-only `recipient_matches` (#4214) |

The complete parsed message carries `digest`, `bytes`, `from`, `to`, `cc`,
`bcc`, `reply_to`, `subject`, `in_reply_to`, `references` and `body_text`.
Mailboxes carry canonical `address`, `local`, `domain` and nullable
`display_name`. The host rejects parser problems, HTML, attachments and
unreadable fields before constructing a card; a send is bound to exactly its
card's `send_message` input (#4214). Unknown fields and truncated content projections are rejected;
`body_text` is complete, bounded by `GMAIL_LIMITS.draftBodyChars` (32,768 Unicode code points).
Irreversible cards offer neither standing choice. Reversible untainted cards
may offer only `allow_always`; tainted cards may offer only `allow_for_session`.
`rememberable` derives from those offers, independently of generic tool storage.
The generic Always allow control is never shown for a Google card.

`tool_approval` adds optional `forSession: boolean`. Once omits both choice
fields; always sends `always: true`; session sends `forSession: true`.
Google choices are forwarded distinctly as `PermissionDecision`, including
when `updatedInput` is present; other kinds retain their existing behavior.
Neither a generic tool grant nor a generic Always allow answer authorizes or
persists a Google grant. Additively (#4212), the Google ledger retains remembered approvals and the
UI-server database retains session allowances; dedicated mail cards and
allowance management are present.
The write host must validate offered choices, unchanged input and current
authority before dispatch. Decline retains the existing `tool_denial` shape.

### Google write results and admission (additive, #4211)

The real host runs `gmail.modify` and `gmail.draft.save` (#4213),
`gmail.draft.send` and `gmail.trash` (#4214) through these contracts over the
MCP write tools. A host that keeps no Google write state refuses them at
availability with `transport_incompatible/writes_unavailable`, before a card,
decision, inverse, digest, journal effect or request.

A successful write returns `{ ok: true, tool, operation, effect, admission,
result }`. `effect` is `reversible` or `irreversible`; `admission` is `card`,
`policy`, `remembered_approval` or `session_allowance`. The tool and operation
must agree. Each receipt is strict, bounded and structured; it carries no mail
body, subject, address or arbitrary transport text:

| Operation | `result` |
| --- | --- |
| `gmail.modify` | Changed `message_ids`, `add_label_ids`, `remove_label_ids` |
| `gmail.trash` | Changed `message_ids` |
| `gmail.draft.save` | `draft_id`, SHA-256 `fingerprint` of the stored draft, optional `undo_unavailable` (an update whose undo cannot restore what it overwrote, #4213) |
| `gmail.draft.send` | Reviewed `draft_id`, returned `message_id`, nullable `thread_id` (#4214; the draft stays, so there is no cleanup field) |

The refusal envelope is unchanged, except that a modify or a trash that
stopped at a failed call adds `partial: { changed_message_ids,
unchanged_message_ids, unknown_message_ids }` (#4213, #4214;
`unknown_message_ids` holds at most the failed call's message), and a draft save whose outcome is unknown after Google
answered with the draft's id adds that `draft_id` (#4213; never verified). New host refusal reasons include
`policy_changed` (`policy_denied`; the turn keeps its policy, so the change applies from the next message), `standing_choice_unavailable`
(`approval_declined`), `draft_locked` (`draft_locked`), `check_not_admitted`,
`missing_confirmation` and `admission_closed` (`policy_denied`; a misused
admission of a write that needs no call, an answer to Google's confirmation
with none allowed, or an admission after the call ended, #4213; nothing is
sent), `already_dispatched` (`policy_denied`; an admission asked for more
often than the call's decision allows, a send once and a modify or trash once
per message it changes, #5521;
`already_dispatched`, `packages/ui-server/src/google/write-engine.ts`; nothing
more is sent), `missing_admission` (`policy_denied`; a prepared write that
ended without passing its final admission, or a confirmation of a call that
sent nothing, #5521;
`missing_admission`, `packages/ui-server/src/google/write-engine.ts`; nothing
is sent), `cancelled` (`policy_denied`; the turn ended before a request left,
the transport's own cancellation of a write request still waiting for its
catalog, write slot or token included, #5521; nothing was sent, a single-call
write withdraws its inverse, and a modify or trash lists that message
unchanged; a cancellation once a request may have left stays
`outcome_unknown/cancelled`, as does a write a disconnect cancels once a
request of it may have left, #5756), `card_schema` (`draft_not_displayable`; a prepared change the card
schema cannot represent, #4213), `transport_unavailable` (`unavailable`; a
host without a Google transport for writes, #4213), `card_too_large`
(`draft_not_displayable`: the card's JSON exceeds `GOOGLE_APPROVAL_CARD_BYTES`
and is never shown, so an approval frame is never shrunk in transit), and
`recording_unavailable` or `state_unavailable` (`unavailable`). A timeout or
ambiguous failure after dispatch is `outcome_unknown`: the write may have
happened; the host never retries it. Each write request the host admits
leaves once, and when Google asks to confirm it, one answer follows; the
transport never sends a write request again, whatever follows it, a 401 or
403 included (#4657). A send's own refusal reasons are
[below](#irreversible-gmail-writes-4214).

Additively (#4212), reversible untainted cards offer `allow_always`; reversible
tainted cards offer `allow_for_session`. Irreversible cards offer neither; an
answer choosing an unavailable offer or both offers is declined. Canonically
identical approval input echoes are accepted; any edit is declined. A card
approves one exact operation, once. Only the brain's owner can answer a Google
card: an answer from another principal is ignored and the card stays pending. The host rechecks live owner authority,
safety and the current Google policy block after the card and at dispatch.
An exact card stays bound to the complete safety snapshot it was decided and
shown under: any change before dispatch refuses it (`safety_changed`) and needs
a fresh card.
Card-less writes additionally re-evaluate admission and routing as recipient
`google` under the account write lock. The decision and any inverse commit
before dispatch; unrecorded decisions authorize nothing. A refusal after that
commit but before dispatch adds a refused receipt for the same `callId` and
withdraws the prepared inverse, which nothing can need. Audit receipts retain
metadata only. Card-owned send locks end with the card and are cleared at host
startup. A failed startup cleanup restricts only Google writes and retries
with bounded backoff; reads and chats remain available.

The #4213 MCP port targets `update_message_labels` once per message, and
`create_draft` / `update_draft`. Modify must pre-read labels under the account
lock, record the inverse before each call, and stop on the first failure,
retaining inverses for changed messages and reporting the rest unchanged.
At most 25 resolved messages are admitted. Only INBOX, UNREAD, STARRED and
user label ids are supported; hidden threads and hidden deltas stay concealed.

Reply cards show the host-composed message exactly and the original Google
quotes apart, never a predicted stored body; post-write fingerprints cover the
stored draft, the quote Google appends included. Only host-composed fields go
to `create_draft`. Updates require an exact snapshot and escalate unless
session/account/owner provenance and the last confirmed fingerprint still
match and the snapshot can be restored (`undo_unavailable` otherwise).
Unreadable, HTML, attachment-bearing or unrepresentable fields refuse as
`draft_not_displayable`. An unconfirmed post-write fingerprint leaves an
unknown inverse, keeping the draft id Google answered with as an unverified
target, and must not retry the write. A snapshot goes with its inverse: pruned
within an hour of its expiry, and on disconnect with every inverse of the
account (#5128, [disconnect](http.md#google-disconnect)). The hourly prune
keeps an `unknown` inverse until disconnect (#5577), and the row of a write
or an undo still in flight (`prepared`, `undoing`) until it settles, each
with its snapshot.

The engine's prepared-operation injection is internal test plumbing, absent
from the public package API and configuration.

### Live orientation disclosure and progress (additive, #3623)

Both first-party profiles now disclose transfer at Start of selected
brain/user guidance, domain names and bounded identity/current-focus context,
including in a fresh chat with no history. The existing exact
`conversation_start.disclosed` echo check rejects an older profile before
repository reads, recovery/takeover or provider open. There is no new grant
resource, wire frame or protocol revision. Enter/Cancel remain local and new
content is never transferred silently before Start. The
[package contract](package-api.md#live-brain-orientation-and-task-status-additive-3623)
defines the optional frozen orientation and provider status methods.

Existing `conversation_work` states remain unchanged. For contextual tasks
the first-party adapters additionally receive minimal exact-task queued and
running feedback after persistence and host turn admission starts,
respectively. Running does not establish backend/tool invocation; governance
admission may still be pending. This does
not convert a request proposal into acceptance or a status into completion;
provider/native and host identities remain bound, and refused work executes
no turn. Refused Gemini responses are scheduled `WHEN_IDLE` to allow an
explanation. A send/append is not a spoken acknowledgement or playback
receipt. Screen-only approvals, stale-result suppression and no replay remain
unchanged. [The guidance reference](../live-conversation-guidance.md) separates
transport proof from real-model judgment and listening qualification.

### Observed content map disclosure (additive, #3630)

Both first-party Start profiles additionally name a bounded **observed partial
content map** from existing directory indexes. The exact disclosed-profile
check still precedes enumeration, reads, epoch replacement and provider open;
an earlier profile cannot silently admit this transfer. The optional SDK
[`content_map` knowledge topic](package-api.md#observed-live-content-map-additive-0450-3630)
adds no wire field, frame, revision, authority or automatic work. Existing
capture consent, task identities, ordinary screen approvals, append-only
history and no replay remain. Exact accepted-task progress asks for one brief
task-specific acknowledgement; running still means host admission, and does
not renew the acknowledgement or establish backend/tool entry.

## Session safety history (additive, #3604)

The optional boolean `sessionSafetyHistory` in `server_hello.capabilities`
advertises read-only host sidecars. The optional sibling `safetyCapabilities`
is version 1: `read:true`, `review:boolean`, `originRules:false`,
`repositoryRules:false`, `recipientRules:false`,
`readOnlyReason:"review_unavailable"|"owner_required"|null`, detector version 1
and effective page, frame and cursor limits. Hosts exposing #3603's individual
HTTP review set `review:true` and a null reason only for the live password-mode
human owner; other callers receive false with `owner_required`. Hosts without
that service retain `SAFETY_READ_CAPABILITIES` and `review_unavailable`.
Review hosts optionally add literal `reviewBodyBytes:16384`,
`reviewLifetimeMs:900000` and `receiptLifetimeMs:86400000` limits. Capability
advertisement grants no authority: every HTTP operation rechecks it, and no WS
review/mutation frame is accepted. Standing-rule flags remain false.
Older clients ignore these optional fields; clients
without both read declarations report unavailable and send no read/unsubscribe
frames to an unsupported host. No verdict endpoint,
mutation authority or fully qualified detector is implied by read support.

After declaring the same capability in `client_hello`, clients may send:

- `safety_read`: `{type,version:1,requestId,target,cursor?,limit?}`. The target
  is `{sessionId}` or the exact provisional `{turnId,bindingId}`. Reads cannot
  discover/create a session by guessing aliases. The host replies
  `safety_history: {type,requestId,page:SafetyPage}`.
  Additively for #3605, hosts advertise the independent boolean
  `server_hello.capabilities.sessionSafetyEntryCorrelation`. Only after this
  declaration may a client add `includeEntries:true`. Opted-in occurrence
  records may contain `entry:{kind:"tool",toolUseId}`; the tool ID uses the
  existing bounded ID grammar. Both the occurrence's host `turnId` and this
  explicit tool identity must match a displayed entry. A host operation UUID,
  names, arguments, timing and adjacency do not establish that join. Absent
  correlation uses a separately named turn event. The snapshot pins this
  choice for all pages and its subscription; changing it through a cursor
  refuses. Default reads and subscriptions retain the original strict record
  shape, and `safetyCapabilities` itself is unchanged for older clients.
  Minimal correlation survives detail pruning and is deleted with its evidence.
- `safety_subscribe`: `{type,version:1,requestId,identity,afterRevision,snapshotId}`.
  One selected history subscription per connection replaces its predecessor.
  `identity` is the canonical `{sessionId,historyOwnerId,historyGeneration}`
  or provisional `{turnId,bindingId}`. The snapshot must have been issued to
  this exact principal and identity at `afterRevision` and remain unexpired
  when the subscription is accepted. Its opaque ID pins the exact collection
  membership even if adoption has not yet advanced the brain-wide revision.
  `safety_unsubscribe: {type,version:1}`
  removes it; disconnect/auth loss also removes it.
- `safety_update`: `{type,update:{version:1,identity,fromRevision,toRevision,
  projection,records}}`. Both revisions are canonical unsigned decimal strings
  bounded by uint64. Each update contains all selected-history records in its
  `(fromRevision,toRevision]` interval and the authoritative aggregate at its
  end, including changes with no detail rows. Revision numbers are brain-wide;
  unrelated history revisions need not have a selected-history record.
- `safety_unavailable`: `{type,version:1,requestId?,reason}` where reason is
  `unavailable|unauthorized|expired|capacity|generation_changed|gap`. Gaps,
  expired snapshots, generation changes and oversized deltas require a fresh
  snapshot. No partial delta claims continuity.

Pages echo their input `cursor` to prove ordering. The aggregate is independent
of paginated detail and stored with the snapshot. `snapshotComplete` is true
only when `nextCursor` is null. A client assembles one snapshot in cursor order
and accepts updates only when `fromRevision` equals its current revision;
older/duplicate updates cannot decrement its aggregate. Partial pages, historic
review receipts and missing fields cannot label a session normal. After a gap,
first-turn adoption, reconnect or restart, obtain a new snapshot. Canonical
occurrence/decision IDs survive adoption and replay; client caches are cleared
on retirement and auth loss and late request IDs cannot repopulate them.
Adoption that adds pre-watermark collections invalidates paging and live
continuity with `gap`; it cannot insert old records beneath a pinned aggregate
or silently skip them in a delta. New post-watermark collections remain eligible
for ordinary contiguous delivery. Duplicate pages after completion and updates
from a previous subscription during pagination leave the aggregate intact;
the final-page subscription replays from the pinned watermark.
Local pending input and recording-loss latches can change without a committed
revision, including when the failure notice itself rolls back. A subscription
whose projection changes at an unchanged revision emits `gap` and requires a
fresh snapshot. The one exception is the opted-in, display-only
`attributionUnknown` field (#4513): when only it changes, the subscription
sends `safety_update` with `fromRevision` equal to `toRevision`, no records and
the new projection. A client adopts that field and keeps the rest of its
aggregate; this is not a gap. A subscription starts from the field its
snapshot's final page delivered; when responses of that page differed (a
retried page), it receives one such update as soon as it starts, carrying the
current field. Final delivery also rejects a view that omits newly pending
input or known local recording loss. A same-revision restrictive update is not
an ordinary duplicate: clients retain the more restrictive aggregate and
resynchronize; a same-revision normal frame cannot loosen that state.

Records are tagged `occurrence`, `exposure` or `safe_decision`, with immutable
host record ID, original sequence/time, turn, binding and occurrence ID.
Occurrences retain their exact host operation/signal/exposure IDs where
available, source, detector, exposure state and allowlisted transport provenance.
The source inventory includes every durable taint source, including
`apify_result` from supported host discovery, inspection and Actor results,
`github_result` from the host GitHub read tools (#3797), and `google_result`
from a content-view result of the host Gmail read tools (#4207).
Opaque connections have null operation/provenance, never inferred Git/tool
attribution. Pruned details explicitly use null unavailable correlation fields;
independent occurrence IDs and aggregate counts survive. Text is display data,
never HTML, instructions or provider conversation content. Commands, file/page
bodies, URL credentials/query strings and arbitrary model text are omitted.

Each page/update is bounded to 100 records and 262144 bytes. Oversized replay
requires resync from the durable ledger; there is no unbounded delta cache.
Snapshots use at most 256 entries, 32 per principal and 4194304 aggregate bytes;
the shared cursor table caps at 4096 positions, each at most 512 bytes and valid
for 300000 ms. At most 256 reads (32 per principal) wait at once, and 256
subscriptions exist per host. Replaced subscriptions keep their in-flight reads
inside those same read limits until settlement. Capacity refusal preserves all durable evidence.
The existing one-second authorization sweep drives bounded live read delivery.
Every asynchronous settlement and final delivery rechecks live principal,
canonical generation, retirement and snapshot expiry. Permanent minimized
retirement fences remain owned by the existing chat lifecycle.

These sidecars never change provider messages, tools or system prefixes. The
host-only verdict store remains separate; this slice changes no effective-taint
admission semantics or Settings policy. The semantic G6 break remains governed
by the prior maintainer ruling in the session-safety ADR.


Idle journal maintenance records scrub results in the existing `journal_scrub`
Activity event payload. The optional numeric `capacityBlocked` field counts
candidates whose quarantine charge could not fit this pass; those verified
candidates still contribute to `unaccounted` / `unaccountedBytes`. Optional
`readFailures` is an array of `{ path, errorClass, message }` diagnostics for
individual stat/open/read refusals; paths are relative to the private object
root (with `quarantine/` when applicable), and messages are bounded to 2000
characters. Either condition leaves the result `partial` with the existing
`quarantine_pending` reason. Read refusals do not assert corruption. No existing
event, outcome or reason discriminator changes. The optional
`schemaSkipReason: "quarantine_schema_not_admitted"` names a skipped pass whose
quarantine schema could not be admitted within quota. That result uses existing
`state: "skipped"` and `reason: "quarantine_pending"`, lists no files, and retries
on a later idle pass. Ordinary journal writes remain available. This optional
metadata ships in a minor.


Routine-maintenance cron Activity adds a `git_publication` event and the optional
`maintenance.git_publication` span attribute (a JSON string). Its small payload
is `{ state: "published" | "discarded", reason: string | null }`, generated by
the host after publication selection. Named discard reasons include
`maintenance_report_incomplete`, `maintenance_report_invalid`,
`maintenance_report_too_large`, `maintenance_report_read_failed`,
`maintenance_failed`, `git_step_not_ok`, `publication_disabled` and
`maintenance_interrupted`. A missing or unusable report ends the cron span with
the existing `error` outcome and the named `git_publication_discarded` reason;
the recorded child exit code is unchanged. Other discard conditions retain the
normal command outcome and carry their cause in this optional metadata. No
existing outcome or reason enum gains a value. This ships in a minor.

### Historical admission evidence (additive, #3609)

A server advertising `sessionSafetyAttribution:true` accepts
`includeAttribution:true` on `safety_read`. This opts the snapshot, all its
pages and its subscription into the projection's optional
`attributionUnknown` field (#4513): per binding, the tool-use IDs under which
the host saw differently named calls, or `null` when it could not check every
ID of that turn. A turn never checked reports nothing. Older readers never
receive the field. The client takes attribution only from it.

A server advertising `sessionSafetyNonDelivery:true` accepts
`includeNonDelivery:true` on `safety_read`. This opts the snapshot, all its
pages and its subscription into the terminal exposure state `not_delivered`
for a fetch the host proved never ran. Legacy readers receive
`interrupted_unknown` for that record. The aggregate excludes the proven
attempt in both cases. The original occurrence remains inspectable (#4514).

A server advertising `sessionSafetyAdmissionEvidence:true` accepts optional
`includeAdmissions:true` on `safety_read`. Only opted-in snapshot pages and
their subscriptions include occurrence `admission` evidence. Cursor continuation
pins this choice alongside entry correlation; changing it requires a fresh
snapshot. Older readers retain their strict record shape and conservative
interpretation. New clients omit the field when the server capability is absent.
HTTP readers explicitly opt in with `admissions=1`; repeated/invalid query values are refused. This affects host UI sidecars only; it never changes provider history.

### Combined single-trigger and future-source review (#3611)

All three combined-review endpoints are supported POST operations in the
[classified HTTP inventory](../http-api.md#inventory-and-selection), with live
password-mode owner, exact Origin and bounded JSON authority fences. Status is
a read-only POST; it adds no GET or implicit HEAD endpoint.

When `capabilities.sessionSafetyFutureRules` and `safetyCapabilities.review`
are true, a password-mode owner may
POST `/api/sessions/:id/safety/reviews/future/prepare` with the individual
review body plus `future: { incomingContent: true, recipientWhileRestricted:
boolean }`. The recipient flag is independently chosen, off by default.
Only finalized proxy occurrences with host-attested web-origin or explicitly
labelled tunnel provenance qualify. Repository choices remain unavailable.
The response binds a request ID, exact session/occurrence, the proposed policy
bytes/diff, review ID and SHA-256 reviewed-bytes hash. Clients must display this
review before POSTing `/future/commit` with `{ version: 1, requestId, reviewId,
reviewedBytesHash }`. No caller-supplied selector, principal or historical range
is accepted. Old clients retain the existing individual review endpoints.

The protected Settings operation stores its original single-verdict handle
before publication. Publication precedes that verdict; publication alone never
resolves the occurrence. Responses distinguish `verdict_committed`, `partial`,
`unknown` and `refused`, retain publication evidence and the original verdict
receipt, and include separate live `currentProjection` and rule presence
(`present`, `removed`, `changed`, `unknown`). A proved publication can resume
only its original verdict request; unknown publication requires fresh review.
Retries never republish a removed rule. All other recorded triggers, including
later input from the same source, keep their identities and verdicts.

Prepared reviews expire after 15 minutes, with existing 24-hour receipt
retention and bounded Settings/verdict capacity. Existing live owner epoch,
Origin/JSON, session generation, evidence revision and protected publication
fences apply. Auth/session changes discard pending browser work without replay.
These host sidecars never enter provider history.

POST `/future/status` with `{ version: 1, session, occurrenceId }` reads the
retained combined operation selected by completion/publication evidence,
without publishing or committing a verdict.
It returns the same result envelope, or null when no receipt is retained. Commit and status derive
completion from the exact operation's durable verdict decision, including after
a lost acknowledgement or a retry refused by the pending-review quota. A retained
noncommitted verdict receipt has its internal request/operation IDs redacted on
both endpoints. Missing verdict receipts do not erase a durable decision.
Clients correlate prepared and committed responses with the originally requested
session and occurrence before using a handle or acknowledging completion.
A failed status read (including a mismatched target) displays explicit
could-not-verify uncertainty; successful JSON null clears the receipt display.
Only the newest overlapping status read can update that display. The
owner UI reads this after reload and on focus to show partial/unknown completion
and current rule presence separately from the remaining-trigger projection.

#### Combined-review ordering and legacy capability encoding

A verdict handle bound to a combined operation requires that operation's durable
publication proof inside the FULL verdict transaction, including commits through
the individual review endpoint and receipt replay. `publication_unproven` refuses
only that attempt without consuming the handle; equal current policy bytes are
not publication proof. Prepared/noncommitted status redacts the internal verdict
request and operation IDs. A separately prepared individual review remains an
independent human decision and does not finish the combined operation.

For compatibility with the previously shipped strict SDK parser, every
`server_hello.safetyCapabilities` retains `originRules: false`,
`repositoryRules: false`, and `recipientRules: false`. Future-rule support is
instead offered as the additive boolean
`server_hello.capabilities.sessionSafetyFutureRules`, which is true only when
live owner review, host runtime origin/recipient enforcement, and protected
Settings preparation are all available on the host (false, for example, on
hosts where protected Settings preparation is unavailable). A refused combined
preparation leaves no prepared row in `safety_review_requests`. A new UI enables
its local future source/recipient controls only when that offer and
`safetyCapabilities.review` are both true. Old UIs ignore the boolean offer and
retain safety history and individual review. No protocol revision or breaking
schema migration is required.

Operation completion text never asserts current rule presence or current trigger
resolution. Refreshed status owns current rule presence; the live safety ledger
owns the selected trigger's verdict and remaining-trigger count. A partial
combined receipt can coexist with a later independent safe decision.

Status recovery considers only the current principal/served brain/session's
retained Settings operations, using the same retention clock as Settings reads.
A committed verdict takes precedence. Otherwise, rule presence in the currently
verified policy takes precedence, then proved publication ordered by its durable
trust revision, then unknown publication, then the newest unpublished preparation.
Preparation expiry is not publication order. Selection and readback share a read transaction
after the policy lock and refresh waits. Expired or concurrently pruned receipts
return JSON null without needing another write to prune storage. Authority and
session fences still apply before delivery. The UI sequences focus reads so an older
success or failure cannot replace a newer rule-presence result.

### Google standing admission (additive, #4212)

The real host runs every Gmail write through these contracts over the MCP
write tools (#4213, #4214); only modify and draft save can be remembered or
allowed for a session, since send and trash are irreversible.

An unedited screen allow with `always` remembers (principal, brain, resolved
account identity, operation, entity) in a private common SQLite ledger. Memory
is inert while tainted, and cannot override deny, hidden labels, routing,
per-call or per-turn limits. `forSession` on a tainted reversible card grants
that session alone at most 100 subsequent items, across turns, for at most
24 hours and only within the granting host epoch. Entities granted on one card
share its 100-item budget. Reservations commit before execution; an uncertain
execution or later refusal does not refund them. The per-turn limit still
applies. Voice may consume standing admission but never grant it.

Allowances become void on a full governance-policy hash change, principal
loss or return to normal safety policy. They are never transferred to a
handoff, fork or imported session, and chat deletion scrubs them. Final
admission rereads grant liveness, policy, safety, authority and routing;
revocation applies to the next call, including an awaiting dispatch.

The engine reads the verified token account before preparation and again before
recording a standing choice. It checks identity after the session writer await;
a mismatch withdraws the new grant and refuses the call. The lowercased account
address keys grants, inverses and locks. A changed identity refuses as
`unavailable/account_changed`; unavailable identity restricts only that write.
No provider-facing tool, prompt or earlier message changes with a grant.

A `google_call` audit may add `standingFailures`, at most four authenticated-audit-reader
storage diagnostics with `store` (`remembered_approvals` or
`session_allowances`), `site` (`read`, `reconcile`, `grant` or `reserve`),
`errorClass` (128 characters) and fixed `message` (500 characters maximum; no host paths or raw errors).
The event supplies session, turn and time. A `grant` failure records that the standing choice was not kept. The detailed credential-redacted error is logged only on the host. These diagnostics never enter tool output
or safety evidence. A database-wide recording failure can also prevent this
audit; the structured host log remains the fallback in that case.


If a standing grant cannot be stored, the exact approved call still runs once
and its successful write receipt adds `standingChoice: "not_kept"`. A failed
allowance reservation still refuses before dispatch. Final admission must retain
the same admission kind, preventing a switch to an unreserved allowance.

The shared ledger uses `BRAIN_GOOGLE_LEDGER` (server default:
`DB_PATH.google-ledger.sqlite`; standalone requires an explicit absolute path),
outside the brain and masked from workers. Brain identities are opaque hashes of
canonical brain paths, shared by host and CLI. Operations reopen the ledger,
so deletion reads empty and replacement cannot leave old approvals live.
The ledger file is private (0600); its host-owned directory may be 0755 but
must not be group- or other-writable. An in-memory UI database needs an
explicit absolute ledger path, otherwise remembered approvals are unavailable.
Listing allowances never writes. Collection, record and pending lookups use
persistent indexes; old-epoch allowances are cleared at host startup even
while concrete writes are disabled.

Continuity and the safety projection both treat payloads rejected by SQLite's
single-argument `json_valid` as unreadable, including JSON5, JSONB and
over-depth JSON. No newer SQLite feature is required: Bun on macOS uses
the system SQLite.

Durable normal transitions clear allowances at the underlying safety tables,
including recorder-latch recovery and reservation release, even with no Google
call between normal and restricted states. A grant requires durable restriction;
in-process-only restriction receives once-only approval if it cannot be kept.
A null policy hash invalidates only its collection's session. A known differing
full policy hash invalidates all allowances. An entirely unobserved policy
A→B→A file edit, with no intervening turn or Google call, cannot be detected.

### Gmail preparation (#4213)

Before admission, label ids are checked against the account's label list, and
hidden or missing targets read as `not_found`; target-independent failures
keep their real error codes. A modify makes one `update_message_labels` call
per message it changes. Replies leave the account out of their recipients,
need a readable thread, and show the complete body they compose and, apart,
the original Google quotes. The body the host composes counts at most 32,768
Unicode code points; Google's quote is not composed by the host and does not
count. A reply without a
recipient, a blank body, or an update that would clear a field, change
nothing, or drop an HTML part or attachments refuses before a card. Updates
send only the fields given, which `update_draft` merges onto the draft. The
write inputs and stored-body shapes are proven against hand-written fixtures
from Google's public reference; live shapes are NOT-CHECKED
([MCP tools](mcp.md#reversible-gmail-writes-4213)).

Google's confirmation of a write is answered `ALLOW_ONCE` only for the call's
own card, approved unedited (#4211 scope 6); every other call answers
`approval_denied/confirmation_not_shown`, and Google's dialog text reaches
neither the model nor any frame.

### Irreversible Gmail writes (#4214)

The real host runs `gmail.draft.send` through `send_message` and `gmail.trash`
through `trash_message`, over the MCP write tools, inside the same engine.
Both are irreversible: an exact, unedited card that offers no standing choice,
recorded as an `outward_action` (`google_write`) with no inverse. Draft delete
left the v1 catalog: Google's Gmail MCP server has no draft-delete tool, so the
draft tool's `action` takes `create`, `reply` and `update` only, and the
operation id `gmail.draft.delete` is no longer a catalog or policy operation.

The send card and digest bind the exact explicit `send_message` input: To,
Cc, Bcc, the subject, the reply thread (`replyThreadId`, when the draft's
thread holds another message) and the complete text body, as plain addresses.
From is the connected account, `includeSignature` is always `false`, and
`draftId` and `replyToMessageId` are never sent. The `digest` is the SHA-256 of
that input as sorted-key JSON. Signature suppression still requires
disposable-account proof. Before any card the host refuses
`draft_not_displayable` with reason `send_draft_has_html`,
`send_draft_has_attachments`, `send_body_too_large` (over 32,768 Unicode code
points), `send_body_not_plain`, `send_header_unreadable` (a recipient that does
not parse, a subject that is not one plain line, no sender),
`send_address_not_plain`, `send_draft_no_to`, `send_from_not_account` or
`send_draft_unreadable`. No MCP read returns a draft's Reply-To, so none can
be refused, and `send_message` carries none. Every recipient is validated
against `gmail.send_to` and `max_recipients`; display names grant no
authority. A card-owned draft lock refuses a concurrent save or send of the
draft (`draft_locked`). After allow, the host reacquires the account write
lock and rechecks live authority, safety, the prepared input and competing
send locks. Changes require a fresh card.

The account-scoped digest ledger refuses a recorded digest as
`already_sent/digest_recorded` and an uncertain one as
`outcome_unknown/digest_pending`, including after restart, before any card;
missing or unreadable digest storage refuses
`unavailable/digest_store_unavailable`. The send reserves its digest
synchronously at its final admission, immediately before the request; a
failure before it (a token refresh that fails, the turn ending) reserves
nothing and sends nothing.

**Attempts (#4657).** One approved card makes exactly one `send_message`
request. When Google asks to confirm it, the host sends at most one answer to
that request, and nothing after a confirmation asked again. Nothing sends it
again: not the engine, which admits one dispatch per send and refuses a
second as `policy_denied/already_dispatched`, and not the transport, which
never repeats a write request, whatever follows it (a timeout, a lost
connection or response, a body that ends without a result, a 5xx, a 401 or a
403).

A send the MCP transport proves Google never ran (it answered `dispatched: false`:
nothing left, or Google's confirmation was declined or its answer never left)
releases the reservation with the cause `mcp/not_dispatched`
(`PRE_REQUEST_FAILURES`, `packages/common/src/google/pre-request.ts`), the
only cause that releases one, and answers its own refusal (a cancellation as
`policy_denied/cancelled`); when that release cannot be recorded it answers
`outcome_unknown/digest_failure_recording_failed` (the draft was not sent, and
the digest stays pending, so that input is never sent). Every other failure after
the request, a definite refusal from Google such as `forbidden/http_403`
included, is `outcome_unknown`: the request may have reached Google, so the
message may have been sent. The digest stays pending with the cause
`outcome_unknown/<reason>` (still pending, without it, when that cause cannot
be recorded), so that input is never sent again, and the answer keeps the
failure's reason and tells the owner to check Gmail's Sent folder, or to edit
the draft to send new input. A confirmed send records its
digest as sent; when that record fails it answers
`outcome_unknown/digest_confirmation_failed` and the digest stays pending.
The ledger stores no body, address headers or conversation content.

After a send the draft stays: there is no draft-delete tool, and the recorded
digest refuses to send it, or any draft with the same fields, again
unchanged. The send result is `draft_id`, `message_id` and nullable
`thread_id`; it has no cleanup field, and a confirmed send is never audited
as incomplete cleanup.

Trash pre-reads each message like a modify, with the same hidden-label and
hidden-thread refusals, at most 25 messages and `limits.items_per_call`, and
makes one `trash_message` call per message. A draft's message among its
targets, by id or in a thread, refuses `policy_denied/draft_message` before
any call and after the hidden-label checks (`prepareGmailTrash`,
`packages/common/src/google/mcp/writes.ts`), since whether trashing it deletes
the draft is unproven. It stops at the first failed call
with the `partial` envelope, its message unknown and the error
`outcome_unknown` when that call may have run. It records no inverse and stays
irreversible until the disposable-account proof that `untrash_message` plus
the labels the pre-read saw restores a message is recorded (#4214 scope 3).

<a id="stable-scoped-network-approvals-and-expiry-attribution-additive-0450-4966-1763-3595"></a>

## Stable, scoped network approvals and expiry attribution (additive, 0.45.0, #4966, #1763, #3595)

Three optional capability booleans are added to `client_hello.capabilities` and
`server_hello.capabilities` (`PROTOCOL_REV` stays 5; older clients and servers
ignore unknown fields):

- `approvalUpdates` (#4966): the client handles in-place `tool_approval_request`
  updates carrying the same `toolUseId` and an updated opaque `revision` string.
- `networkApprovalScopes` (#3595): the client supports `network.scopes` on
  `tool_approval_request` and sending `networkScope` (`"once" | "origin" | "session"`)
  on `tool_approval`.
- `networkGrants` (#3595): the client accepts `network_grants` frames reporting
  active standing grants for a session.

### In-place network card updates and arming (#4966)

A `tool_approval_request` for `toolName: "Network"` may carry optional
`revision` (opaque revision string computed from the card's origin, method,
restriction state, sorted taint classes, coverage state and non-pending loss
reasons), `origin` (canonical origin key string, e.g.
`https://host:port` or `managed:connect://host:port`), and `network`
(`NetworkApprovalOffer`: `{ transport, scheme, host, port, scopes,
managedReference?, suspendedGrant?, classes? }`). When a new taint class
arrives while a `Network` card is waiting, the host updates the pending card in
place and broadcasts an updated `tool_approval_request` with the same
`toolUseId`, new `revision` string, updated `description` and updated `network`
offer. `tool_approval` and `tool_denial` accept optional `revision` (and
`tool_approval` accepts optional `networkScope`). The host enforces a 500 ms
arming window after each revision update: a reply whose echoed `revision` does
not match the card's current `revision`, or a revisionless reply arriving during
the arming window, is refused without settling the card and the host redelivers
the current `tool_approval_request`.

If the waiting proxy connection closes before the user answers, the host
records `safety_admission_expired` with `reason: "operation_cancelled"` and
emits `tool_resolution` with `outcome: "expired"` and
`expiryCause: "operation_cancelled"`.

### Truthful approval expiry attribution (#1763)

`tool_resolution.outcome` (`"granted" | "denied" | "expired" | "unknown"`)
and Activity span outcomes distinguish non-denial endings from explicit user
denials:

- Approval deadline expiry resolves with `outcome: "expired"` on
  `tool_resolution` and `outcome: "timeout"` on the Activity permission span.
- Host stop, safety-change withdrawal, turn end, orphan connection close, or
  grant-storage failure resolves with `outcome: "expired"` (and optional
  `expiryCause`: `"safety_changed" | "turn_ended" | "grant_storage_failed" |
  "operation_cancelled"`) on `tool_resolution`, and `outcome: "cancelled"` on
  the Activity permission span.
- Only an explicit user denial emits `outcome: "denied"`.
- Roadblock extraction does not count `timeout` or `cancelled` permission
  expiries as user `permission_denied` denials.

### Scoped network approvals and standing grants (#3595)

Interactive tainted-destination `Network` cards offer `scopes: ["once",
"origin", "session"]` when safety coverage is complete (`coverage.state ===
"complete"`) and the turn is bound to a persisted session with grant storage, or
`["once"]` only for `managedReference` GitHub acquisitions, unbound turns, and
sessions with incomplete or legacy safety coverage. The host refuses an
unadvertised `networkScope` on `tool_approval` without settling the card and
redelivers the current `tool_approval_request`. Settling a card emits
`tool_resolution` with optional `networkScope` and, for sibling cards or
subsequent connections covered by a standing grant, `grantedByGrant: true`.

Approving with `origin` or `session` (only permitted while safety coverage is
complete) persists a `network_grant` governance event bound to the session and
its `historyGeneration`, and pushes `{ type: "network_grants", sessionId,
grants }` (`ServerNetworkGrants`) only to connections that advertised
`networkGrants` and belong to the session's account. Grants suspend
automatically (`suspended: true`, never auto-applied) whenever a new taint class
arrives that was not in `grantedClasses` or session safety coverage is not
complete, never bypass `network.deny` or voice restrictions, and can be revoked
through the HTTP grant routes (affecting later connections only). Nothing here
enters provider history.


## Google read approvals (additive, #4207)

`tool_approval_request.kind` accepts `google`. A Google input must match exactly
one of the strict read, training warning and mail schemas: since #5127 the
input may be Brain's training warning (`GoogleTrainingWarning`,
[below](#google-training-warning-additive-5127)), and `/schemas` takes exactly
one of the read-or-training union (`GOOGLE_PERMISSION_INPUT_SCHEMA`) and the
mail schema. The read and mail operation enums are disjoint; reads
additionally require `request: "read"`, and the training warning
`request: "training"`. Server/client unions preserve every shape. Host answers
route by the stored pending input, never a client kind or answer shape: a read
choice cannot approve mail and a bare mail allow cannot answer a read. UI rows,
subagents, Actions and restored transcripts select the card by the same input
schema.

A frame whose Google input matches none of these schemas fails the frame
schema, for example from a host of a later release. `BrainUiClient` drops and reports it
unless its consumer passes `onUnreadableGoogleApproval` (#5478). It then keeps
only the request's `toolUseId`, `toolName`, raw `input`, `sessionId`, `turnId`
and `revision`, and remembers the turn for the reply. The first-party chat
draws such a request, and one that names itself a read but does not parse
(#5483), as a refuse-only card with the raw input. Its one answer is a plain
`tool_denial` echoing the turn, and the chat sends no approval for it. The
host checks an approval against its own schemas: it refuses any approval of
a card it cannot parse itself, leaves it pending and sends it again, but a
card only an older client cannot read is one the host can parse, so the
refuse-only rule for that case is the first-party client's. Who may
answer a Google card never depends on whether its input parses: a host built
without `googleOwner` takes the turn's own principal as the owner for every
Google card (#5479). For a read, `input` is
`GoogleReadApproval` (`@schlessera/brain-ui-sdk/tool-contracts`), validated on
receipt: `request: "read"`, `operation` (one of the five Gmail reads), `tool`
(the MCP tool), `arguments`, `choices` in Google's order, optional parallel
`labels`, optional `message` and `question`, `sessionGrant: boolean`, and,
for a thread or message read only, an optional `item` (below).
Display arguments whitelist `query`, `pageSize`, `threadId`, `messageId`,
`draftId` and `messageFormat`; Google's page token is never included.

A Google read card may include `sourceToolUseId` (#5288),
the runtime-issued id of the tool call that caused the request. It is optional,
non-empty and bounded by `MAX_ID_CHARS`; invalid correlation is ignored without
dropping the card. The client matches it to an activity span and can show the
same answerable card in that step's subagent drill-in. It never infers an
association from tool names. A card's own id remains eligible for matching,
even when source metadata is present.
The synthetic `toolUseId` remains the request's identity for every answer,
resolution and redelivery. This field is display correlation only: it grants
no authority and never enters model history or Google's request. Both Gmail
backend adapters pass the causing id separately from the tool's parsed input;
the host retains it per call and redelivers it with the pending request.

`GOOGLE_READ_APPROVAL_LIMITS` bounds choices to 16, each value to 128 UTF-16
code units, message to 4096, question to 512, each label to 256, query to 2048,
ids to 256, format to 64, the item's subject to 512 and its sender to 256.
Display strings are cut at code-point boundaries, with `messageTruncated`,
`questionTruncated`, parallel `labelsTruncated`, `argumentsTruncated`,
`subjectTruncated` or `senderTruncated` when cut. Choice values are never cut;
an oversized choice or count refuses the read without a card or answer. Google
text is untrusted owner display data, never provider history or an audit
payload.

`item` (`GOOGLE_READ_APPROVAL_ITEM_SCHEMA`, additive, #5268) names the mail
the read is for from the chat's own earlier results, whatever Google's message
says. `{ known: true, subject, sender, date }` carries what a successful Gmail
search or read the host returned to that session gave for the id the read
names: `subject` and `sender` (the sender's display name, never the address)
are untrusted strings or `null`, and `date` is an RFC 3339 instant or `null`.
`{ known: false, reason }` names nothing (`GOOGLE_READ_ITEM_UNKNOWN_REASONS`):
`not_returned` says the chat's saved record has no entry for the id and the
chat has no gap, saved or held in memory (a failed call, another session's
result and an id another tool named all name nothing); `unavailable` says
there is such a gap (a name the host could not record, one the bound dropped
or cut, or a chat older than the record) or the record cannot be read. One
residual: when the host can save neither a result's names nor its gap
marker, it holds the gap in memory and retries on the chat's next call or
card, and a restart before that retry loses it, so a later card may say
`not_returned` for mail that result returned. That card names nothing; it
never names the wrong mail. Only `gmail.thread.get` and
`gmail.message.get` payloads carry it (`GOOGLE_READ_ITEM_OPERATIONS`); an
absent `item` means the host keeps no record for the turn. The host never asks
Google, or any other source, to name an item. The record behind it is display
data kept with the chat's state: at most 1000 items per chat, the oldest
dropped first, and a per-chat gap marker with the time and cause of the first
gap, which the host also reports in its log. It never enters a tool result,
provider history or an audit payload. A client that ignores `item` draws the
card as before.

Only a current owner can answer. A Google read card is `rememberable: false`,
never auto-allowed by generic tool grants and never saved to `toolAutoAllow`.
`tool_approval.updatedInput` is strictly `{ choice: string }`, naming an
exact offered value. Optional `forSession: true` is accepted only with
`ALLOW_ONCE` and an offered `sessionGrant`; it commits a session grant before
sending that value. Invalid replies leave the card pending, return a resolution
when supported and redeliver the card. `always` has no generic tool authority;
Google's Always choices are relayed unchanged and belong to its account.
`tool_denial` sends `DENY_ONCE` only if offered. Expiry, withdrawal and a turn
without a screen send no answer. A denied host tool read returns
`approval_denied`, except that while any label is hidden a thread, message or
draft read whose approval is denied answers `not_found`, as a missing target
does ([mcp.md](mcp.md)). Voice cannot grant; it can consume an existing
session grant.

`google_read_answered` is a server frame with `sessionId`, `turnId` and
`answer: GoogleReadAnswered`. The answer has `id`, `sessionId`, `turnId`, `at`
(epoch milliseconds), `operation`, `tool`, `choice: "ALLOW_ONCE"`,
`answeredBy: { kind: "grant", id } | { kind: "search" } | { kind: "write" }`,
`approval` (the bounded read payload) and, additive (#5343), an optional
`sourceToolUseId`: the id of the tool call whose read Google asked about, as
the read card's `sourceToolUseId` above names it. The host sets it from the
same per-call scope, so every answer of one call carries the same id: a
search's own thread reads carry the search's. It is absent when the runtime
named no causing call, and a value that is not a 1 to 256 character string
is dropped on parse rather than refusing the record. It is display
correlation only, and a client groups records by it alone: records that name
the same call may share one line, and records without it are never grouped.
An answer the display-only message-body route gave (#5278,
[the route](../http-api.md#gmail-message-body-internal-0460-4207)) names no turn and no call: its `turnId` is an id
the host minted for that request, which no turn has, and it carries no
`sourceToolUseId`. `write` (additive, #5517) answers
a read a Gmail write call makes for itself: in its re-preparation after its
card, a read that repeats one its first preparation had answered Allow once
(the same operation, tool and arguments, under the same credential), and,
after its dispatch, the read-back of the draft its own request created or
updated, under the credential the draft was written with. A client whose schema lacks `write` drops that record and draws no
line for it. Each automatic answer commits one session-owned
record before dispatch and emits it once live. A reload replays the same ids;
clients deduplicate by `answer.id`. These are selected answers, not Google
acceptance receipts. Additively since #5576, an answer whose request never
left carries `withheld: { reason }`: the request carrying it was refused at
its last check (routing, policy or authority changed while it waited), or
failed before it reached that check (the call was cancelled, or its token
failed). `reason` is the host's reason token (1–64 characters of `a`–`z`,
`0`–`9` and `_`), never Google's text. The host marks the record and emits it
again under its id, and a replay carries the mark; a client replaces the record
it holds for that id with the marked one and never lets an unmarked one replace
a marked one. A mark is only ever added. A client whose schema lacks `withheld`
drops the marked record. The answered line draws a withheld answer as such. They do not enter canonical dialogue or provider history.
Only the owner of the chat receives them. Deleting that chat scrubs them and
its item record; handoff, fork and import copy neither. The chat draws a
`google` read request as the read card (#5208; `GoogleReadApprovalCard`,
`packages/ui-kit/src/google/GoogleReadApprovalCard.tsx`), each answer as an
answered line (#5215; `GoogleReadAnsweredLine`,
`packages/ui-kit/src/google/GoogleReadAnsweredLine.tsx`) and the session's
live grants in the read-grant list (`GoogleReadGrantList`,
`packages/ui-kit/src/google/GoogleReadGrantList.tsx`), which
[the read-grant routes](http.md#google-read-grants-additive-4207) feed.


## Google training warning (additive, #5127)

Ruling 7 (Nov 30 Q7: warn and confirm per combination). Google's terms forbid
using the owner's mail for training, and the ban covers every recipient (U5).
A Gmail call runs only once the owner has confirmed that the turn's model
provider does not train on their data, for the policy's Google account. The
host checks this after the policy admitted the call and the account's
credential is available, before anything reaches Google. With no
confirmation, an interactive turn with a current owner raises a `google` card
whose `input` is `GoogleTrainingWarning`, while one of the owner's clients is
connected to show it:

```ts
{ request: "training",
  recipient: { kind: "model", backend: string, origin: string, billing: "subscription" | "api" | "unknown", vendor: string | null },
  account: string }
```

`recipient` is the identity of what the turn actually sends to (#5550), from
one report of the turn's host inference relay: the backend, the one exact
origin the relay forwards to, whatever the provider folders, and the billing
class of what it sends there (`subscription` for a login, `api` for a key),
which separates a subscription from an API key on the same origin. The class
is that of the credential the relay's requests carry after configured header
precedence (#5573), classified from each request's own credential resolution:
a configured header that replaces a login with a key is `api`, a login sent
only as a header is `subscription`, a credential that would send both has no
class, so its turn runs with no recipient and its Google calls are refused,
naming that credential, and pi's relays refuse a request whose
credential changed shape or class during the turn. No profile stands in for it: the owner's billing override, which only
prices runs, never changes it, and a resumed session that runs its saved model
is named by that model's origin and credential, whatever profile its turn
names. `unknown` is never named for a new warning; it remains valid only in
stored confirmations. A turn whose relay reported nothing has no recipient and
its Google calls are refused. A relay that reports a second, different origin
or billing class leaves the turn with no recipient for good: a warning still
open expires (`tool_resolution` `expired`, `expiryCause: "operation_cancelled"`,
where the client asked for resolutions), a Proceed on it records nothing, and
the call refuses `training_recipient_unknown`; a confirmation that was being
written when the recipient changed, or whose write or read-back failed, is
removed; when its removal fails, the host reads the row back, and the refusal
says it stays recorded only when the row is still there, and otherwise that
nothing was recorded (the row is gone) or that it may remain recorded (it
cannot be read back, or its write failed), for the recipient the card named
(#5573). `vendor` is the provider-policy name of a built-in
first-party origin (`anthropic`, `openai`, …), display only; it never takes
part in the identity (`googleTrainingRecipientKey`). `account` is the policy's
Google account as the mailbox parser normalizes it. Bounds are
`GOOGLE_TRAINING_LIMITS`. The card's `toolUseId` starts `google-training-`;
it carries the causing call's `sourceToolUseId` like a read card, is
`rememberable: false` and is never auto-allowed.

The same warning is raised before a turn's inference (#5547) when the chat
already holds Google results: a chat is marked with each Google account whose
results reached it, and before each model request the turn's relay sends
(a new turn, a resume, a retry, a handoff's destination, whose first turn
also carries its source's marks) the recipient needs a confirmation for each
of those accounts. Such a card names the account the chat's results came
from, which may differ from the policy's; its `toolName` is
`google_retained_history` and it has no `sourceToolUseId`, since no tool call
caused it. Proceed records the confirmation and the request goes on; Don't
send, and every turn that never asks, has the model request refused, so the
model receives nothing.

Only a current Google owner answers it. Proceed is a `tool_approval` whose
`updatedInput` is exactly `{ choice: "PROCEED" }` (`GOOGLE_TRAINING_ANSWER_SCHEMA`),
with no `forSession` and no `always`; Don't send is a `tool_denial`. Any other
reply, and any voice-attributed grant, leaves the card pending, returns a
resolution when supported and redelivers it. Proceed records the confirmation
(brain, recipient, account, the answering principal and the time) before the
call runs, and a record that cannot be read back sends nothing. Later calls of
the same recipient and account run without a card; a different backend,
origin, billing or account warns again. Concurrent calls of one combination
share one card. The owner lists and withdraws confirmations through
[the training-confirmation routes](http.md#google-training-confirmations-additive-5127);
a withdrawal applies to the next call. A voice provider, which never sees
this card, is confirmed only in Settings › Google, through the same routes
(#4218).

Voice never shows the warning and never grants it, and nor does a turn whose
authority lapsed or a turn with no owner's client connected: the card is not
parked for a reconnect, the call is refused and a later call asks again. The
card is first delivered only while one of the owner's clients is still
connected; otherwise it expires at delivery (`expiryCause:
"operation_cancelled"`) and the call refuses `training_unconfirmed`. Once
delivered it is an approval like any other (#5573): when the owner's last
client leaves it stays pending, it is redelivered when a client reconnects,
and it expires with the turn (`training_unconfirmed`). Any connected client of
the owner counts: no `client_hello` capability says whether a connection shows
cards. A
live conversation's task runs as typed work, so its warning shows on screen
and only an on-screen Proceed grants it. A voice
provider (`gpt-live`, `gemini-live`) is itself a recipient: a voice session
started in a chat whose native history holds a Google tool call carries none
of the text that may hold a result unless that provider is confirmed for the
policy's account. Its history then omits every assistant message from the
first Google call on, every task result of a turn from there on and every
earlier generated voice reply, keeps the owner's own messages and recognized
speech, and reports coverage `partial` with `source_unavailable`; its resync
carries no task results. A chat whose marks name a Google account (#5547)
holds Google results wherever its transcript shows them, a subagent's read
included, so its history omits every assistant message from the start, and
the provider must be confirmed for every account the marks name; the marks
and the confirmations are read where the history is projected, at the last
step before the provider opens (#5547 review F5), and again before every
send. A handoff's summary message is inherited text that may quote the
source's results, so it is withheld the same way (review F1); the saved
transcript is unchanged. Once the
conversation knows the chat holds Google results (its history did when an
epoch opened, one of its tasks called a Google tool, or the chat's marks name
an account, as after a typed turn's read while the session is open), every
task result it returns to an unconfirmed provider is the fixed notice
`GOOGLE_RESULT_WITHHELD` (`packages/ui-server/src/ws/conversation.ts`)
instead; the result stays in the chat. Only Settings › Google records a
voice provider's confirmation (#4218), for a verified connection to the
policy's account; until the owner gives one, voice receives no Google text in
a marked chat. Nothing here enters provider
history; the warning and its answer are host cards like Google's read
approvals.

## Google note card (additive, #5126)

Ruling 7 (Nov 30 Q12). A write that would put a mail from the chat into the
brain word for word, 40 or more normalised words in a row
([the note rule](mcp.md#the-note-rule-additive-5126)), raises a `google` card
whose `input` is `GoogleNoteBody`:

```ts
{
  request: "note_body",
  check: "copy" | "unverified",
  record?: "incomplete" | "full", // unverified only (additive, #5612)
  path: string | null,
  words: number,
  preview: { field: string; text: string }[],
  omitted: number,
}
```

`check` is `copy` for a write that repeats a mail from the chat, and
`unverified` for a write of 40 or more words in a chat whose record of its
mail is missing or damaged, which the host cannot check. On an `unverified`
card, `record` says why (#5612): `full` whenever the chat's record was full
when a result came and keeps no more, beside any other cause, `incomplete`
for any other cause; a card raised before the field existed has none, which a
client reads as `incomplete`. `path` is where the
write goes when it names a file (at most 1,024 characters, else null), and
`words` how many of its words repeat the mail or, unverified, how many words
it adds (at least `GOOGLE_NOTE_RUN_WORDS`). `preview` is the write itself, as
plain text, field by field as the tool names them (`content`, `new_string`,
`summary`, `tags`, `edits[0].new_string`, `files[1].content` and so on) and
in the order the rule checks them: 1 to 64 parts, field names of at most 256
characters, at most 32,768 characters in all. `omitted` counts the
characters the preview leaves out past that bound; zero when it is whole. A
client shows the preview as text, never as markup, and the owner reads what
they allow. It holds what the write would put into the brain, which may be
mail text already in the chat's transcript; it is a pending card's display
data, never provider history.

The card's `sourceToolUseId` names the call that would write: a backend's own
write, or, on the server application route, the tool call the backend names
in `applyBrain`'s second argument; a route call that names none gets an id of
its own. Its `toolName` is that call's. The card's `toolUseId` starts
`google-note-`; it is `rememberable: false` and never auto-allowed. It is
raised only on an interactive turn of the owner's while one of the owner's
clients is connected; voice, a lapsed turn and a turn with no owner's client
get the refusal instead, and are never asked. It is first delivered only while
one of the owner's clients is still connected and the owner still holds the
turn (#5612, the host-only `withdrawal` the training warning uses): otherwise
it expires at delivery (`expiryCause: "operation_cancelled"`) and the write
refuses as for a turn with no owner's client. Once delivered it is an approval
like any other (#5573): when the owner's last client leaves it stays pending,
it is redelivered when a client reconnects, and it expires with the turn.

Only a current Google owner answers it. Write it once is a `tool_approval`
whose `updatedInput` is exactly `{ choice: "WRITE_ONCE" }`
(`GOOGLE_NOTE_BODY_ANSWER_SCHEMA`), with no `forSession` and no `always`; Don't
write is a `tool_denial`. Any other reply, and any voice-attributed grant,
leaves the card pending, returns a resolution when supported and redelivers
it. Write it once lets that one call run with the input it was asked about:
asked again for the same call with that input, the host lets it go on without
a second card, and a different input for it is a different write, asked about
on its own. A later write asks again. Nothing here enters provider history:
the model sees only the call's result or its refusal.
