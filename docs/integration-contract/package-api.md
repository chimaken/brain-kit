# Integration contract — Package API and extensions

Authoritative component of the [integration contract](../integration-contract.md).
Its [shared scope and versioning policy](../integration-contract.md) apply to every section below.

## Explicitly typed `@schlessera/brain-ui-sdk/schemas` exports (breaking, 0.45.0, #5138)

- Every `*Schema` exported from `@schlessera/brain-ui-sdk/schemas` (protocol,
  safety, track and trust-rule schemas) is now explicitly annotated as
  `z.ZodType<T>` (where `T` is the schema's wire/protocol output type) instead
  of exporting the inferred Zod builder AST (`ZodObject`,
  `ZodDiscriminatedUnion`, `ZodEnum`, etc.).
- **Breaking change:** TypeScript consumers that reached into Zod builder
  internals on public `./schemas` exports (`.shape`, `.options`, `.extend`,
  `.omit`, `.pick`) no longer type-check. Validate against the public schema's
  `.parse()` / `.safeParse()` / `.refine()` methods instead, or import the
  corresponding TypeScript interface from `@schlessera/brain-ui-sdk/protocol`.
- Runtime validation semantics, strictness, defaults, refinements and error
  messages are unchanged, and `packages/ui-sdk/tests/schema-parity.test-d.ts`
  continues to enforce bidirectional structural parity between the backing
  definitions and `./protocol.ts`.
- `@schlessera/brain-ui-sdk/internal` adds three first-party sub-schemas
  (`activityBackendMcpInitSchema`, `hygieneReviewCountsSchema`,
  `turnFailureSchema`) for lockstep `@schlessera/brain-ui-server` callers; these
  are internal implementation sharing with no external compatibility promise.

## Stable, scoped network approvals (additive, 0.45.0, #4966, #3595, #4967)

- `@schlessera/brain-ui-sdk/protocol` (and `.` / `./client` re-exports) adds
  `APPROVAL_UPDATES_CAPABILITY`, `NETWORK_APPROVAL_SCOPES_CAPABILITY`,
  `NETWORK_GRANTS_CAPABILITY`, `NetworkApprovalScope`, `NetworkApprovalOffer`,
  `NetworkGrantView`, `SessionNetworkGrantsResponse`,
  `ToolResolutionExpiryCause`, `ServerNetworkGrants` (member of `ServerMessage`
  and `ConsumerServerMessage`), capability flag constants advertised in
  `ClientHello.capabilities` and `ServerHello.capabilities`, and optional fields
  on `ServerToolApprovalRequest`, `ClientToolApproval`, `ClientToolDenial` and
  `ServerToolResolution`.
- `@schlessera/brain-ui-sdk/schemas` exports `networkApprovalScopeSchema`,
  `networkApprovalOfferSchema`, `networkGrantViewSchema`,
  `sessionNetworkGrantsResponseSchema`, `serverNetworkGrantsSchema` and
  `toolResolutionExpiryCauseSchema`, and validates the additive fields on
  approval and capability frames.
- `@schlessera/brain-ui-sdk/client` advertises `approvalUpdates`,
  `networkApprovalScopes` and `networkGrants` in `client_hello` and accepts
  the extended `ClientToolApproval` / `ClientToolDenial` frames via
  `BrainUiClient.send`.
- `@schlessera/brain-ui-sdk/server` exports `NetworkCardController` (whose
  optional `signal` aborts orphaned waits), and adds optional `revision`,
  `origin`, `network` and `networkCard` on `PermissionRequest` and
  `networkScope` / `grantedByGrant` on `PermissionDecision`.
- `@schlessera/brain-ui-kit` exports presentational `NetworkApprovalCard`
  (`NetworkApprovalCardProps`, `NetworkApprovalState`,
  `NetworkApprovalScopeChoice`, `defaultNetworkOutcomeLabel`) and
  `ApprovalStack` (`ApprovalStackProps`).
- `@schlessera/brain-ui-react` adds `BrainApi.listNetworkGrants(sessionId)` and
  `BrainApi.revokeNetworkGrant(sessionId, grantId)`, extends approval state
  with in-place revision updates, arming-window protection, sending state,
  origin grouping and truthful expiry receipts. No existing export is removed
  or narrowed.

## Event-loop-free worker checks (internal #2416)

The SDK's `/internal` entry adds `probeWorkerHostAsync`,
`requireWorkerHostAsync`, `prepareWorkerSandboxAsync` and
`launchAgentWorkerAsync`. Each one drives the same steps as its existing
synchronous form: the same real-launcher probe, scratch git check and
bubblewrap setup waits, in the same order, with the same deadlines and
refusals. The difference is that it awaits each wait instead of blocking the
caller's event loop. `workerHostBoundary` gains `probeAsync`, which answers
through a replaced `probe`, so one test double still stands in for both.
The synchronous exports are unchanged.

Its `launchMaintenanceWorkerAsync` (#2790) likewise drives
`launchMaintenanceWorker`'s steps: a separate-UID helper worker's setup is
awaited instead of blocking. Everything before that first wait, the
maintenance admission included, still runs when it is called.

This is internal compatibility wiring under the internal-entry classification
below. It changes no ordinary package signature, CLI/MCP/HTTP envelope,
frontmatter meaning or credential authority, and requires a patch changeset.


Workspace inspection adds optional `legacyWorkspaceNote` preparation and
`WorkerNoteFacts.legacyWorkspaces` qualification facts for first-party read-only
handoffs (#4295). The historical note retains refused alias/scan-limit results;
it never fabricates a writable mount or grants authority. Asynchronous
preparation resolves this compatibility scan off the host event loop, within
its existing preparation, and ordinary callers explicitly default to inspection.
These are internal rendering facts, not provider input or a new extension seam.

## Native maintenance preparation (internal #2300 / #2343)

The SDK's `/internal` entry adds `prepareMaintenanceWorker` and
`prepareMaintenanceGitInput` for existing first-party asynchronous host owners.
They prepare one concrete retained-stage command and the existing frozen Git
adapter; they are not an extension point, arbitrary filesystem reader/writer,
wire input or supported package API. Synchronous callers cannot substitute a
stale plan for asynchronous metadata acquisition on a protected stage.

The internal `runMaintenanceWorker` accepts a synchronous host callback after
preparation and immediately before launching the requested command. Storage
uses it to revalidate current authority and record entry into the operation.
Preparation failure or revoked authority cannot be reported as command entry;
the callback is not passed to the first-party preparation commands.

This is internal compatibility wiring under the internal-entry classification
below. It changes no ordinary package signature, CLI/MCP/HTTP envelope,
frontmatter meaning or credential authority, and requires a patch changeset
rather than an additive public-contract feature.

## Tool execution evidence (internal #2834)

The optional internal `StartTurnRequest.startupTiming` observer (#4285/#4286)
offers `start(name)` (returns an end callback), `worker(name, durationMs)`,
`missing(name)` and `received()`. Both first-party backends use the host-owned
lifecycle timer, including startup before the first bridge frame. The observer
is stripped from Pi's serialized init environment. It supplies no authority,
never reaches provider inputs, and is optional for older hosts. The internal
inference relay's optional `received(path)` notification runs after method and
route checks, before admission/body reading; its exception is ignored.
See [Host turn lifecycle](wire.md#host-turn-lifecycle-additive) for the persisted
fields, clocks and missing-evidence semantics. New phases are persisted in
`openSubPhases`; the legacy `subPhases` enum remains unchanged for older SDKs.

The experimental toolkit helper `safeStartupTiming(observer)` preserves an
optional observer's arguments and method receivers while suppressing exceptions
from every method and returned step completion, including rejected promises
and thenables. Diagnostic promises are consumed without awaiting them, so a
pending sink cannot hold up observed work. Relay receipt and request-event
diagnostics have the same boundary. Both first-party backends use
it so unavailable diagnostics cannot refuse work or escape a worker's cleanup
ownership. An initialization response observed before the deferred worker
launch cannot start a later `runtime_to_sdk_init` interval; that stage is
recorded as missing instead.

`StartTurnRequest` adds optional `@internal toolExecution(toolUseId, path)`, a
server-only callback a backend calls before a call's `tool_result` with where
that call actually ran: `host_bridge` (its body ran in the host's handler for
its tool), `worker_read` or `worker_write` (a first-party file tool read or
wrote in a worker that loaded no extension code). It is never serialized into a
worker and is not a client, model or permission input. The pi backend reports
it from its own record of each call's RPCs, and only for a worker that loads no
extensions; the Claude backend does not report it. The UI server uses it to
skip the journal observation after a proven read
([governed-writable-workers](../decisions/governed-writable-workers.md#per-result-observation-schedule--2026-10-25-2834)).
A backend that never calls it, and every call it reports nothing for, keeps
the observation after each result. This is first-party implementation sharing
under the internal-entry classification below and requires a patch changeset.

## Workspace paths in turn observation facts (additive, 0.45.0, #3793)

The `onObservation` observer of `createTurnJournal`'s journal, tagged
`@internal` but recorded in `api-report/` because the journal's type is
inferred, receives one more fact: `workspacePaths`, how many of the
observation's `changedPaths` lie below `workspaces/` by path containment.
`changedPaths` still counts every changed path. The host scope monitor caps
`files_changed` at `changedPaths - workspacePaths`; `turn_bytes`, the
free-space floor and the scope summary's `changedPaths` are unchanged. No wire,
HTTP or policy shape changes.

## Managed GitHub acquisition wire (internal #3613)

The internal turn proxy has a first-party `managedReference(target,
signal)` operation for fixed GitHub HTTPS acquisition and a `remainingBytes()`
counter. It retains ordinary G6 recipient narrowing, final admission fences
and byte accounting; it cannot grant a contacted-host allowance. No worker
header selects it. Network approval destinations carry `protocol` and the
host-owned `managedReference` identity; pending approvals never coalesce a
managed HTTPS acquisition with an opaque CONNECT to the same authority.
CONNECT accepts explicit bracketed IPv6 authorities as well as canonical DNS
and IPv4 hosts. `canonicalEgressHost` supplies one lowercase DNS or canonical bare
IP comparison identity for host checks, cards and receipts. Resolution/dialing
preserves the requested URL hostname, including a DNS root dot; destination
policy resolves that exact hostname before pinning a checked IP. Settings selectors
retain URL brackets for IPv6; the trust matcher adapts that schema boundary.
Absent approvals never request an approval revision. Unchanged safety reads,
approval markers and taint/projection reads use local-write, external SQLite
change and pending/loss counters; changed evidence revalidates the scoped
marker, including the exact own-occurrence exception.
Every upstream write/end and tunnel chunk uses the same current authority,
recipient, source-trust, approval-freshness and byte-budget fence.
Live trust reads and durable refresh share one policy observation state machine.
Stable invalid or unreadable policy retains last-valid rules/hash with an error;
a changed-file or ancestry verification mismatch fences. Unchanged-file chunk
fences compare ancestry/file metadata generations without reading policy bytes
or querying SQLite. Refresh rechecks the generation after its durable write.
The internal entry also exports the existing
`egressAddressRefusal` validator so the fixed acquisition wire validates every
DNS address before connecting to a checked IP. These are implementation
sharing, with no supported public transport extension seam (#3613).

Production GitHub source requests use that wire through the actual admitted
turn's proxy, including cached-source revalidation and source acquisition for
managed worktrees. They do not join another turn's operation or use another
turn's allowance. A request without that host context refuses. The operation
ceiling is 64 MiB, further bounded by the remaining turn allowance; the finite
wire deadline and ordinary G6 recipient rules remain. Bind preparation happens
before the proxy exists, so expired GitHub source is withheld without network
until an explicit turn request validates it. Other legacy repository transports
remain unqualified for repository trust.

The same internal access service provides owner-only repository metadata
lookup without a Git revision, acquisition, agent turn or Git channel. It
reuses the anonymous-first and live private-grant/API-recipient checks above;
owner namespace lookup remains anonymous-only. Both operations snapshot the
principal, target, cancellation and operation-authority callback before waits,
recheck them after waits including shutdown, and return fresh fixed-endpoint
identity data. Repository lookup also retains a synchronous `assertAuthority()`
callback over that exact lookup's selected grant/credential and operation; it
allows the publisher to recheck after later waits without selecting replacement
authority. This callback is not metadata refresh or approval evidence. They return no credential, relay capability, approved-owner
boundary or source-trust flag. The Settings publisher still supplies its
independent password-mode human authority and must revalidate identity before
publishing. A lookup at review time is not permanent identity approval.

Migration 089 records a retained source acquisition's host-issued identity,
brain/principal/turn, stable repository and owner identities, resolved ref,
commit/tree, sealed native root ID/UUID/creation generation, selected grant and
charged wire bytes. Publication commits these facts with the source catalog;
restart refuses contradictory root identities. They describe acquisition,
never actual model-content reads or an independently approved owner boundary.
File-tool reads under the reference/worktree worker roots continue to produce
ordinary workspace restriction signals. No repository trust capability is
enabled. Tool names, descriptions, input/result schemas and provider history
are unchanged; actual model-delivery-bound immutable blob/range/digest evidence
remains required.

The internal reference transport now has an optional `readBlob` operation
for a host-selected sealed acquisition root, exact commit and tree, literal
Git path, byte offset and maximum range. Its caller must attest the root and
recheck live turn/principal/grant authority after waits. It reads regular Git
blobs (`100644` or `100755`) from the immutable object database, checks the
complete object's Git hash and returns exact bytes, blob ID/mode, tree,
total byte size, offset, returned length and the range's SHA-256 digest.
The full blob is bounded to 4194304 bytes; a returned range is at most 65536
bytes. An offset at EOF returns the empty range; an offset beyond EOF refuses.
Symlinks, gitlinks, directories, traversal, malformed UTF-8 paths, a different
tree, corrupt objects and malformed byte evidence refuse. The fixed worker
has neither credentials nor network, and cancellation withholds a late result.
This primitive is host-only and creates no model-delivery receipt, new agent
tool, repository trust capability or backend read-equivalence claim.

## Prepared ordinary inference transport (internal #1665)

The existing `WorkerSandbox` input adds optional `@internal egress`, a concrete host-created
turn proxy from the SDK's internal `startEgressProxy`. It is trusted host data,
not a wire field, backend extension callback or destination permission. The
ordinary Claude turn runner consumes an explicitly supplied proxy for its
stored-login and API-billed profiles; the autonomous path retains its existing
selection. An API-billed profile's own key is injected by the relay and its
worker holds a placeholder. The pi backend consumes it as well: its relay
resolves pi's native credential on the host for each dispatch, refuses a
command-sourced or unqualified credential before launch, and sends a
credential only to its provider's built-in origins or to the exact origins
the server's `BRAIN_UI_PI_CREDENTIAL_ORIGINS` (`provider=origin[,origin];...`)
lists for that provider. Existing callers omitting it keep their current behavior.

The prepared first-party composition uses the native worker's placeholder
credential and host-held OAuth resolution on each actual dispatch. Native
initialization, subscription/settings checks and actual model/session behavior
remain in the ordinary SDK path. Mutable native project/managed settings are
observed before a prompt; a retained immutable startup view instead requires
its existing manager acquisition and matching kernel checkpoint identity.
Cleanup attempts every owned resource and reports any failure.

This member is first-party implementation sharing, with the internal-entry
classification below; it does not add a supported public proxy extension API.

## CLI provider relay (internal #1673)

`@schlessera/brain-ui-sdk/internal` adds `startProviderRelay`,
`parseCliProviderOrigins`, `relayedProviderKeys`, `providerUsage`,
`hostProviderCredential` and their types, and the turn proxy gains `relayed()`
beside `inference()`. They are first-party implementation sharing with no
compatibility promise. The server starts one relay per governed or strict turn
that has a turn proxy, and one per credentialed maintenance run where the host
has managed native storage. A relay sends a key only to that key's built-in
first-party origin (`GEMINI_API_KEY` to `https://generativelanguage.googleapis.com`,
`ANTHROPIC_API_KEY` to `https://api.anthropic.com`, `OPENAI_API_KEY` to
`https://api.openai.com`, `TYPESAFE_API_KEY` to `https://api.typesafe.ai`
since #3792) or to an exact origin the server's
`BRAIN_UI_CLI_PROVIDER_ORIGINS` (`KEY=origin[,origin];...`) lists for that key.
A custom endpoint or a custom key variable is refused unless listed. The
public protocol adds the `TurnBudgetCoverage` type ([wire](wire.md#completed-inference-usage-and-budgets-additive-1669)).
The server supplies it automatically for governed and strict Claude turns,
and the internal `WorkerNoteFacts` gains optional `egress`. A backend sets it
only when it actually routed the worker through that proxy, so the
capabilities note never claims recorded egress for an unrouted worker.
Custom-origin selection and Pi integration are separate from this input. Host-owned exact-origin authorization per
credential remains mandatory for custom OAuth recipients. This input neither
sanitizes arbitrary unrelated provider/command credentials nor completes the
credential capability and maintenance cutover in #1666.

## Inference recipient origin (additive, #2695)

`AgentBackend` adds optional `inferenceOrigin(req: { profileId?: string;
sessionId?: string }): Promise<string | undefined>`. It returns the exact origin
(`scheme://host[:port]`) that an ordinary turn on that profile, or resuming
that session, sends inference to through the host inference relay. The server
calls it in the trusted host before admission and names the turn's provider
policy recipient from it: a built-in vendor origin, or one listed in the
server's `BRAIN_UI_PROVIDER_RECIPIENT_ORIGINS` (`name=origin[,origin];...`).
A backend that omits it, returns `undefined` or does not run the relay has no
proven recipient, so every provider folder stays masked for its turns.

The internal `WorkerSandbox` gains optional `@internal inferenceRecipient`
(`{ name, origin }`), and `providerMasks.index` becomes optional: absent
exactly when `providerMasks.folders` is empty, for a turn whose recipient
is allowed every provider folder. A backend that receives `inferenceRecipient`
passes its origin to `startInferenceRelay` as the new internal
`recipientOrigin` option. The relay then refuses to start toward any other
origin, and a turn without a relay refuses to start. The first-party
Claude and pi backends implement all three.

`StartTurnRequest` gains optional `@internal inferenceRelayOrigin(origin:
string, billing: BillingMode | null): void` (#5550; `null` since #5573). The server supplies it only for
a turn whose relay egress it prepared; a backend calls it once its host
inference relay has started, before any model request, with the one exact
origin that relay forwards to, whatever the provider folders, and the billing
class of what it sends there (`subscription` for a login, `api` for a key):
the credential its requests carry after configured header precedence,
classified from the credential resolution itself (#5573), never from a
profile the turn does not run nor a credential type observed apart from that
resolution: a resumed pi session reports its saved model. A credential with
no class, such as one that would send a login and a key together, is
reported as `null`: the turn runs, and the server names no Google training
recipient for it, so its Google calls are refused, naming that credential as
the cause. Pi's relays classify every request the same way and refuse one
whose credential changed shape or class during the turn; a Claude relay reads
the profile's credential once, so its requests keep the reported class. The
server names the turn's Google training recipient from that report alone: a
turn that never reports sends no Google result to its model, and a second
report that differs leaves it with none for good, withdrawing an open
training warning and refusing calls already admitted. It is never serialized
into a worker. The first-party Claude and pi backends report it; pi's web
model access (`piWebModelAccess`) is bound to the same origin and credential
class, and refuses a web-model call that would reach another.

`PermissionRequest` gains optional `@internal withdrawal: { signal, deliverable?() }`
(#5550), host-only and never sent to a client: aborting `signal` expires an
open card (`operation_cancelled`), and a card whose `deliverable()` is false
when it would first be delivered expires at once instead of waiting for a
reconnect. A card already delivered stays pending across a disconnect and is
redelivered on reconnect, as every approval is (#5573). The training warning
uses it, aborting only when the turn's recipient changes; the Google note card
uses it too (#5612), deliverable only while the owner holds the turn and one of
their clients is connected, and never aborted.

The server's `BackendRegistry` gains optional `runProfile(backendId,
profileId)`: the profile a turn runs (the pinned one, or with none the
backend's own first roster entry, which the preferred default never reorders).
A turn whose pin was dropped names that profile to its backend.

It also gains optional `profileBilling(profileId)` (#5574): the billing a run
on that profile starts with, the owner's override (`overridden`) or else the
class the profile's backend gives it, both from one read of the overrides, so
an overridden run's class is always the override it records. A turn is priced
by the class its inference relay reports (`inferenceRelayOrigin`), not by the
class of the profile it names, unless the owner overrides that profile's
billing; a credential with no class leaves the run unclassified, and a turn
whose relay never reports keeps its profile's class.

<a id="consumer-frames-without-pong-breaking-3389"></a>

## Consumer frames without `pong` (breaking before 1.0, #3389)

`@schlessera/brain-ui-sdk/protocol` (and the root and `./client` entries that
re-export it) exports `ConsumerServerMessage`, defined as
`Exclude<ServerMessage, ServerPong>`: the frames `BrainUiClient` hands its
consumer. `ServerFrameHandlers` is keyed on `ConsumerServerMessage["type"]`
and its `onAny` takes a `ConsumerServerMessage`. Before, both were keyed on
`ServerMessage`, so a consumer could register a `pong` handler that the client
never called, because it answers its own probes and returns first. That
handler is now a type error; delete it. Code typed against `ServerMessage`
still accepts every frame the client delivers.

`ServerMessage`, `ServerPong`, `serverPongSchema` and `parseServerMessage` are
unchanged, as is the [liveness exchange](wire.md#interactive-answer-receipts-breaking-910) on the wire.

In `@schlessera/brain-ui-react`, `root.connection.conversation` gains
`receive(frame)` for the frames the conversation client owns:
`dialogue_history`, `tool_resolution`, `conversation_opened`,
`conversation_closed`, `conversation_event`, `conversation_work`,
`conversation_output` and `conversation_permission`. The server-frame handler
map routes them there, and `frame()`, which still sees every inbound frame
first, now returns them unchanged instead of consuming them. `frame()` takes
and returns a `ConsumerServerMessage`. `root.connection.handleServerMessage`
still takes a `ServerMessage` and ignores a `pong` fed to it. The client's
`permissions` likewise gains `resolution(frame)` for `tool_resolution`, which
`permissions.frame()` no longer reads. What voice does with each frame is
unchanged.

<a id="reading-a-chat-deletions-outcome-additive-3455"></a>

## Reading a chat deletion's outcome (additive, #3455)

`@schlessera/brain-ui-sdk/protocol` (and the root and `./client` entries that
re-export it) exports `ChatDeletionNotAdmitted`, the 404 body of
`GET /api/chat-deletions/:operationId` when nothing is retired under that
operation for the caller. In `@schlessera/brain-ui-server`, the chat deletion
service gains `read(operationId, principalId)`, which returns the caller's
current receipt or null and never admits or cleans up. Semantics are in the
[HTTP](../http-api.md#explicit-chat-deletion-additive-3230) component.

<a id="explicit-chat-deletion-additive-3230"></a>

## Explicit chat deletion (additive, #3230)

`@schlessera/brain-ui-sdk/protocol` (and the root and `./client` entries that re-export it) exports `CHAT_DELETION_CAPABILITY`
(`"chatDeletion"`), `ChatDeletionRequest`, `ChatDeletionReceipt`,
`ChatDeletionStore`, `ChatDeletionOutcome`, `ChatDeletionRetained`,
`ChatDeletionRefusal` and `ServerChatRetired`, now a member of `ServerMessage`.
`DraftErrorCode` and `DraftErrorResponse` gain `DRAFT_CHAT_RETIRED`.
`@schlessera/brain-ui-sdk/schemas` exports `serverChatRetiredSchema`, and
`parseServerMessage` accepts the frame. A client that switches exhaustively over
`ServerMessage["type"]` needs a case for `chat_retired`; the host sends it only to
connections that declared the capability. In `@schlessera/brain-ui-server`, `WsHost`
gains optional `chatDeletion` and the session catalog optional `cleanChatStore` and
`unfinishedChatRetirements`, host wiring reachable from its exports. Semantics are in the
[HTTP](../http-api.md#explicit-chat-deletion-additive-3230) and
[wire](wire.md#explicit-chat-deletion-additive-3230) components.

<a id="typed-chat-owner-bindings-additive-3337"></a>

## Typed chat owner bindings (additive, #3337)

In `@schlessera/brain-ui-server`, the session catalog's `persistSessionStub`
takes an optional fifth argument, `ownerPrincipalId`. The bridge passes it only
when an authenticated typed request created the session. The catalog records it
as the chat's content-free owner binding only if that call creates the
session's row. A custom catalog that ignores the argument keeps today's
behaviour, so typed-only chats stay undeletable. Semantics are in the
[HTTP](../http-api.md#explicit-chat-deletion-additive-3230) component.

<a id="per-session-output-speed-additive-4310"></a>

## Per-session output speed (additive, #4310)

`@schlessera/brain-ui-sdk/protocol` exports `OutputSpeed` (`"standard" |
"fast"`), `OUTPUT_SPEEDS` and `isOutputSpeed`. `StartTurnRequest` adds optional
`outputSpeed`: the session's fixed speed, which the host stores when the
session starts and passes unchanged on every turn of it, resumes included;
absent is a session that predates the choice. `BackendCapabilities` adds
optional `fastOutput?: boolean`. A host refuses a fast session for a backend
without it before the backend starts. `@schlessera/brain-ui-sdk/server`
exports `FastOutputUnavailableError`, a `BackendRequestError` with
`errorClass: "fast_output_unavailable"` and a named `reason`, which a backend
throws instead of running a fast session at another speed. The Claude backend
advertises the capability: it serves fast output only through a first-party
upstream, pins the speed as a flag setting, and refuses before prompt release
unless the runtime reports fast output on. A direct fast turn also runs under
the runtime's own first-party provider policy (`managedSettings.allowedProviders`)
and is admitted only when the runtime reports that policy in force; a relayed
turn's route is qualified by the relay. The pi backend refuses fast
sessions.

## Native history removal (additive, #3229)

`BackendCapabilities` adds optional `historyRemoval?: boolean`, and
`AgentBackend` adds optional `removeSessionHistory?(req:
SessionHistoryRemovalRequest): Promise<SessionHistoryRemovalResult>`, exported
from `@schlessera/brain-ui-sdk/server` with
`SessionHistoryRemovalRequest` (`{ operationId: string; sessionId: string;
signal?: AbortSignal }`), `SessionHistoryRemovalResult` (`{ outcome }`) and
`SessionHistoryRemovalOutcome` (`"removed" | "partial" | "unknown"`).
Removal is supported only when the capability is `true` and the method exists;
the conformance suite in `@schlessera/brain-ui-sdk/testing` checks that they
agree. A host refuses deletion of a chat on any other backend before it
retires anything; older backends remain valid and simply do not support it.

A host calls it only for a chat its owner explicitly retired, under that
retirement's operation identity, as the
[deletion policy](../decisions/chat-history-deletion.md) allows. Before its first
await the backend fences the session durably and permanently: `listSessions`
omits it, `getHistory` returns `[]`, and resume, follow-up, archive and
restore refuse it, after a restart too. It then waits for the session's running
turns and readers to drain and removes every native artifact it owns: live,
archived, staged and conflict copies, subordinate and branch files, display and
prompt metadata and file observations. Only names derived from the validated
session identity are touched; a link, hard-linked file, redirected root or
artifact whose own header names another session is left in place.

The outcome is content-free and maps onto the host's per-store ledger:
`removed` only when every owned artifact is confirmed absent and the installed
runtime no longer lists the session; `partial` while owned content may remain,
including when `signal` aborts the caller's wait first (the removal keeps its
single owner and finishes after a genuine drain); `unknown` when an unexpected
failure left the state unconfirmed. Every outcome but `removed` is retried under
the same operation. A second operation for the same session, an invalid
identity or a redirected tombstone root rejects with `BackendRequestError`.
Previously sent provider bytes are never rewritten, and provider-held copies
are outside it. The first-party Claude and Pi backends implement it.

## Inbox provenance (additive, #2741)

The intake `createInboxIntake` returns adds `person(input, key, principal)`:
queue intake for a person's arrival through an authenticated route, outside
any turn. It records that provenance with a digest of the staged bytes, so a
provider-masked autonomous turn may admit the thread; `share(...)` records the
same, and `cli(...)` records none. `InboxBridgeContext` adds optional
`qualifyOrigin(): void`, run in each `inbox_list` and `inbox_get` transaction
before any payload is built; it throws to refuse the read. The server's
autonomous turns pass one that revalidates their origin thread's admission.

**Disclosure coverage badge (additive, #1846).** The kit's `DisclosureProps`
adds optional `badge?: { icon: IconName; label: string }`. Its compact neutral
glyph and accessible label remain outside the truncating summary label, before
the chevron. Existing controlled, seeded and uncontrolled behavior is unchanged.

<a id="hygiene-card-caller-copy-additive-0440-2837"></a>

**Hygiene card caller copy (additive, 0.44.0, #2837).** `HygieneCardProps`
adds optional `stateText?: Partial<Record<state, string>>` and
`busyLabel?: string`. A named state's text replaces its file default, the
`fixed` entry included; `busyLabel` replaces the applying label of the commit
control. Both are plain inert text, wrapped anywhere and never parsed. An
omitted prop or state keeps every existing file default, meaning, state
machine, focus and announcement. The kit has no finding-kind prop: callers
choose the copy from the action and outcome they hold.

## Composer file attachments (additive, 0.45.0, #3153)

`@schlessera/brain-ui-sdk/protocol` exports the composer-file constants and
types and `@schlessera/brain-ui-sdk/schemas` the `attachmentFileSchema` and
`attachmentLimitsSchema` validators listed in
[the wire component](wire.md#composer-file-attachments-additive-0450-3153).
`SessionDraftLimits`, `DraftSummary`, `Draft`, `DraftSaveRequest`,
`ChatImageAttachment`, `ClientChatMessage`, `ServerHello` and
`SessionHistoryMessage` gain optional fields only; `DraftErrorResponse`'s
`DRAFT_TOO_LARGE` `bound` gains `draftFiles` and `draftCount`. The
environment input `BRAIN_UI_ATTACHMENT_POOL_BYTES` sets the host attachment
pool (default 1,073,741,824 bytes). The governed worker profile mounts
`.brain-ui/attachments/` read-only (`HOST_READ_ONLY_AREAS` in the SDK's
internal worker protection). It is not a protected path: no policy names it
and nothing is quarantined when the host writes it.

In `@schlessera/brain-ui-server`, `ServerConfig` gains `attachmentPoolBytes`
and `SessionCatalog.recordMessageSource`'s optional effort argument gains
`attachmentFiles?: MessageAttachment[]` (an `AttachmentFile` with an optional
`inline` flag), which the host records so replay can reproduce the block.

## Outgoing snapshot bubbles (additive, 0.45.0, #3155)

`BrainUiConnection.drafts` (the `connection` of a `createBrainUiRoot` root)
gains two methods beside `resend`, `check` and `edit`:

- `resendSnapshot(requestId)`: Send again for a send that an outgoing
  snapshot carries and no answer settled. A new request replaces it, and the
  old snapshot is returned and left out as its successor is created. It
  returns false when that send is not unconfirmed.
- `sendPaused(draftId, snapshotId)`: Send for a held snapshot restored after a
  reload, which never sends without this call.

`check(requestId)` also accepts a snapshot's send. A recovery envelope with no
accepted work (`revision` 0) returns that snapshot unsent. `UnconfirmedSends`
skips sends that a snapshot carries, because their bubble stands for them.
The kit's `StatusIndicatorProps.announce` is described with
[the indicator](#ui-kit-compact-operation-status-additive-3281). No other
export changes.

## Composer draft indicator (additive, 0.45.0, #3155)

`ComposerProps` in `@schlessera/brain-ui-kit` gains optional
`status?: ReactNode`. It is a compact status placed beside the attach trigger,
in the order attach · status · field · mic · send/stop. The kit places it in a
44px box that takes a 28px place in the row, so the field keeps its height,
and draws nothing for it on a `plain` surface. Omitted, the row is unchanged.
`@schlessera/brain-ui-react`'s composer passes its draft indicator, a
`StatusIndicator`, there. The indicator replaces the save line that was under
the field
([the D52 amendment](../decisions/design-kit/sessions-and-drafts.md)).
The save line itself was removed once nothing drew it (#4679).

`BrainUiConnection.drafts` gains `checkSave(draftId)`. It is Check again for a
draft save whose answer was lost: one `GET /api/drafts/:draftId`, never a save.
It resolves to one of these:

- `saved`: the host's revision is the one that save would have made, with the
  same text, images, original bindings and snapshot list. The draft takes it
  as acknowledged.
- `not_saved`: the host still holds the revision before the save.
- `changed`: the host holds something else.
- `unreachable`
- `none`: no save of that draft is unanswered.

No route, wire frame or other export changes. `api-report/` records the added
prop.

## Reading composer attachments (additive, 0.45.0, #3154)

`@schlessera/brain-ui-sdk/tool-contracts` (and `/server`, which re-exports it)
gains `READ_ATTACHMENT_TOOL_NAME`, `READ_ATTACHMENT_INPUT_SCHEMA`,
`READ_ATTACHMENT_DESCRIPTION`, `READ_ATTACHMENT_CONTRACT`,
`ATTACHMENT_READ_MAX_PAGES` (20), `ATTACHMENT_READ_MAX_CALL_BYTES` (65,536),
`ATTACHMENT_READ_MAX_TURN_BYTES` (262,144), `ATTACHMENT_READ_OUTCOMES` and the
types `ReadAttachmentInput`, `AttachmentReadResult`, `AttachmentReadOutcome`
and `AttachmentReadFailure`, as [the MCP component](mcp.md#read_attachment-additive-0450-3154)
describes. `@schlessera/brain-ui-sdk/server` gains the experimental backend
toolkit helpers `handleReadAttachment(input, bridge)` and
`formatAttachmentRead(result, nonce?)`, and `BackendBridge` the optional
`readAttachment(input)`. No existing export changes.

## Host-owned web tools (additive, 0.45.0, #3685)

`@schlessera/brain-ui-sdk/tool-contracts` (and `/server`, which re-exports it)
gains `WEB_TOOL_NAMES`, `WEB_TOOL_NAME_LIST`, `isWebToolName`,
`WEB_TOOL_PROVIDERS`, `WEB_TOOL_LIMITS`, `WEB_TOOL_ERROR_CODES`, the four input
schemas `WEB_SEARCH_INPUT_SCHEMA`, `FETCH_CONTENT_INPUT_SCHEMA`,
`GET_SEARCH_CONTENT_INPUT_SCHEMA` and `SOURCE_CHECK_INPUT_SCHEMA`,
`WEB_TOOL_CONTRACTS`, `parseWebToolInput(name, input)`,
`webToolProviders(input)` and the types `WebToolName`, `WebToolProvider`,
`WebToolErrorCode`, `WebToolEnvelope`, `WebToolParse`, `WebToolCall`,
`WebToolInput` and each tool's input type, as
[the MCP component](mcp.md#host-owned-web-tools-additive-0450-3685) describes.
`@schlessera/brain-ui-sdk/server` gains the experimental backend toolkit
helper `handleWebTool(name, input, bridge, toolCallId)`, and `BackendBridge`
the optional `webAccess(call)`. No existing export changes.

Since #3688 `WebToolCall` has an optional `model: WebModelAccess`, the turn's
admitted model as its backend lends it on the host, and `handleWebTool` takes
it as an optional fifth argument, `model`. `WebModelAccess` is
`{ provider, model, open(egress, signal?) }`; `open` starts a host relay for
exactly that model into a web executor's egress route (`WebModelEgress`:
`{ dir, inference, remainingBytes? }`) and resolves to `{ grant, stop() }`. `WebModelGrant`
(`{ provider, model, credential: "api_key" | "oauth", basePath, socket }`) is
everything the executor is told, and never holds a credential. A backend that
does not set `model` behaves as before.

## UI-kit image editors and markup (additive, 0.45.0, #3983)

`@schlessera/brain-ui-kit` exports the shared image-editor shell and the
markup editor's parts. `request_image_markup` integration (#3975) consumes
them; no tool, wire or mask contract changes here.

- `ImageEditorFrame`: the fullscreen dark editor shell. Props `open`, `title`,
  optional `subtitle` (plain text), `subtitlePrefix` and `subtitleMode`
  (`"truncate"`, one line, or `"expand"`, two lines that expand with
  `aria-expanded`), `closeLabel`, `onClose(reason)`, `error`, `toolbar`,
  `children` (the stage), `initialFocus`, `stageRef`, `stagePadding` and
  `data-*`. The mask editor in `@schlessera/brain-ui-react` now renders inside
  it with unchanged visible behaviour.
- `MarkupEditor`: the composed editor. Props `open`, `src`, `imagePath`,
  optional `instruction`, `size` (the source's displayed `{ width, height }`
  after EXIF orientation, which the layer is exported at), `maxBytes`
  (default `MARKUP_MAX_BYTES`, 52,428,800), `onSubmit(layer)`, `onDismiss()`,
  and `initialMarks`, `initialView`, `initialTool`, `exportLayer` and `layout`
  for stories and tests. "Send markup" needs a committed mark; dismissal with
  marks asks first; an encoded layer over `maxBytes` keeps the editor open
  with `overCapMessage`. `MARKUP_EDITOR_TITLE` and `MARKUP_CLOSED` ("The user
  closed the markup editor") are the strings the integration matches.
- Parts: `MarkupCanvas` (controlled marks, own zoom/pan, `onCommit`,
  `onNoteRequest`, `noteField`, `focusTarget`), `MarkupToolbar` (with
  `MARKUP_TOOLS` and `MARKUP_EMPTY_HINT`), `MarkupNoteField`,
  `MarkupResultCard` (`imagePath`, `markupPath`, `width`, `height`, `bytes`,
  `marks`, `notes`, optional `markupSrc` and `matchesSource`; with
  `markupReceiptRows`, `MARKUP_NOT_RENDERED`, `MARKUP_RECEIPT_NOTES`) and
  `MarkupFallback` (`imagePath?`, `reason`).
- The model: types `Mark` (`PenMark`, `ArrowMark`, `EllipseMark`, `TextMark`,
  all in image coordinates), `MarkupTool`, `MarkupColor`, `MarkupWidth`,
  `MarkupPoint`, `MarkupSize`, `MarkupCounts` and `MarkupExport`
  (`{ png, bytes, width, height, counts, notes }`); constants
  `MARKUP_COLORS`, `MARKUP_WIDTHS`, `MARKUP_MAX_BYTES`, `MARKUP_MAX_ZOOM`,
  `MARKUP_NOTE_MAX` and `MARKUP_SECOND_TOUCH_MS`; and `exportMarkupPng(marks,
  size)`, `countMarks`, `markupNotes`, `describeCounts`, `markupSummary`,
  `markupBytesLabel` and `overCapMessage`. `counts` uses the result keys
  `pen`, `arrow`, `ellipse` and `text`.

The semantic `IconName` gains `pen`, `arrow`, `ellipse`, `text`, `undo`,
`redo`, `erase`, `zoom-in`, `zoom-out` and `fit` for the markup toolbar and
zoom controls. No existing key, glyph or component changes. This ships in a
minor.

## UI-kit GitHub components and untrusted text (additive, 0.45.0, #3800)

`@schlessera/brain-ui-kit` exports the presentational GitHub components and a
safe renderer for text written outside Brain. They take props and callbacks
only: no client, fetch or store, and they never build a URL. #3795 binds the
GitHub tool payloads to them; no tool, wire or payload contract changes here.

- `UntrustedText` (`text`, `source`, optional `sourcePhrase`, `author`,
  `frame` `"box" | "rule" | "none"`, `caption`, `lines`, `linesNarrow`,
  `expandLabel`, `maxChars`, `truncated`, `truncatedNote`) renders a safe
  markdown subset. HTML and images stay text; an `https:` link is a button
  that opens a full-address interstitial, and only its Open action navigates
  (new tab, `noopener noreferrer nofollow`). `registrableDomain(host)` returns
  the public-suffix registrable domain it names.
- Components: `GitHubPullRequest`, `GitHubIssue` (with `posting`
  `"preview" | "posted"`), `GitHubWriteNotice` (`outcome`
  `"declined" | "changed" | "unknown"`), `GitHubThread` (`GitHubThreadItem`),
  `GitHubComment`, `GitHubReview` (`GitHubReviewState`), `GitHubCommitRow`,
  `GitHubMergeEvent`, `GitHubResultList` (`GitHubResult`),
  `GitHubDetailSection` (`GitHubDetailState`: `"idle" | "loading" | "loaded" |
  "empty" | "error" | "rate-limited" | "no-credential" | "gone"`),
  `GitHubStateChip` (`GitHubState`), `GitHubRef`, `GitHubIdentity` and
  `GitHubParticipants`, each with its `…Props` type, plus `GitHubPerson`.
- `githubHref(raw)` returns a direct link's address only for `https:` on host
  exactly `github.com` with no userinfo or port, else `null`; every direct
  `GitHub ↗` slot renders through it. `avatarSrc` loads only from the page's
  own origin.

`Overlay` gains optional `describedBy` (`aria-describedby`). The semantic
`IconName` gains `pr-open`, `pr-merged`, `pr-closed`, `issue-open`,
`issue-closed`, `not-planned`, `draft`, `commit`, `changes-requested` and
`review-pending`. The package gains the `tldts` runtime dependency. No
existing export, key, glyph or prop changes. This ships in a minor.

## UI-kit Gmail components (additive, 0.46.0, #4209)

`@schlessera/brain-ui-kit` exports the presentational Gmail components. They
take props and callbacks only: no client, fetch or store, and the host formats
every date. #4210 binds the Gmail tool payloads to them; no tool, wire or
payload contract changes here.

- `GmailResultList` (`GmailResultListProps`: `view` `"structured"` with
  `GmailStructuredThread[]` or `"content"` with `GmailContentThread[]`, plus
  optional `query`, `nextPage` and `initial`), `GmailThread`
  (`GmailThreadProps`), `GmailMessage` (`GmailMessageProps`, with
  `GmailStructuredMessage`, `GmailContentMessage`, `GmailAttachment`, and
  `GmailBodyDetail` whose `GmailDetailState` is `"idle" | "loading" |
  "loaded" | "error" | "rate-limited" | "unavailable" | "gone" |
  "needs-grant"`) and `GmailLabels` (`GmailLabelsProps`). Shared types:
  `GmailDate` (`{ short, full, iso? }`), `GmailFlags`, `GmailLabel` and
  `GmailSizeBucket`.
- `needs-grant` (additive, 0.46.0, #5542) is the rest of a cut body waiting on
  the chat's session grant for reading emails: Google asked to approve the
  display route's read and the chat holds no grant to answer with (403
  `approval_denied`, reason `no_session_grant`). The section says the rest
  shows once the chat holds that grant, given by "Allow for this session" on a
  Google read card, and offers Try again; it never says Gmail failed or didn't
  answer. ui-react draws only that refusal so; every other `approval_denied`
  stays `error`.
- A structured view has no slot for anything a sender wrote. A content view
  renders every sender-controlled string as untrusted text; a link opens only
  through the full-address interstitial. When `bodyTruncated` is true the body
  counts as cut, whatever `bodyLength` says.
- `revealInvisibles(text)` and `invisibleSegments(text)` (`InvisibleSegment`)
  show bidi controls, zero-width, tag and other hidden code points as
  `‹U+XXXX›` markers, keeping only spelling that needs them: the three
  recommended subdivision flags, a variation selector after a base it applies
  to, and a joiner between letters or marks of one joining script.

`GitHubDetailSection` is now a wrapper over an internal shared detail section;
its API, copy and markup are unchanged. The semantic `IconName` gains `star`.
No existing export, key, glyph or prop changes. This ships in a minor.

## Image markup tool (additive, 0.45.0, #3975)

`request_image_markup` is described in
[the MCP component](mcp.md#hosted-markup-layer-application-additive-0450-3975),
its frames in [the wire component](wire.md#markup-requests-additive-0450-3975),
and its upload in the [HTTP API](../http-api.md#markup-layer-upload-additive-0450-3975).
The packages gain only these exports, and no existing export changes:

- `@schlessera/brain-ui-sdk/tool-contracts` (re-exported from `/server` and
  `/client`): `REQUEST_IMAGE_MARKUP_TOOL_NAME`, `REQUEST_IMAGE_MARKUP_DESCRIPTION`,
  `REQUEST_IMAGE_MARKUP_INPUT_SCHEMA`, `REQUEST_IMAGE_MARKUP_INSTRUCTION_MAX`
  (200), `IMAGE_MARKUP_PAYLOAD_SCHEMA`, `REQUEST_IMAGE_MARKUP_CONTRACT` and the
  types `RequestImageMarkupInput`, `ImageMarkupPayload` and `ImageMarkupCounts`.
  `BRIDGE_TOOL_CONTRACTS` and `BRIDGE_TOOL_POSTURE.names` list it after
  `request_image_mask`. `SurfaceTools` gains an optional `markup` name.
- `@schlessera/brain-ui-sdk/server`:
  - `BackendBridge.requestImageMarkup?(input)`, the host-owned operation that
    resolves with the payload;
  - the experimental backend toolkit helper
    `handleRequestImageMarkup(input, bridge)`, which refuses when the callback
    is absent;
  - `BRAIN_MARKUP_MAX_BYTES` (52,428,800), `BRAIN_MARKUP_MAX_PIXELS`
    (16,777,216), `BRAIN_MARKUP_SOURCE_MAX_BYTES` (134,217,728),
    `BRAIN_MARKUP_DIR` (`.brain/scratch/markup`), `BRAIN_MARKUP_MAX_NOTES`
    (200), `BRAIN_MARKUP_NOTE_MAX_CHARS` (80) and `BRAIN_MARKUP_CLOSED`.
- `@schlessera/brain-ui-sdk/protocol`: `ServerMarkupRequest`,
  `ClientMarkupError` and `IMAGE_MARKUP_CAPABILITY`. `/schemas` gains
  `serverMarkupRequestSchema` and `clientMarkupErrorSchema`.
  `BrainUiClient`'s `client_hello` declares `imageMarkup: true`.
- `@schlessera/brain-ui-server`: `MARKUP_UPLOAD_MAX_BODY_BYTES` (52,690,944),
  for a deployment's `maxRequestBodySize`. `createApp` mounts the upload
  route, and Claude and pi turns that may apply to the brain receive
  `requestImageMarkup`.
- `@schlessera/brain-backend-claude` and `@schlessera/brain-backend-pi`
  register the tool in their stable interactive rosters, after
  `request_image_mask`. It is auto-allowed when the host offers it and refused
  at call time on voice and no-grant turns. Pi's `capsOf` and `SessionCaps`
  gain an optional `markup`.
- `@schlessera/brain-ui-react`: the type `MarkupRequest`. The chat page opens
  the kit's `MarkupEditor` for a `markup_request`, uploads the layer, and
  renders the result with the kit's `MarkupResultCard` or `MarkupFallback`.

The CLI's PNG, JPEG and WebP header reader moves to
`@schlessera/brain-common/internal/image-header` (`imageHeader`, `isPng`,
`ImageHeader`), which has no compatibility promise. The images module
re-exports it under its existing names, so its behaviour is unchanged.

## UI-kit Google approval lists (additive, 0.46.0, #4212)

`@schlessera/brain-ui-kit` exports two presentational lists for revoking
standing Gmail permissions. They take props and callbacks only: no client,
fetch or store, and the host formats every time. ui-react wires them to the
owner-only HTTP pair (`docs/http-api.md`) after the maintainer signs off the
stories; no tool, wire or payload contract changes here.

- `GoogleApprovalList` (`GoogleApprovalListProps`: `state`
  `"ready" | "loading" | "unavailable"`, `accounts` of `{ address, approvals:
  { id, action, since }[] }`, optional `busy`, `error`, and `onRevoke(id):
  Promise<void>`) lists remembered approvals for Settings, grouped under each
  account address. One revoke at a time (#5569): one gesture calls
  `onRevoke` once, so a click followed by Enter revokes once, and every row
  then holds until the promise it returned settles, fulfilled or rejected.
  It follows the Settings › Google hold rules below for what releases a
  hold, a callback that throws, errors and a remount. The host's `busy`
  holds every row too, for as long as it is set. The row being revoked reads
  Revoking… and dims, and every held row says it is unavailable and stays
  focusable. Its one status region also announces the revoke (#5584; the
  lists' status region, below).
- `GoogleAllowanceList` (`GoogleAllowanceListProps`: `state`, `grants` of
  `{ id, address, actions, remaining, limit, until }`, optional `busy`,
  `error`, and `onRevoke(id): Promise<void>`) lists a restricted chat's
  allowances, one row per granting card, with what is left of its budget and
  when it ends. Its Revoke holds as `GoogleApprovalList`'s does (#5584): one
  gesture calls `onRevoke` once, so a click followed by Enter revokes once,
  and every Revoke then holds until the promise settles, under the same hold
  rules. The host's `busy` holds every Revoke too, for as long as it is set.
  The Revoke being revoked reads Revoking… and its row dims; every held
  Revoke says it is unavailable, stays focusable and keeps its name.
- `GoogleStandingAction` is `{ kind: "archive" | "unarchive" | "mark_read" |
  "mark_unread" | "star" | "unstar" | "drafts" }` or `{ kind: "label" |
  "unlabel", labelId, labelName: string | null }`. `GoogleHostTime` is
  `{ short, full }`. `googleActionWords(action)` returns the action's words.
  A label name is set apart in curly quotes (Add label “Voyage”), in the
  visible words and in the Revoke's accessible name; when the host withheld
  the name, the words end with the label id in mono, unquoted.

When the host drops a revoked row, focus moves to the next row still shown,
else the previous one, else, when the host's response replaced the rows, the
first row now shown; only an empty list sends focus to its heading. No
existing export, key, glyph or prop changes. This ships in a minor.

Both lists' `state` also takes `"failed"`, a read that finished without a
list: it is drawn as the kit's error state and never as loading or empty.
Both take an optional `onRetry()`, which the failed state offers as Try
again, and an optional `unshown` count of rows the host holds but cannot
name. While `unshown` is above zero the empty line is never drawn, and a
notice gives the count. These additions are optional and change no existing
prop's meaning (additive, minor).

**The lists' status region (#5584).** Each list (`GoogleApprovalList`,
`GoogleAllowanceList`, and `GoogleReadGrantList` below) keeps one
`role="status"` region for as long as it is mounted, outside its rows:

- While a revoke or an end runs, its own or the one the host's `busy` or a
  row's `ending` says runs, the rows are one subtree with `aria-busy`, and
  the region holds the running words first: Revoking…, or Ending… for read
  grants. They are visually hidden there; on screen they are drawn on the
  control that sent the request, whose accessible name does not change.
- The region also holds what the list draws in it: the failed read's error
  state (approvals and allowances) or the failed check's notice (read
  grants), drawn where it always was. When both apply, both are in the
  region, the running words first; neither replaces the other.
- With nothing running and nothing failed, the region is empty and takes no
  space.

`onRevoke` on `GoogleAllowanceList` and `onEnd` on `GoogleReadGrantList`
returning `Promise<void>` changes two unreleased exports' callback types; a
host with no request to wait on returns a resolved promise, which holds the
controls only until it settles (additive to unreleased exports, minor).

## UI-kit Google settings (additive, 0.46.0, #4218)

`@schlessera/brain-ui-kit` exports the presentational parts of Settings ›
Google. They take props and callbacks only: no client, fetch or store, and
the host formats every time (`GoogleHostTime`). Their prop types are local
to the kit; ui-react maps the host's reads onto them when it wires the
section, after the maintainer signs off the stories. No tool, wire, route or
payload contract changes here.

- `GoogleSettingsSection` (`GoogleSettingsSectionProps`,
  `packages/ui-kit/src/google/GoogleSettingsSection.tsx`): `state`
  (`"ready" | "loading" | "failed"`), optional `account`
  (`GoogleAccountView`), `endpoints` (`GoogleEndpointView[]`),
  `onCheckEndpoints()`, `checking`, `onOpenDisconnect()`, `onRetry()`,
  `headingLevel` (2, 3 or 4; default 2), `children`, drawn after the
  account and endpoints, and `disconnect`, the open disconnect flow, drawn
  in place of `children`. `GoogleAccountView` is `{ state, reason, detail,
  email, connectedAt, scopes, write, policyWrites, revocation }`: the host's
  availability, the connected address, each `GoogleScopeView` (`{ scope,
  granted, needed }`), whether the grant holds Gmail's write scope, whether
  the policy lets Brain change mail, and `GoogleRevocationView` (`{ cause:
  "refresh_refused" | "record_unreadable", at, kept }`) or `null`. A
  revocation draws the restricted state, even when `email` is `null`. The
  restricted state offers only the purge: its one control is "Purge and
  disconnect…" (`onOpenDisconnect`), Check again is not drawn whatever
  `onCheckEndpoints` is, and `children` are not drawn; `disconnect` is, as
  the place the purge is confirmed. The restricted and unavailable states are
  drawn first: only `reason: "token_missing"` with no revocation means no
  account is connected. The write line names the grant's write permission,
  never whether a change is allowed. `GoogleEndpointView` is `{ service,
  url, state: "answering" | "not_answering" | "refused" | "unchecked",
  checkedAt? }`; `refused` (additive, #4218 wiring) is an endpoint, or the
  host's credential, that refused the check's request, drawn apart from one
  that did not answer.
- `GooglePolicyControls` (`GooglePolicyControlsProps`,
  `packages/ui-kit/src/google/GooglePolicyControls.tsx`): `policy`
  (`GooglePolicyView`: `{ modes, operations, sendTo, hiddenLabels }`, where
  `modes` is `GooglePolicyModesView` and each operation is
  `GoogleOperationOverrideView`, `{ id, base, override }`), optional
  `editable`, `readOnlyReason`, `pending` (`GooglePolicyField`) and `review`
  (drawn under the pending key), and `checkSendTo(entry, list)`,
  `checkHiddenLabel(id, list)` and `onPropose(edit): Promise<void>`.
  `GooglePolicyEdit` is the complete new value of one key: `{ modes }`,
  `{ operations }` (the whole override map), `{ send_to }` or
  `{ hidden_labels }`. A class or an operation is offered only the modes
  `GOOGLE_SETTINGS_CLASS_MODES` lists for its class. A check that returns a
  string refuses the entry in place and proposes nothing. While `pending` is
  set or `editable` is `false`, no control proposes. One gesture calls
  `onPropose` once, and every control (the modes, the per-operation
  overrides, Add, Remove and Unhide) then holds until the promise it returned
  settles, fulfilled or rejected: no prop change releases it, an equal
  `policy` drawn again included. Meanwhile "Proposing…" shows under the key,
  and the controls' status region announces it. The Per operation toggle,
  which only folds the overrides, and typing in an entry field never hold.
- `GoogleTrainingConfirmations` (`GoogleTrainingConfirmationsProps`,
  `packages/ui-kit/src/google/GoogleTrainingConfirmations.tsx`): `state`,
  `confirmations` (`GoogleTrainingConfirmation[]`: `{ id, recipient,
  account, confirmedAt }`, where `recipient` is
  `GoogleTrainingRecipientView`, `{ kind: "model", backend, origin, billing,
  vendor }` or `{ kind: "voice", provider }`), `onWithdraw(id):
  Promise<void>`, and optional `busy`, `error`, `onRetry()`, `voice`
  (`{ account, providers }`), `giving` and `onGiveVoice({ provider, account }):
  Promise<void>`. A voice provider with no confirmation for `voice.account`
  is offered Confirm…, which opens the training warning's words; only that
  question's Confirm calls `onGiveVoice`, with the provider and account it
  showed. The question closes, giving nothing, when the host changes
  `voice.account` or stops offering the provider. One request at a time:
  one gesture calls `onWithdraw` or `onGiveVoice` once, and then every
  Withdraw and the question's Confirm hold until the promise it returned
  settles, fulfilled or rejected. No prop change releases them: not `busy`,
  `giving` or `error` changing, the same error drawn again, rows arriving,
  leaving or moving, or the providers reordering. The host's `busy` or
  `giving` holds them all too, for as long as it is set. Meanwhile the
  withdrawing row reads Withdrawing… and the confirming question reads
  Confirming… and holds its Cancel, and the list's status region announces
  those words. Confirm…, which only opens a question, and Try again never
  hold.
- `GoogleDisconnectFlow` (`GoogleDisconnectFlowProps`,
  `packages/ui-kit/src/google/GoogleDisconnectFlow.tsx`): `state`
  (`"loading" | "preview" | "running" | "done" | "failed"`), optional
  `preview` (`GoogleDisconnectPreview`: `{ account, revoked, chats, purges,
  unreachable }`, each chat a `GoogleMarkedChatView`, `{ sessionId, title,
  markedAt }`), `answer` (`GoogleDisconnectAnswer`: `{ status, revocation,
  token, home, stores, chats }`, as #5124's confirm answers), `error`,
  `onConfirm(choice): Promise<void>`, `onCancel()`, `onRetry()` and
  `onClose()`. Every chat is deleted unless the owner keeps it; Continue
  opens a confirmation step, and only that step calls `onConfirm` with
  `GoogleDisconnectChoice` (`{ reviewed, keep }`, both in the preview's
  order). One gesture calls it once, and the flow then holds until the
  promise it returned settles, fulfilled or rejected: neither a new `state`
  nor a new `preview` releases it. What was sent can't be edited meanwhile:
  Disconnect and Back hold, so the review (its Keep switches, Continue and
  Cancel) can't be reached, Cancel holds wherever else it is drawn, and the
  confirmation step keeps drawing the preview and the choice that were sent,
  even after a new `preview` arrives or `preview` becomes `null`.
  Disconnect reads Disconnecting…, and the flow's status region announces
  Disconnecting… while the request is unsettled and while `state` is
  `"running"`. Try again, Preview again and Done, which only read or close,
  never hold. The running state draws no control at all. A new `preview`
  starts a new review, once no request is unsettled. The manual step shows
  whenever `revocation.state` is `"failed"`, whatever `status` is.
  `answer.home` is #5124's: `removed` lists every name removed from the
  account's Google home, the token file first, and `failed` every name that
  could not be. When `token` is `"failed"`, the token file's entry in
  `home.failed` is the token itself, so the answer draws the token once and
  counts only the other files.

Every request callback above returns `Promise<void>`, and each component
holds its own requests by one rule (#5569):

- **Held from the gesture to the settle.** One gesture calls the callback
  once and holds every control of that component that asks the host for
  something, until the promise settles, fulfilled or rejected. No prop
  change releases it. A callback that throws instead of returning a promise
  releases the hold at once, and the error goes on to the caller.
- **Errors are the host's.** A rejection only re-arms the controls; the kit
  never draws its value. The host draws the outcome through its own props
  (`error`, `pending`, `state`), as before.
- **A remount starts open.** The hold lives in the mounted component, so a
  remount starts with none. The host's in-flight props (`pending`,
  `editable: false`, `busy`, `giving`, the running state) hold the same
  controls for as long as they are set, so a remount during a request still
  sends nothing more.
- **Busy and announced once.** While a request runs, everything the
  component draws is one subtree with `aria-busy`; each held control says it
  is unavailable (`aria-disabled`) and stays focusable; the control that sent
  the request (for a policy proposal, its key) shows the running words on
  screen, and every control's accessible name stays what it was. Beside the busy subtree, one visually hidden `role="status"`
  region, mounted for as long as the component is, holds those words
  (Proposing…, Withdrawing…, Confirming…, Disconnecting…) and is empty
  otherwise. No other live region carries them.
- **Navigation.** Each component above names the controls that do not ask
  the host for anything and never hold; the disconnect flow's Back and
  Cancel hold, because leaving or going back would misstate a request
  already sent.

These exports are new and change no existing export, key or prop (additive,
minor).

## UI-kit Gmail approval cards (additive, 0.46.0, #4215)

`@schlessera/brain-ui-kit` exports the approval card for one Gmail write. It
takes props and callbacks only: no client, fetch or store, and the host
formats every time. ui-react binds it to the Gmail write cards (#4216) after
the maintainer signs off the stories; no tool, wire or payload contract
changes here.

- `GoogleMailApprovalCard` takes `GoogleMailApprovalCardProps`, a union on
  `operation`: `GoogleMailSendProps` (`"gmail.draft.send"`),
  `GoogleMailDraftSaveProps` (`"gmail.draft.save"`, with `action` `"create" |
  "reply" | "update"`), `GoogleMailTrashProps` (`"gmail.trash"`) and
  `GoogleMailModifyProps` (`"gmail.modify"`). Each takes `tainted` and
  optional `onAllow`, `onDeny` and `shortcuts`; draft save and modify also take
  `effect` (`GoogleEffect`, `"reversible" | "irreversible"`), `offers`
  (`GoogleStandingOffers`: `allowAlways`, `allowForSession`) and
  `onStanding`. Send and trash are irreversible only. A draft save's messages
  are `GoogleMailMessage` (`from`, `to`, `cc`, `bcc`, `replyTo` of
  `GoogleMailbox` `{ address, displayName }`, `subject`, `inReplyTo`,
  `body`); a send's is `GoogleMailSendMessage`, exactly the `send_message`
  fields (`from`, the connected account, `to`, `cc`, `bcc`, `subject`, `body`;
  no `replyTo` or `inReplyTo`, #4214), with `threadId` (the reply thread) and
  no send-as prop; targets are `GoogleMailTarget`; a send's
  `recipientMatches` are `GoogleRecipientMatch` `{ field, address, entry }`.
  There is no draft delete card: draft deletion left the v1 catalog (#4214).
- An irreversible card shows no standing choice and has no `a` key.
  `googleApprovalKeys(effect)` returns the keys a card prints and the host
  binds: `{ deny: "d" }` when irreversible, `{ allow: "a", deny: "d" }` when
  reversible.
- `GOOGLE_SEND_RECIPIENT_REFUSAL` is the sentence for a send the host refused
  because a recipient is not on the send list.
- `ApprovalCard` gains optional `top` (a banner between the head and the
  payload), `alwaysLabel` and `alwaysNote` (the standing choice's words and
  note), and `shortcuts.allow` becomes optional. A card that passes none of
  them renders as before.
- The icon map adds `mail`, `trash` and `hidden-copy`.

## UI-kit Google journal calls (additive, 0.46.0, #4216)

`@schlessera/brain-ui-kit` exports `GoogleJournalCalls`, the presentational
list of reversible Google call decisions. It takes `GoogleJournalCallsProps`:
`calls: readonly GoogleJournalCall[]`, optional `truncated`, and optional
`headingLevel: 2 | 3 | 4` (default 3). Empty input renders nothing.

`GoogleJournalCall` declares `id: number | string`, `operation: string`,
`target: string | null`, `tainted: boolean`, `decision: "allowed" | "approved" |
"declined" | "refused"`, and `admission: "policy" | "remembered_approval" |
"session_allowance" | null`. Targets appear only when non-null and distinct
from the operation. Tainted allowed or approved rows recommend review;
declined and refused rows do not. Truncation names the first 1,000 rows and
the retained governance records. The component inherits its surrounding
journal's typography and makes no claim of external completion. Without
`onUndo` it makes no claim of available undo either; with it, Undo follows
"Gmail undo in the turn journal" below. No SDK dependency, client or store is
involved, and `onUndo` is its only callback.

`googleOperationWords(operation: string)` returns `{ text: string; mono?:
string }`: Gmail label change, draft save, send and trash have known words
(draft delete left the catalog, #4214); unknown operations return `Google call` with the operation id
in `mono`. The helper also serves the host's outward receipts. This is an
additive package API; no tool or wire contract changes.

## Gmail undo in the turn journal (additive, #4217)

The owner's Undo of a reversible Gmail write, drawn in the turn journal. The
routes it reads and posts are in
[the HTTP component](http.md#gmail-undo-additive-4217). Every addition below is
additive; nothing existing changes shape.

`@schlessera/brain-ui-kit`:

- `GoogleJournalCallsProps` gains optional `onUndo(inverseId) =>
  Promise<void>`, and `GoogleJournalCall` optional `undo: GoogleCallUndo`
  (`{ inverseId, available, reason: GoogleUndoReason | null, refusal?,
  unverified? }`). Without `onUndo` the list draws what it drew before and
  says Undo is not available here. With it, a row whose `undo.available` is
  true offers Undo, named "Undo this" and the operation's words; a row without
  a live undo shows `GOOGLE_UNDO_WORDS[reason]`; a `refusal` is drawn under
  its row as worded. `unverified` (#5599) marks a host's word that could not
  be read again: Undo is withheld, the row keeps its reason and refusal, and a
  row last listed live says Undo is held until Brain can check the change
  again.
- `GoogleUndoControl` (`GoogleUndoControlProps`: `undo`, `operationWords`,
  `onUndo`; `packages/ui-kit/src/google/GoogleUndoControl.tsx`) is that Undo
  line on its own. When its Undo leaves while holding focus (the undo ran, the
  host withdrew it, or its word went unverified), focus moves to what the row
  now says; focus the owner moved elsewhere stays (#5599). `GoogleUndoScope` (`GoogleUndoScopeProps`: `children`,
  optional `gap`) gives every Undo inside it one request hold and one status
  region: one undo runs at a time across everything in the scope, each Undo
  held until the promise its press returned settles. A `GoogleJournalCalls`
  outside any scope keeps a scope of its own.
- `GoogleOutwardReceipt` (`GoogleOutwardReceiptProps`: `operation`, `target`,
  `decision` `"policy_allowed" | "approved" | "declined" | "refused"`,
  optional `undo` and `onUndo`) draws one Google receipt among the outward
  actions, inside the host's list item, in the words the outward rows used,
  and its Undo in the reversible rows' column. `GOOGLE_OUTWARD_UNDO_NOTE` is
  the outward section's sentence for that exception.
- `GoogleUnknownChanges` (`GoogleUnknownChangesProps`: `changes:
  GoogleUnknownChange[]`, optional `headingLevel`) lists the Gmail changes
  whose outcome is unknown, with the messages and drafts each may have
  touched and their count (`googleUnknownCount`); nothing in it is pressable.

`@schlessera/brain-ui-sdk/protocol` exports the routes' shapes:
`GoogleUndoListing`, `GoogleUndoEntry`, `GoogleUndoUnknownChange`,
`GoogleUndoResult` and `GoogleUndoReason`
(`GoogleUndoListing`, `packages/ui-sdk/src/turn-journal.ts`).
`JournalGoogleAction.undoAvailable` stays the literal `false`: availability
comes from the listing only.

`@schlessera/brain-ui-react` adds no export name. `BrainApi`
(`listGoogleInverses`, `packages/ui-react/src/lib/api-client.ts`) gains
`listGoogleInverses(sessionId, signal?)`, resolving a `GoogleUndoListing`,
and `undoGoogleInverse(sessionId, inverseId)`, resolving a
`GoogleUndoResult`; neither checks the answer. The turn journal reads the
listing when it shows a Google row, joins each entry to its row by `callId`
(a reversible call's `callId`, or a Google receipt's `google.callId`), and
reads it again after every undo. One record of a chat's inverses serves every
journal of the chat and the chat's list of Gmail changes that may have
happened, which is drawn once per chat beside its read grants rather than in
each journal (#5599). It survives remounts: an undo this screen started shows
running in every other journal of the chat; a failed read keeps the last
listing, so each row keeps what it last said and only Undo is withheld; and the
listing is read again just after the earliest live inverse expires and, while
the host lists an undo running that this screen did not start, until it has
finished. A journal says Undo is not available only where the host does not
offer it (401, 403 or 404 before any listing); any other failed read says the
undos could not be checked, and replaces an earlier "not available". No request
strands the record: a listing read that does not answer in time counts as
failed, a reopened journal reads afresh rather than waiting on an abandoned
read, an undo whose answer does not come in time may have run and is never
sent again, and an undo stays held until a listing read started after its
answer has settled, or a listing shows it finished.

## UI-kit enlarge icon (additive #3397)

The semantic `IconName` gains `enlarge`: open content in its dedicated
full-size viewer. It draws lucide's `Expand`, the glyph the chat Mermaid block
already uses for Open diagram. The framed diagram renderer's header uses it.
No existing key, glyph or component changes.

## UI-kit backspace icon (additive, 0.45.0, #3762)

The semantic `IconName` gains `backspace`: discard what is held, as a
keyboard's backspace key does. It draws lucide's `Delete`, the backspace-key
glyph. The voice field's Discard draft control uses it. No existing key, glyph
or component changes. This ships in a minor.

## UI-kit Button reach (additive #3252)

`ButtonProps.reach?: boolean`, when the Button has `onClick`, adds the kit's
`.bk-hit` class. Under `any-pointer: coarse` the target then reaches 44px on
each axis, centred on the unchanged paint. Without the prop, without a handler
or under a fine pointer, a Button renders and hit-tests exactly as before.
Callers keep the gap to each interactive neighbour that the design-kit record
states. The `.bk-hit` class is usable on any element with a handler, from the
same stylesheet.

## UI-kit IconButton reach (additive, 0.46.0, #5243)

`IconButtonProps.reach?: boolean` adds the kit's `.bk-hit` class and a
`data-reach` attribute. A reaching `sm` IconButton keeps its 28px paint under
`any-pointer: coarse`, where it used to grow to 44px, and its target reaches
44px on each axis, centred on that paint. Without the prop, or under a fine
pointer, an IconButton renders and hit-tests exactly as before. A `md`
IconButton is already 44px and is unchanged. Callers keep the gap to each
interactive neighbour that the design-kit record states. This ships in a
minor.

## UI-kit action accessibility and loading (additive #1756)

`ButtonProps.ariaDescribedBy?: string` forwards the supplied element IDs to
`aria-describedby` on the button's existing role-bearing element.
`ContactAction` adds optional `disabled`, `ariaDisabled`, `ariaLabel`,
`ariaDescribedBy` and `loading` fields. Accessibility and disabled fields pass
through to the existing Button behavior. `ariaDisabled` keeps the action
focusable; callers must guard activation while work is pending. `disabled`
removes it from the tab order. `loading` displays a decorative spinner while
preserving the action element and its focus; it does not implicitly disable an
action or announce progress. The semantic `IconKey` adds `loading`.
Spinner rotation respects reduced motion.

Discovery expansion is documented [in the ui-react guide](../../packages/ui-react/README.md#discovery-placement).
Its store state remains behind `BrainUiServices.stores`, which is explicitly
`@internal`; no new public graph-store signature, wire endpoint or query limit
is introduced.

## UI-kit collapsible patterns (additive, #3253)

The kit adds two public components; [D57](../decisions/design-kit/components-and-interactions.md#2026-11-02--d57-collapsibles-follow-the-job-not-one-disclosure-3253)
records why each exists.

- `Tray` (`TrayProps`): `label` (required; what the panel holds and how much),
  optional `icon`, `swatch` (a CSS colour for a leading mark; never the name),
  `open`, `onOpenChange`, `maxHeight` and `children`. Its forwarded ref is the
  native header button. The body stays mounted and `hidden` while closed.
- `ItemCard` (`ItemCardProps`, `ItemCardAction`): `title` (required), optional
  `meta`, `note`, `errorCount`, `open`, `onOpenChange`, `actions` (`label`,
  `onSelect`, optional `disabled` and `danger`), `notice` and `children`. Its
  forwarded ref is the `role="button"` toggle. `errorCount > 0` replaces the
  meta with the count and draws the card red. Actions render in a separate
  `⋯` menu at every size; no actions means no menu. The body unmounts while
  closed.

`open` and `onOpenChange` keep `Disclosure`'s three modes exactly: neither is
uncontrolled, `open` alone seeds once, both together hand control to the parent,
and `onOpenChange` fires on every toggle with the value being moved to.
`DisclosureProps` is unchanged; its open summary now also carries
`aria-controls` naming the body. The shared expansion primitive is internal,
not exported, and is no extension seam. No CLI, MCP, wire, storage or HTTP
shape changes; a minor changeset covers the additions.

## UI-kit compact operation status (additive, #3281)

`@schlessera/brain-ui-kit` exports `StatusIndicator` and the types
`StatusIndicatorProps`, `StatusIndicatorOperation`, `StatusIndicatorFact` and
`StatusIndicatorState`. [D58](../decisions/design-kit/components-and-interactions.md#2026-11-03--d58-compact-operation-status-is-one-presentational-control-3281)
records the state matrix and the interaction.

- `StatusIndicatorProps`: `label` (what the status is about), `summary` (the
  tooltip sentence, repeated at the top of details), `title` (the details
  heading), `operations` and an optional `returnFocus` callback, used when
  details close after the trigger has gone.
- `StatusIndicatorOperation`: `id` (the consumer's stable identity), `state`,
  `stateLabel` (the state in the consumer's words), and optional
  `explanation`, `facts` (`StatusIndicatorFact`: `key`, `value`) and
  `actions` (a `ReactNode` of consumer buttons, rendered in details only).
- `StatusIndicatorState`: `active`, `queued`, `success`, `attention`,
  `unknown`, `failed`, `refused` or `idle`.

An optional `announce` (additive, #3155) defaults to `true`. With `false` the
indicator renders no live region, for a consumer that announces the same
change itself, so it is never spoken twice.

An optional `triggerRef` (additive, 0.46.0, #5266) receives the trigger button
while one is rendered and `null` while the slot is empty; see
[consumer focus handles](#ui-kit-consumer-focus-handles-additive-0460-5266).

The component is presentational. It derives only the displayed state and the
count. The display state is the worst operation's state, in the order refused,
failed, unknown, attention, active, queued, success, idle. Two or more
operations show a count. An empty list renders a reserved 44px slot without a
control, and it is never success. The accessible name is
`{label}: {lead stateLabel}[; {n} operations]. Details.`

The consumer is responsible for authoritative evidence. Nothing in the
component infers success from time, animation or response order, and opening
details triggers no action. State, freshness, identity, persistence and every
action's authority stay with the consumer. `StatusDot` is unchanged. No CLI,
MCP, wire, storage or HTTP shape changes; a minor changeset covers the
additions.

## UI-kit consumer focus handles (additive, 0.46.0, #5266)

A consumer that moves focus into a kit component reaches it through a handle
the kit names, never through the kit's own `.bk-*` classes or `[data-bk-*]`
attributes, which stay implementation details.

- `StatusIndicatorProps.triggerRef?: Ref<HTMLButtonElement>`: the trigger
  button while one is rendered, `null` while the slot is empty. A remounted
  indicator hands over its new trigger.
- `ButtonProps.buttonRef?: Ref<HTMLDivElement>`: the button's role-bearing
  element.
- `StartCardProps.startRef?: Ref<HTMLButtonElement>`: the Start button.
- `VoiceFieldProps.controlsRef?: Ref<HTMLDivElement>`: the element holding
  `controls`, while they are shown.
- `TurnErrorCard` marks its actions row with `data-kit-turn-error-actions`:
  one child element per entry of `actions`, in order, so the first child is
  the first action whether or not it is disabled.

Each prop is optional; without it a component renders exactly as before. No
markup, class or style changes, and no CLI, MCP, wire, storage or HTTP shape.
This ships in a minor.

## Maintenance temporary-storage host configuration (additive #1708)

`BRAIN_UI_MAINTENANCE_TEMP_BYTES` and `BRAIN_UI_MAINTENANCE_TEMP_BUDGET_BYTES`
each default to `268435456` bytes. Both accept positive, safe, page-aligned
integer byte counts; the aggregate must cover one command allowance. These
defaults are independent of agent-session concurrency, agent turn temp,
runtime state and output staging. Invalid configuration refuses the host edge.

Resolved `ServerConfig.maintenanceTemp` and `CronConfig.maintenanceTemp` contain
`allowanceBytes` and `budgetBytes`. These fields are optional for existing
programmatic callers; environment resolvers always supply them, and absent
callers retain validated SDK defaults. The runner carries the operator
settings into its own control environment, not the scheduled command's
authority. Git transport preserves these resolved limits while retaining its
separate envelope without a brain mount.

Server and cron admission is atomic in a ledger selected from their canonical
configured UI database identity, with that state's existing access authority.
Trusted internal maintenance commands propagate this identity through probes,
streamed/synchronous work and the separate Git transport; no scheduled command
chooses it. Different launcher uids or temporary directories do not split a
shared UI-state domain. Standalone SDK calls and in-memory UI configurations
without shared persistent state retain a private per-uid `/tmp` domain.
Foreign PID-namespace ownership is conservatively held, not reclaimed as dead.
Optional trusted `MaintenanceHost` data also reaches first-party backend startup
and short Git/scratch checks through the existing backend module context and
host bridge configuration. It is never selected by a scheduled command or
serialized as worker authority. Standalone helpers retain their existing defaults.
Exhausted capacity
uses the existing `worker_state_busy` failure class with a maintenance-specific
message; nothing ran and no agent runtime state was lost. Filesystem exhaustion
is `ENOSPC`. No new CLI, HTTP or wire envelope is introduced. See
[maintenance workers](../hosting/agent-workers.md#maintenance-workers-the-server-never-runs-the-brains-code-1648)
for storage and supported-host requirements.

<a id="package-entry-points"></a>

## Apify bridge tools (additive, 0.45.0, #3162)

`@schlessera/brain-ui-sdk/tool-contracts` (re-exported from `/server`) adds
`APIFY_TOOL_CONTRACTS`, the seven `brain_apify_*` contracts, with
`APIFY_OPERATIONS`, `APIFY_TOOL_NAMES`, `APIFY_ERROR_CODES`, `APIFY_GUIDANCE`,
`apifyOperationOf` and the `ApifyToolCall`, `ApifyToolResult`,
`ApifyEnvelope`, `ApifyErrorCode`, `ApifyOperation` and `ApifyToolName`
types. `@schlessera/brain-ui-sdk/server` adds `handleApifyTool(name, input,
bridge)`, which validates the strict input and forwards `{ tool, input }` to
the optional new `BackendBridge.apify(call)`; without it the tool refuses as
`provider_disabled`. The host binds principal, session, turn, posture and
approvals; a backend sends the parsed input only. Names, schemas and the
envelope are documented in [the MCP component](mcp.md#apify-tools-additive-0450-3162).
Both first-party backends register the tools in every interactive session.

## Host GitHub tools (additive, 0.45.0, #3797)

`@schlessera/brain-ui-sdk/tool-contracts` (re-exported from `/server`) adds
the four GitHub tool contracts (`GITHUB_TOOL_CONTRACTS`,
`GITHUB_READ_TOOL_CONTRACTS` and each `GITHUB_ISSUE_*_CONTRACT`), their names
(`GITHUB_TOOL_NAMES`, `GITHUB_TOOL_NAME_LIST`, `GITHUB_READ_TOOL_NAMES`,
`isGithubToolName`), the four strict input schemas, the payload schemas
(`GITHUB_ISSUE_READ_PAYLOAD_SCHEMA`, `GITHUB_ISSUE_SEARCH_PAYLOAD_SCHEMA`,
`GITHUB_ISSUE_CREATE_PAYLOAD_SCHEMA`, `GITHUB_ISSUE_COMMENT_PAYLOAD_SCHEMA`
and their parts), `GITHUB_RESULT_SCHEMAS`, `GITHUB_ERROR_CODES`,
`GITHUB_LIMITS`, the origins `GITHUB_WEB_ORIGIN` and `GITHUB_API_ORIGIN`, the
name helpers `isGithubRepositoryName` and `parseGithubRepository`, the
direct-link validators `githubDirectUrl(value, scope, target)`,
`githubSearchUrl(scope, q)` and `isGithubSearchUrl(value, scope, q)`, and the
matching types (`GithubToolCall`, `GithubToolResult`, each payload, input and
part). `@schlessera/brain-ui-sdk/server` adds the experimental backend toolkit
helper `handleGithubTool(name, input, bridge)`, which validates the strict
input and forwards `{ tool, input }` to the optional new
`BackendBridge.github(call)`; without it the tool refuses `unavailable`
(`no_host`). Shapes are documented in
[the MCP component](mcp.md#host-github-tools-additive-0450-3797). No existing
export changes.

## Host Gmail tools (additive, 0.46.0, #4207)

`@schlessera/brain-ui-sdk/tool-contracts` (re-exported from `/server`) adds
the six Gmail tool contracts (`GOOGLE_TOOL_CONTRACTS` and each
`GMAIL_*_CONTRACT`), their names (`GMAIL_TOOL_NAMES`, `GOOGLE_TOOL_NAMES`,
`GMAIL_READ_TOOL_NAMES`, `GMAIL_WRITE_TOOL_NAMES`, `isGoogleToolName`,
`isGmailReadToolName`), re-exported from the Google catalog the six strict
input schemas (`GMAIL_SEARCH_INPUT`, `GMAIL_READ_INPUT`, `GMAIL_MODIFY_INPUT`,
`GMAIL_TRASH_INPUT`, `GMAIL_DRAFT_INPUT`, `GMAIL_SEND_INPUT`), `GMAIL_LIMITS`,
`GMAIL_READ_TARGETS`, `GOOGLE_VIEWS` and `GOOGLE_ERROR_CODES`; the payload
schemas for both views (`GMAIL_LABEL_SCHEMA`,
`GMAIL_STRUCTURED_MESSAGE_SCHEMA`, `GMAIL_UNTRUSTED_MESSAGE_SCHEMA`,
`GMAIL_CONTENT_MESSAGE_SCHEMA`, `GMAIL_STRUCTURED_SEARCH_HIT_SCHEMA`,
`GMAIL_CONTENT_SEARCH_HIT_SCHEMA`, `GMAIL_STRUCTURED_LABEL_ENTRY_SCHEMA`,
`GMAIL_SEARCH_PAYLOAD_SCHEMA`, `GMAIL_READ_PAYLOAD_SCHEMA`),
`GOOGLE_ERROR_SCHEMA`, `GOOGLE_RESULT_SCHEMAS`, and for the internal display
route `GMAIL_DETAIL_LIMITS`, `GMAIL_MESSAGE_BODY_SCHEMA` and
`GOOGLE_DETAIL_ERROR_RESPONSE_SCHEMA`, with the matching types
(`GoogleToolCall`, `GoogleToolResult`, `GoogleToolError`, `GmailReadToolName`,
`GmailWriteToolName`, each payload and input). Content-view text is marked
`untrusted: true` in its JSON Schema; nothing structured is.
`@schlessera/brain-ui-sdk/server` adds the experimental backend toolkit helper
`handleGoogleTool(name, input, bridge, sourceToolUseId?)`, which validates the
strict input and forwards `{ tool, input }` to the optional
`BackendBridge.google(call, sourceToolUseId?)`; without it the tool refuses
`unavailable` (`no_host`). The optional runtime-issued id associates host-raised
read cards with the causing activity step (#5288); it is display metadata,
separate from the parsed input and never approval authority. `PermissionRequest`
can retain it as `sourceToolUseId` for delivery and redelivery.
`@schlessera/brain-ui-react` exposes the optional
`ToolCall.approvalSourceToolUseId` (`ToolCall`,
`packages/ui-react/src/stores/chat-state.ts`) for the same display correlation.
`SubagentView` (`packages/ui-react/src/components/chat/subagent-view.tsx`)
matches either the card's own id or this source id to a child activity span;
answers continue to use the card's own id.
`buildSystemPromptAppend`
accepts optional `googleTools`, of the type `GoogleToolsBrief`
(`{ search, read, modify, trash, draft, send }`, the visible tool names); with
it the brief gains one fixed bullet that sends Gmail through those tools, and
without it the output is unchanged. Shapes are documented in
[the MCP component](mcp.md#host-gmail-tools-additive-0460-4207).
`@schlessera/brain-ui-server`'s exported `GOVERNANCE_EVENT_SCHEMAS` gains the
`google_call` kind and the `taint` source `google_result`
([governance events](../http-api.md)), and since #5537 and #5553 the
`google_mark_unreadable` kind. No existing export changes.

## Google read approvals

Google's hosted Gmail MCP server asks before every mail read. The host relays
each request that needs the owner's answer as a `google` approval card, and
records each read it answers itself, under a live grant or for a search's own
thread reads. These exports carry that payload and draw it; what the host
sends and accepts is in [the wire component](wire.md#google-read-approvals-additive-4207),
and the grant list's routes are in [the HTTP component](http.md#google-read-grants-additive-4207).

`@schlessera/brain-ui-sdk/tool-contracts` (re-exported from `/server` and
`/client`) exports the payload:

- The read operations (`GOOGLE_READ_OPERATIONS`,
  `packages/ui-sdk/src/tool-contracts/google.ts`): `"gmail.search"`,
  `"gmail.thread.get"`, `"gmail.message.get"`, `"gmail.draft.get"` and
  `"gmail.labels.list"`. `GOOGLE_READ_ITEM_OPERATIONS` holds the two reads
  whose card names its mail, `"gmail.thread.get"` and `"gmail.message.get"`.
- The display bounds (`GOOGLE_READ_APPROVAL_LIMITS`,
  `packages/ui-sdk/src/tool-contracts/google.ts`): `{ choices: 16,
  choiceChars: 128, messageChars: 4096, questionChars: 512, labelChars: 256,
  queryChars: 2048, idChars: 256, formatChars: 64, subjectChars: 512,
  senderChars: 256 }`, where `choices` is a count and each `…Chars` bound is
  in UTF-16 code units.
- `GoogleReadApproval` (`GOOGLE_READ_APPROVAL_SCHEMA`,
  `packages/ui-sdk/src/tool-contracts/google.ts`): strict `{ request: "read",
  operation, tool, arguments, argumentsTruncated?, choices, labels?,
  labelsTruncated?, message?, messageTruncated?, question?,
  questionTruncated?, sessionGrant, item? }`, where `tool` is
  `"search_threads" | "get_thread" | "get_message" | "get_draft" |
  "list_labels"`, `arguments` is `{ query?, pageSize? (1–25), threadId?,
  messageId?, draftId?, messageFormat? }` and `choices` holds 1 to 16 values.
  The schema refuses `labels` not parallel to `choices`, `labelsTruncated` not
  parallel to `labels`, `sessionGrant: true` without an `ALLOW_ONCE` choice,
  and `item` on any read but a thread or message read.
- `GoogleReadApprovalItem` (`GOOGLE_READ_APPROVAL_ITEM_SCHEMA`,
  `packages/ui-sdk/src/tool-contracts/google.ts`): `{ known: true, subject,
  subjectTruncated?, sender, senderTruncated?, date }`, where `subject` and
  `sender` are strings or `null` and `date` is an RFC 3339 instant or `null`,
  or `{ known: false, reason }`, where `reason` is one of
  `GOOGLE_READ_ITEM_UNKNOWN_REASONS` (`"not_returned"`, `"unavailable"`).
- The owner's answer (`GOOGLE_READ_ANSWER_SCHEMA`,
  `packages/ui-sdk/src/tool-contracts/google.ts`): strict `{ choice }`, a
  string of 1 to 128 UTF-16 code units, the shape of a read card's
  `tool_approval.updatedInput`. It has no exported type.
- `GoogleReadAnswered` (`GOOGLE_READ_ANSWERED_SCHEMA`,
  `packages/ui-sdk/src/tool-contracts/google.ts`): strict `{ id, sessionId,
  turnId, at, operation, tool, choice: "ALLOW_ONCE", answeredBy, approval,
  sourceToolUseId?, withheld? }`, where `at` is epoch milliseconds,
  `answeredBy` is `{ kind: "grant", id } | { kind: "search" } | { kind:
  "write" }` (`write` additive, #5517), `approval` is a `GoogleReadApproval`,
  the optional `sourceToolUseId` (additive, #5343) is the causing tool call's
  id, 1 to 256 characters (a value outside that is dropped on parse, not
  refused), and optional `withheld` (additive, #5576) is `{ reason }`, a host
  reason token of 1 to 64 characters of `a`–`z`, `0`–`9` and `_`, on an answer
  whose request never left.

The string arguments, `labels`, `message`, `question` and the item's
`subject` and `sender` are marked `untrusted: true` in their JSON Schema.

Other `@schlessera/brain-ui-sdk` entry points carry the card and the answered
reads:

- `ServerGoogleReadAnswered` (`ServerGoogleReadAnswered`,
  `packages/ui-sdk/src/protocol.ts`), from `/protocol` and `/server`: a
  `ServerMessage` member, `{ type: "google_read_answered", answer }` with the
  session scope, where `answer` is a `GoogleReadAnswered`. It is display only.
  `/schemas` parses it with `serverGoogleReadAnsweredSchema`
  (`serverGoogleReadAnsweredSchema`, `packages/ui-sdk/src/schemas.ts`).
- On the wire types (`ClientToolApproval`, `packages/ui-sdk/src/protocol.ts`):
  `ServerToolApprovalRequest.kind` includes `"google"`, and
  `ClientToolApproval.forSession` asks for a session grant. On a read card it
  is valid only with `ALLOW_ONCE` when the card's `sessionGrant` is `true`; a
  mail card's session allowance is in
  [Google standing admission](wire.md#google-standing-admission-additive-4212).
- On the backend seam (`GooglePermissionRequest`,
  `packages/ui-sdk/src/server/backend.ts`), from `/server`:
  `GooglePermissionRequest` is a `PermissionRequest` with `kind: "google"` and
  a `GoogleReadApproval`, Brain's training warning (#5127, below) or, for a
  Gmail write, a `GoogleMailApproval`
  ([Google write engine contracts](#google-write-engine-contracts-additive-4211))
  as its `input`. `PermissionRequest.kind` and the `permission_denied` activity
  event's `requestKind` include `"google"`. `PermissionDecision`'s allow branch
  gains `forSession?`, and its deny branch gains `userDenied?`, set when the
  owner answered a Google read card or the training warning with a deny. A read card's deny without
  it, or on a read card that offers no `DENY_ONCE`, is declined as unanswered.
  A mail card's deny declines the write whether or not it carries `userDenied`.
- A Google request the client cannot read (`UnreadableGoogleApproval`,
  `packages/ui-sdk/src/protocol.ts`), from `/protocol`, `/client`, `/server`
  and the root: `{ type: "tool_approval_request", kind: "google", toolUseId,
  toolName, input, sessionId?, turnId?, revision? }`, what a client keeps of a
  `google` request whose `input` parses as neither the read nor the mail
  schema (#5478, additive in 0.46.0). `parseServerMessage` still refuses that
  frame. `BrainUiClientOptions.onUnreadableGoogleApproval(approval)`
  (`BrainUiClientOptions`, `packages/ui-sdk/src/client/ws-client.ts`)
  receives it instead of the frame being dropped and reported, and the client
  remembers the request's turn, so a `tool_denial` it sends for it echoes that
  turn. Without the option, the frame drops and is reported as any other, and
  every other refused frame drops either way. The first-party chat answers
  such a request only with a `tool_denial`; the host refuses an approval only
  of a card it cannot parse itself, so a card a newer host can parse but this
  client cannot is refuse-only by the client's choice.
  `BrainUiClientOptions.onUnboundReply(reply)` (#5599) is called,
  synchronously and before `send` returns false, when `send` refuses a reply
  for want of its request's turn: the client knows none and the host refuses a
  reply that names none (#5436). The guard is unchanged and nothing is sent; a
  closed socket's refusal is not reported. The first-party chat then resumes
  the request's session, so the host announces the request again with its
  turn.

`@schlessera/brain-ui-kit` exports the components that draw it. They take
props and callbacks only: no client, fetch or store. Every date arrives
formatted as a `GmailDate`, and Google's text is drawn inert, with every hidden
character shown as its marker.

- `GoogleReadApprovalCard` (`GoogleReadApprovalCardProps`,
  `packages/ui-kit/src/google/GoogleReadApprovalCard.tsx`): a required
  `request` (`GoogleReadRequest`), and optional `item` (`GoogleReadItem`),
  `tainted`, `answer` (`GoogleReadAnswer`), `closed` (`GoogleReadClosure`) and
  `onAnswer(answer)`. Without `onAnswer` its choices are drawn but cannot be
  tapped. `GoogleReadRequest` is the payload's `operation`
  (`GoogleReadOperation`, the five read operations), `tool`, `arguments`,
  `choices`, `labels`, `message`, `question`, their `…Truncated` flags and
  `sessionGrant`. `GoogleReadItem` is `{ known: true, subject,
  subjectTruncated?, sender, senderTruncated?, date: GmailDate | null }` or
  `{ known: false, reason: "not_returned" | "unavailable" }`.
  `GoogleReadAnswer` is `{ choice, forSession? }`. `GoogleReadClosure` is
  `"answered" | "expired" | "ended" | "revoked" | "unlisted"`.
- `GoogleReadAnsweredLine` (`GoogleReadAnsweredLineProps`,
  `packages/ui-kit/src/google/GoogleReadAnsweredLine.tsx`): `entries`
  (`GoogleReadAnsweredEntry[]`, each `{ id, request, choice, withheld? }`,
  where optional `withheld: { reason }`, additive since #5576, draws an answer
  that never left as withheld, with its cause), `answeredBy`
  (`GoogleReadAnsweredBy`, `{ kind: "grant", grant: GoogleReadGrantState } |
  { kind: "search" } | { kind: "write" }`, `write` additive, #5517) and
  optional `onEndGrant()`. `GoogleReadGrantState` is
  `"live" | "ending" | "ended" | "unknown"`.
- `GoogleReadGrantList` (`GoogleReadGrantListProps`,
  `packages/ui-kit/src/google/GoogleReadGrantList.tsx`): `grants`
  (`GoogleReadGrant[]`) and optional `onEnd(id): Promise<void>`.
  `GoogleReadGrant` is `{ id, operation, grantedAt, expiresAt, answeredCount,
  limit, state? }`, where both times are a `GmailDate` and `state` is
  `"live" | "ending" | "ended" | "unverified"` (absent means live). One end
  at a time (#5584), under the Settings › Google hold rules: one gesture
  calls `onEnd` once, so a click followed by Enter ends once, and every End
  then holds until the promise settles, fulfilled or rejected, whatever the
  host draws meanwhile, a list that no longer names the grant included. A
  row in `ending` holds every End too, for as long as it is so marked. The
  End being ended reads Ending…; every held End says it is unavailable, stays
  focusable and keeps its name. The list's one status region carries Ending…
  and the failed check's notice ([the lists' status
  region](#ui-kit-google-approval-lists-additive-0460-4212)).
- `GoogleUnreadableApprovalCard` (`GoogleUnreadableApprovalCardProps`,
  `packages/ui-kit/src/google/GoogleUnreadableApprovalCard.tsx`): the card for
  a `google` request the client reads as neither a read nor a mail write
  (#5471), including one that names itself a read (#5483). Optional
  `children` (the raw input, drawn by the caller),
  `restored` (a "restored" chip in its head), `shortcuts` (`{ deny }`, the
  key printed after Don't allow), `onDeny()` and `unsent` (#5599: the last
  Don't allow never reached the host, for want of the request's turn, and the
  caller asked the host to send the request again; the card says so in an
  alert under Don't allow, which stays pressable). Its one decision is Don't
  allow, and it draws nothing that allows; without `onDeny` it cannot be
  pressed. Raw input wider than the card scrolls sideways inside it.

`@schlessera/brain-ui-react` adds no export name; three of its exported types
carry the read approvals:

- `BrainApi` (`listGoogleReadGrants`,
  `packages/ui-react/src/lib/api-client.ts`):
  `listGoogleReadGrants(sessionId)` resolves `{ grants: [{ id, operation,
  grantedAt, expiresAt, answeredCount, limit }] }`, with times in epoch
  milliseconds, and `endGoogleReadGrant(sessionId, id)` resolves
  `{ ended: boolean }`, where `false` means the grant had already lapsed.
- `ToolCall` and `SessionChat` (`googleReadAnswers`,
  `packages/ui-react/src/stores/chat-state.ts`): `ToolCall.approvalKind`
  includes `"google"`. The rest is display data only:
  `ToolCall.googleAnswer` (`{ choice, forSession? }`) is the owner's answer on
  a read card, `ToolCall.googleClosed` (`"answered" | "expired" |
  "unlisted"`) marks a card settled without an answer from this screen,
  `SessionChat.googleReadAnswers` (`GoogleReadAnswered[]`, oldest first) holds
  the reads the host answered without a card, and
  `SessionChat.googleGrantCallsSettled` (`string[]`) names the subagent calls
  whose result arrived after they caused a card answered "Allow for this
  session"; the grant list reads again on each. `ToolCall.approvalUnbound`
  (`true`, #5599) marks a pending card whose answer never left for want of its
  request's turn; a new announcement of the request clears it.

## Google settings (additive, #4218)

What Settings › Google's internal routes answer and take
([HTTP component](http.md#google-settings-additive-4218)). The routes carry
no compatibility guarantee; these exports type them.

`@schlessera/brain-ui-sdk/protocol` exports, from
`packages/ui-sdk/src/google-settings.ts`: `GoogleSettingsRead` (`GET
/api/google/status`: `{ account, endpoints, checking, policy, voice }`),
`GoogleSettingsAccountRead`, `GoogleScopeRead`, `GoogleRevocationRead`,
`GoogleEndpointRead` and `GoogleEndpointState` (`"unchecked" | "answered" |
"not_answered" | "refused"`), `GoogleEndpointCheckRead`,
`GoogleSettingsPolicyRead`, `GooglePolicyModeRead`,
`GooglePolicyProposalRead` (`{ turn_id, request_id, review }`), and the
disconnect's `GoogleDisconnectPreviewRead` and `GoogleDisconnectResultRead`
(#5124), all types only.

`@schlessera/brain-ui-sdk/tool-contracts` exports, from
`packages/ui-sdk/src/tool-contracts/google.ts`:

- `GOOGLE_POLICY_EDIT_SCHEMA` and `GooglePolicyEdit`: one control's change,
  the complete new value of one key: strict `{ modes: { read, reversible,
  irreversible } }`, `{ operations }`, `{ send_to }` or `{ hidden_labels }`,
  each checked by the policy schema's own rule for that key
  (`GooglePolicySchema`).
- Re-exported from `@schlessera/brain-common/internal/google-operations`, so a
  browser control refuses in place what the policy schema refuses:
  `GOOGLE_CLASS_MODES`, `GOOGLE_POLICY_BOUNDS`, `isGmailLabelId`,
  `parseGoogleAllowListEntry` and the type `GoogleAddressRefusal`.

`@schlessera/brain-common/internal/google-mcp` exports
`GOOGLE_MCP_ENDPOINTS`, each Workspace MCP server's fixed endpoint, which the
transport and Settings › Google both read (internal, no compatibility
promise).

## Google training warning (additive, #5127)

Brain's warning before a Google result first reaches a model provider the
owner has not confirmed, for this Google account, as one that does not train
on their data (ruling 7, Nov 30 Q7). What the host sends and accepts is in
[the wire component](wire.md#google-training-warning-additive-5127), and the
confirmation routes are in [the HTTP component](http.md#google-training-confirmations-additive-5127).

`@schlessera/brain-ui-sdk/tool-contracts` (re-exported from `/server` and
`/client`) exports, from `packages/ui-sdk/src/tool-contracts/google.ts`:

- `GoogleTrainingModelRecipient` (`GOOGLE_TRAINING_MODEL_RECIPIENT_SCHEMA`):
  strict `{ kind: "model", backend, origin, billing, vendor }`, where
  `backend` is a lowercase id, `origin` an exact `http(s)` origin, `billing`
  one of `GOOGLE_TRAINING_BILLING` (`"subscription"`, `"api"`, `"unknown"`)
  and `vendor` a lowercase provider-policy name or `null`.
- `GoogleTrainingRecipient` (`GOOGLE_TRAINING_RECIPIENT_SCHEMA`): a model
  recipient, or strict `{ kind: "voice", provider }`, where `provider` is one
  of `GOOGLE_TRAINING_VOICE_PROVIDERS` (`"gpt-live"`, `"gemini-live"`).
- `googleTrainingRecipientKey(recipient)`: the string a confirmation is stored
  under; every identity field takes part and `vendor` does not.
- `GoogleTrainingWarning` (`GOOGLE_TRAINING_WARNING_SCHEMA`): strict
  `{ request: "training", recipient: GoogleTrainingModelRecipient, account }`.
- The answer: `GOOGLE_TRAINING_PROCEED` (`"PROCEED"`) and
  `GOOGLE_TRAINING_ANSWER_SCHEMA`, strict `{ choice: "PROCEED" }`.
- `GooglePermissionInput` (`GOOGLE_PERMISSION_INPUT_SCHEMA`): a
  `GoogleReadApproval`, a `GoogleTrainingWarning` or, since #5126, a
  `GoogleNoteBody`, every payload a `google` card carries.
- `GoogleTrainingConfirmation` (`GOOGLE_TRAINING_CONFIRMATION_SCHEMA`): strict
  `{ id, recipient, account, confirmedAt }`, `confirmedAt` in epoch
  milliseconds.
- `GOOGLE_TRAINING_LIMITS` (`{ backendChars: 64, originChars: 2048,
  vendorChars: 64, accountChars: 320, idChars: 200 }`) and
  `GOOGLE_TRAINING_REFUSAL_REASONS` (`"training_unconfirmed"`,
  `"training_declined"`, `"training_recipient_unknown"`,
  `"training_record_unavailable"`).

On the backend seam (`GooglePermissionRequest`,
`packages/ui-sdk/src/server/backend.ts`), `GooglePermissionRequest.input` is
now a `GooglePermissionInput` or, for a Gmail write, a `GoogleMailApproval`,
and `/schemas` validates a `google` card's `input` as exactly one of
`GOOGLE_PERMISSION_INPUT_SCHEMA` and `GOOGLE_MAIL_APPROVAL_SCHEMA`.

`@schlessera/brain-ui-kit` exports `GoogleTrainingWarningCard`
(`GoogleTrainingWarningCardProps`,
`packages/ui-kit/src/google/GoogleTrainingWarningCard.tsx`): a required
`recipient` (`GoogleTrainingRecipientView`, `{ backend, vendor, origin,
billing }`) and `account`, and optional `answer` (`GoogleTrainingAnswer`,
`"proceed" | "decline"`), `closed` (`GoogleReadClosure`) and
`onAnswer(answer)`; and `trainingRecipientName(recipient)`, the name the card
gives the recipient.

`@schlessera/brain-ui-react` adds no export name. A `google` card whose input
is a training warning draws `GoogleTrainingWarningCard`, and
`ToolCall.googleAnswer.choice` (display only) is then `"PROCEED"` or
`"DONT_SEND"`, which is never sent.

`@schlessera/brain-ui-sdk/internal` adds `googleHistoryRefusal(reason)`
(`packages/ui-sdk/src/server/google-history-refusal.ts`, #5612), first-party
sharing under the internal entry's classification: the reviewed sentence
that says why a model request was refused because its chat holds Google
results, for each of `GOOGLE_TRAINING_REFUSAL_REASONS` and
`"inference_admission_unavailable"`, or undefined for any other reason.

`SessionCatalog` (`@schlessera/brain-ui-server/internal`, #5612) records a
handoff from what the destination inherited when it started:
`recordHandoff` takes a fifth argument, `inherited: HandoffProvenance` (the
source's Google marks and note prints, content-free), and the catalog gains
optional `handoffProvenance(sourceSessionId)`, which reads them,
`unlinkedHandoff(sessionId)`, which says whether a chat is a handoff
destination no write linked to its source, and
`recordUnknownHandoff(sessionId)`, which marks such a destination as holding
Google data from an account the host did not record.

## Google note rule (additive, #5126)

`@schlessera/brain-ui-sdk/tool-contracts` adds, for
[the note rule](mcp.md#the-note-rule-additive-5126) and its
[card](wire.md#google-note-card-additive-5126):

- `GOOGLE_NOTE_RUN_WORDS` (40): the longest verbatim run of normalised words a
  write may share with one Google content result's body before the owner is
  asked.
- `GOOGLE_NOTE_SOURCE_LINE`: the source line's format, as the fixed system
  brief states it.
- `GOOGLE_NOTE_LIMITS` (`{ pathChars: 1024, previewChars: 32768,
  previewParts: 64, fieldChars: 256 }`): the path, and the preview's
  characters, fields and field names.
- `GOOGLE_NOTE_CHECKS` (`["copy", "unverified"]`): what the card asks about.
- `GoogleNoteBody` (`GOOGLE_NOTE_BODY_SCHEMA`): strict `{ request:
  "note_body", check, path: string | null, words, preview, omitted }`.
  `words` is an integer of at least `GOOGLE_NOTE_RUN_WORDS`; `preview` is 1
  to 64 `{ field, text }` parts holding together at most 32,768 characters;
  `omitted` a non-negative integer.
- The answer: `GOOGLE_NOTE_BODY_ALLOW` (`"WRITE_ONCE"`) and
  `GOOGLE_NOTE_BODY_ANSWER_SCHEMA`, strict `{ choice: "WRITE_ONCE" }`.

`GooglePermissionInput` now includes `GoogleNoteBody`.

On the backend seam (`BackendBridge`, `packages/ui-sdk/src/server/backend.ts`),
the optional `googleNoteRule(write: { toolUseId, toolName, input })` resolves
null when the write may go on as given, or the refusal the model is told. A
backend asks it before a native write, an edit or a shell command runs, and
again on the input that will run whenever a permission answer or a rewrite
hook replaced it; a host without it leaves every write as before.
`applyBrain(input, sourceToolUseId?)` gains an optional second argument: the
runtime-issued id of the tool call the application carries out, which a card
the host raises for it names. Display correlation only, never authority; a
backend that leaves it out still applies.

`@schlessera/brain-ui-sdk/internal` adds `decodeCharacterReferences(text)`
(`packages/ui-sdk/src/server/character-references.ts`), first-party sharing
under the internal entry's classification: every HTML character reference
decoded once, closed or not.

`@schlessera/brain-ui-kit` exports `GoogleNoteBodyCard`
(`GoogleNoteBodyCardProps`, `packages/ui-kit/src/google/GoogleNoteBodyCard.tsx`):
a required `check` (`GoogleNoteCheck`, `"copy" | "unverified"`), `path`
(string or null), `words`, `preview` (`GoogleNotePreviewPart[]`, `{ field,
text }`) and `omitted`, and optional `answer` (`GoogleNoteBodyAnswer`,
`"write" | "decline"`), `closed` (`GoogleReadClosure`) and `onAnswer(answer)`.
A `GoogleNoteBody` without its `request` is its props.

`@schlessera/brain-ui-react` adds no export name. A `google` card whose input
is a note card draws `GoogleNoteBodyCard`, the write it shows included, in the
transcript, a step's drill-in and the Actions pane, and
`ToolCall.googleAnswer.choice` (display only) is then `"WRITE_ONCE"` or
`"DONT_WRITE"`, which is never sent.

## Per-review line-comment counts (additive, 0.45.0, #4147)

`@schlessera/brain-ui-sdk/tool-contracts` adds the optional, nullable
`line_comments` field to `GITHUB_REVIEW_SCHEMA` (and so to `GithubReview` and
every payload and detail page that holds a review), and
`GITHUB_LIMITS.reviewComments` (100). Shapes and the counting rules are in
[the MCP component](mcp.md#per-review-line-comment-counts-additive-0450-4147).
No existing export changes.

## GitHub detail-page types (additive, 0.45.0, #3796)

`@schlessera/brain-ui-sdk/tool-contracts` (re-exported from `/server`) adds
the item and page types the internal
[GitHub detail route](../http-api.md#github-detail-pages-internal-0450-3796)
returns: `GITHUB_DETAIL_PARTS` with `isGithubDetailPart` and the
`GithubDetailPart` type, `GITHUB_DETAIL_PAGE_SIZE` (30),
`GITHUB_REVIEW_COMMENT_SCHEMA`, `GITHUB_CHANGED_FILE_SCHEMA` with
`GITHUB_CHANGED_FILE_STATUSES`, `GITHUB_CHECK_RUN_SCHEMA` with
`GITHUB_CHECK_CONCLUSIONS`, `GITHUB_DETAIL_PAGE_SCHEMA` (one page per part, in
the existing comment, review and commit types and the three new ones),
`GITHUB_DETAIL_ERROR_SCHEMA` (the tools' error plus a nullable `reset_at`) and
`GITHUB_DETAIL_ERROR_RESPONSE_SCHEMA`, and the matching types
`GithubReviewComment`, `GithubChangedFile`, `GithubCheckRun`,
`GithubDetailPage` and `GithubDetailError`. Text GitHub users wrote is marked
untrusted as in the tool payloads. The route's raw path and payload stay
internal; these exports are the types a client binds to. No existing export
changes.

## Package entry points

**Breaking pre-1.0 export curation (#534, ruled on #343 question 1).** Each
`@schlessera/brain-*` package's ordinary entry points (`.` and its documented
subpaths) export only the supported API. That API includes every type reachable
through a public signature, exported by name or not, and the documented
behavior. A member tagged `@internal` in its own JSDoc is excluded, as a
private member is.

Entry points named `/internal` (`@schlessera/brain/internal`,
`@schlessera/brain/internal/graph`, `@schlessera/brain/internal/apify` (additive, #3162),
`@schlessera/brain/internal/read-definitions` (additive, #4325: the read tools' static definitions, loading no database),
`@schlessera/brain-apify/internal` and `@schlessera/brain-apify/internal/catalog` (additive, #3162; moved out of `brain-common` by #5256),
`@schlessera/brain-host-runtime/internal` (#5256),
`@schlessera/brain-common/internal/module-settings-fields` (additive, #4716),
`@schlessera/brain-scrape/internal`, `@schlessera/brain-render-template/internal`,
`@schlessera/brain-ui-kit/internal`, `@schlessera/brain-ui-sdk/internal`,
`@schlessera/brain-ui-sdk/internal/client`, `@schlessera/brain-ui-server/internal`,
`@schlessera/brain-geo/internal` and the two backends' `/internal`)
are first-party implementation sharing with no compatibility guarantee. Use
them only with the same lockstep version, if at all.

**Breaking pre-1.0 narrowing (#1053).** The surfaces #534 left public because
a public declaration reached them, or because their classification was
uncertain, follow a maintainer ruling per item:

- **`WsHost`** (`@schlessera/brain-ui-server`) stays public as the type of
  `BrainUiApp.wsHost`, which `createApp` constructs. Its supported members are
  the resolved configuration (`brainPath`, `askUserFormLimits`, `appName`,
  `turnTimeoutMs`, `maxConcurrentSessions`, `observability`), the backend
  `registry` and `close()`. Its connection, client-set, catalog, turn,
  activity, inbox, draft, label and classification members are `@internal`,
  as are `WsHostOptions.catalog`, `classifier`, `activity`, `inbox`,
  `inboxTools`, `toolPermissions` and `drafts`. `SessionCatalog` and `createSessionCatalog`
  move to `@schlessera/brain-ui-server/internal`: a custom session catalog is
  no longer supported.
- **ui-react's store hooks** (`useChatStore`, `useFileStore`, `useShareStore`,
  `useUIStore`, `useVoiceStore`) stay public for deployment shells, typed as
  `ShellStoreHook<View>`: a selector, plus `getState()` and `subscribe()` on
  the default root, over `ChatShellState`, `FileShellState`, `ShareShellState`,
  `UIShellState` and `VoiceShellState` (the
  [ui-react README](../../packages/ui-react/README.md#store-hooks) lists their
  fields). `setState` is no longer typed. `activeChat` and `anyStreaming` take
  `ChatShellState`; `hasPendingShare` takes `ShareShellState`, and
  `ShareIntakeState` is no longer exported. The zustand state shapes
  (`ChatState`, `UIState` …) leave the surface, and so does
  `BrainUiServices.stores` (now `@internal`), which carried them.
- **Kept as documented API:** core's `repoRelativePathSchema`, for module
  config schemas ([canonical consumer configuration](#canonical-consumer-configuration));
  Claude's `MEASURED_RUNTIME`, the measured Claude Code and agent SDK pair
  ([backend guide](../extending/agent-backends.md)); jobs' `runScrape`, the
  direct scrape fallback ([jobs README](../../packages/module-jobs/README.md#what-a-scrape-reports)).
- **Moved to the owning package's `/internal` entry:** core `collectStats` and
  its `CollectStatsOptions` (`BrainStats` and `StatsThresholds` stay public as
  the result shape); the SDK's bridge-tool handlers (`handleAskUser`,
  `handleAskUserForm`, `handleAskUserList`, `handleAskUserRank`,
  `handleGetCurrentLocation`, `handleQueryActivity`, `handleRequestImageMask`,
  `handleShowBlock`, with `ImageMaskHandlerOptions` and
  `LocationHandlerOptions`), `wrapCommand` and `execWrapperSpawnOptions` from
  `/server`; `describeRetry`, `canonicalModelId` and `resolveThinkingLevel`
  from every SDK entry (to `/internal`, and browser-safe to
  `/internal/client`); `createToolRendererRegistry` from `/client`,
  `pruneStoredShares`, `ShareTargetError`, `isShareTargetRequest` and
  `handleShareTargetRequest` from `/share-target` (to `/internal/client`;
  `registerShareTarget` and `readShareLaunchParams` stay); the kit's `TOKENS`,
  `LIGHT_TOKENS`, `canvas` and their `TokenName` key type; render-template's
  `applyExportLinkPolicy` and `protectExportLinkDestinations`; geo's
  `MAX_ROUTE_BYTES`, in the new `@schlessera/brain-geo/internal`.

**Breaking pre-1.0 (0.45.0, #5256): the host runtime package.** The Linux
worker sandbox and launcher, the maintenance worker, the egress proxy, the
provider and inference relays and the root-owned native Btrfs storage service
ship in `@schlessera/brain-host-runtime`, which builds on the SDK
([the package split](../decisions/daemon-rule-package-split.md), maintainer
Re-ruling 7). Its ordinary entry exports `handleRequestImageMask` and
`ImageMaskHandlerOptions`, `@experimental` until 1.0, which leave
`@schlessera/brain-ui-sdk/server` under the
[maintainer's ruling on #5256](https://github.com/schlessera/brain-kit/issues/5256#issuecomment-7390799303)
(option A): a mask beside a scratch draft may be checked by `git check-ignore`
in a sandboxed maintenance worker, which is host runtime. Its behaviour is
unchanged. It is the one bridge tool a backend cannot build from `/server`
names alone. The `brain-native-store` bin moves with the service: install
`@schlessera/brain-host-runtime`, not `@schlessera/brain-ui-sdk`, to run it.
The runtime's first-party names move from `@schlessera/brain-ui-sdk/internal`
to `@schlessera/brain-host-runtime/internal`, apart from the type
declarations the SDK's own `@internal` and `@experimental` fields name
(`WorkerSandbox`, `WorkerStartupView`, `MaintenanceHost` and what they
reach), which stay in the SDK and are re-exported by the host runtime.

**Additive (0.45.0, #5256): the rest of the shared backend toolkit.** Under
[the toolkit rule](../decisions/backend-authoring-toolkit.md) (a helper both
shipped backends import is public; one backend's helper lives in that
backend), what both backends still imported from
`@schlessera/brain-ui-sdk/internal` is public and `@experimental` until 1.0:

- on `@schlessera/brain-ui-sdk/server`: `describeClient`,
  `promptPrefixFingerprint`, `sessionPromptContext`,
  `sessionPromptContextLocation` and `SessionPromptFacts`, `sessionReplay` and
  `sessionReplayLocation`, `projectConversationGuidance`,
  `toolAdmissionSafety`, `safetyAdmissionRefusal`, `AdmissionSafety`,
  `AdmissionSafetySnapshot` and `AGENT_INFERENCE_CREDENTIAL_ENV`;
- on `@schlessera/brain-host-runtime`, the worker-execution and
  sandbox-policy helpers: `compileWorkerCommandPolicy`, `denyWorkerCommand`,
  `requestPolicyPermission`, `workerCommandPolicyNote` with
  `CompiledWorkerCommandPolicy`, `WorkerCommandPolicy` and `WorkerCommandRule`,
  and `workerExecHelpers`, `workerProviderCredentials`,
  `workspaceWriteRefusal` and `RTK_WORKER_ENV`.

Their behaviour is unchanged. They leave `/internal`, which carries no
compatibility promise, as do the `/internal` copies of `handleTurnTemp`,
`TurnTempPurgeRecord` and `TurnTempAccess`, already public on `/server`. The
Claude backend's display-title helper `stripHostContextFromTitle` moved into
that backend. A test (`packages/ui-sdk/tests/backend-toolkit.test.ts`) fails
when a name on the SDK's `/internal` is imported by both backends, or by one
backend alone without the SDK, the host server or the host runtime sharing it.

**Additive (0.45.0, #5256): cache-free frontmatter parsing for modules.**
`@schlessera/brain/module` exports `parseFrontmatter` with
`FrontmatterParseOptions` and `ParsedFrontmatter`, the parser every package
uses, which never reads or writes gray-matter's process-wide cache. The
first-party modules use it instead of `@schlessera/brain-common`.

**Additive in 0.42.0 (#1703):** `/server` exports `handleTurnTemp`,
`TurnTempAccess` and `TurnTempPurgeRecord` for the scoped usage/purge tool.
Its input contract is exported alongside the other bridge contracts; the
handler's access capability names the admitted allowance, held root,
scratch, excluded/kept directories and already-linked answer text. Each
purge reports its outcome through the supplied record callback.

**Additive: the shared backend toolkit (#1399, ruled on #1345).** What both
shipped backends need to give the host the same behavior and security posture
is public on `@schlessera/brain-ui-sdk/server`, each declaration tagged
`@experimental` until 1.0: the bridge-tool handlers (`handleAskUser`,
`handleAskUserForm`, `handleAskUserList`, `handleAskUserRank`,
`handleGetCurrentLocation`, `handleQueryActivity`, `handleShowBlock`, with
`LocationHandlerOptions`) and `BRIDGE_TOOL_POSTURE`; the exec wrapper
(`wrapCommand`, `validateExecWrapper`, `EXEC_WRAPPER_ENV`, `EXEC_KILLER_ENV`);
the subprocess environment filter (`filterSubprocessEnv`,
`parseSubprocessEnvExtra`, `SubprocessEnvAudience`); the lock keys
(`BRAIN_LOCK_KEY`, `bashLockKey`); `describeRetry`, `resolveThinkingLevel`,
`assertLoadedSdk`, `rtkRewriteCommand`; and the bundled
`DEFAULT_CONFIRM_BASH_PATTERNS`, whose entries may still evolve as a documented
user-visible change. Their behavior is unchanged; they leave
`@schlessera/brain-ui-sdk/internal`. Helpers only one backend, or the host and
one backend, import stay internal (`bashCommand`, `SUBPROCESS_ENV`,
`execWrapperSpawnOptions`, `GIT_LOCK_KEY`, `canonicalModelId`). The
[toolkit record](../decisions/backend-authoring-toolkit.md) has the inventory.

**Additive: ui-react share and stats exports (#1382).** For shells that
assemble their own surfaces around ui-react, the `@schlessera/brain-ui-react`
root now exports the share pipeline (`shareMarkdown`, `renderBlockHtml`,
`buildDiagramShareOptions`, `inlineMermaidDiagrams`), `splitFrontmatter` with
`FrontmatterSplit`, and the `/stats` command's `runStats`. The project
website's demo uses exactly these, so it builds from the public entry instead of
from ui-react's source tree.

**Additive: `ChatMessage.attachmentFiles` (#3155).** A user message in
ui-react's chat store may carry `attachmentFiles?: AttachmentFile[]`: the
composer originals it named in `chat_message.attachmentRefs`, from the
optimistic send or from `SessionHistoryMessage.attachmentFiles` on replay. It
lists the stored originals only. It says nothing about which of their contents
the agent read, and a reader must not infer a read state from it.

**Additive: `AppErrorBoundary` (#1377).** `@schlessera/brain-ui-react` exports
`AppErrorBoundary` and `AppErrorBoundaryProps` (`children`, plus a `reload`
hook for tests). A shell wraps its whole tree in it, providers included, so a
render error outside a page shows a reload screen instead of a blank app. The
page-level boundary inside `AppShell` needs nothing from the shell.

**Additive: `IconButton` and `TextButton` (#1379).** `@schlessera/brain-ui-kit`
exports two native `type="button"` primitives and their props. Both forward
refs and `data-*` hooks, support native disabled and disclosure ARIA, and use
kit focus/hover paint. `IconButton` supplies mute/danger/overlay tones and
28px small controls that grow to 44px under a coarse pointer. `TextButton`
supplies link/meta/inherit tones, with a 44px standalone target or inline reach.
This is a minor addition; existing button APIs are unchanged.
**Additive: the module-authoring entry `@schlessera/brain/module` (#1397,
ruled on #537).** The helpers a module needs to touch the brain's files the
way core does, `@experimental` until 1.0: path containment and atomic writes
(`safeResolve`, `resolveWritable`, `writeFileSafely` with
`WriteFileSafelyOptions`, `WriteRefusedError`, whose `code` is `"EEXIST"` when
a name may not be replaced); the scratch area (`SCRATCH_DIR`, `scratchName`,
`writeScratchFile`, `assertScratchWritable`, `isInScratch`, `isWriteRefusal`,
`pruneScratch` with `ScratchReport`, `ScratchRemoval` and `ScratchFailure`);
frontmatter and generated regions (`splitFrontmatterBlock`,
`rewriteGeneratedRegion`, `inertGeneratedText`); the taxonomy, corpus walk and
index registry (`buildTaxonomy`, `getMarkdownFiles`, `runRegistry` with
`RegistryRun` and `RegistryProblem`, and `ValidationIssue`); and completion
providers (`resolveCompletionProvider`, `geminiCompletions` with
`GeminiCompletionConfig`, `GEMINI_FLASH_MODEL`). `CommandContext` gains an
optional `completions`, the brain's `completions` config block as written, so
a module command resolves the configured provider instead of reading core's
process context. First-party modules import this entry and never
`@schlessera/brain/internal`. Index reads stay behind `ctx.queries` and
`@schlessera/brain/queries`. The `/internal` entry keeps the same names for
the first-party packages that still import them.

<a id="strictest-path-containment-answers-breaking-before-10-0450-3422"></a>
**Breaking before 1.0: strictest path containment answers (0.45.0, #3422).**
`safeResolve(root, rel)` and `resolveWritable(root, rel)` take a path relative
to the brain root. They return its canonical path, or `null` for any of these:

- an absolute `rel`, even one inside the root;
- a `..` segment, even one whose result would stay inside;
- `:` or `\` in a segment, or a NUL;
- a dangling symlink, wherever it points;
- a path whose existing components do not all stay inside, such as one that
  leaves through one link and comes back through another;
- a root whose realpath fails.

Before 0.45.0, core accepted an absolute path inside the root and a `..` that
stayed inside. It also followed a dangling link to an inside target and checked
only the final path. A caller holding an absolute path passes it relative to
the root's realpath.

The CLI keeps accepting absolute path arguments inside the brain
([maintainer ruling](https://github.com/schlessera/brain-kit/pull/3465#issuecomment-6602766385)).
Before resolving one, it converts it with the new, additive
`brainRelativeArgument(root, arg): string`, also exported from
`@schlessera/brain/module` for module commands. An absolute argument lexically
under the root as given or under its realpath becomes repo-relative (`.` for
the root itself). Any other argument comes back unchanged, so `safeResolve`
still refuses an absolute path outside the brain and one with a `..` segment.
The converted path still goes through `safeResolve`, so an absolute path
through a symlink that leaves the brain is refused. The arguments it covers:

- `brain read`, `archive` and `process` `<path>`;
- `import --stamp`;
- `render` `<path>` and `--out`;
- `eval --out`;
- `geo` track paths, `--compare`, `--along` and `map --out`;
- `okf export --out`;
- `image --out`, `--ref` and `--mask`;
- `diagram export|build` `<path>` and `--out`;
- `travel photo --to`, and `travel route` `<file>` and `--to`.

**Additive frozen configuration root (#2848).** `@schlessera/brain/module`
exports `configurationRoot(root: string): string`. When `root` equals the
trusted worker's `BRAIN_WORKER_DATA_ROOT` and `BRAIN_WORKER_CONFIG_ROOT` is
set, it returns the configuration root; otherwise it returns `root` unchanged.
Module configuration reads use this view while content reads use the data
root. Jobs scoring reads both `settings/jobs.json` and relative criteria
Markdown from this frozen view. This addition ships in a minor.

<a id="module-state-area"></a>

**Additive module state area (0.45.0, #3380).** `CommandContext` gains an
optional `stateDir(): string`. Core's CLI always provides it to a module
command: it returns `<root>/.brain-ui/modules/<module-name>/`, the module's
durable state directory, creating it (mode `0700`) on first call, together
with `.brain-ui/modules/.gitignore` (`*`) when that is absent. `root` is the
brain root the CLI resolved, which inside a trusted worker is
`BRAIN_WORKER_DATA_ROOT`. A symlink at `.brain-ui`, `.brain-ui/modules`, the
module's directory or that `.gitignore` refuses with `ModuleStateError`; a
module name outside `^[a-z0-9][a-z0-9-]{0,63}$` refuses the same way.
`@schlessera/brain/module` exports the same rule as `MODULE_STATE_DIR`
(`".brain-ui/modules"`), `moduleStatePath(name)` (brain-relative, no disk
access), `moduleStateDir(root, name)` and `ModuleStateError`. The path is part
of the module contract: a scheduled module job keeps durable state there, and
in a maintenance worker it is published back through output staging after
each run like any other brain write, so the next run reads it.

**Read-only host writes from a module command (0.45.0, #3380).** When a module
command throws an `EROFS` error whose `path` lies outside the brain root (or
has no path), the CLI exits 2 with a `ModuleReadOnlyPathError` message on
stderr instead: it names the path, the module and its state area, and, when
`BRAIN_WORKER_DATA_ROOT` is set, the host execution boundary. An `EROFS`
inside the brain root keeps the existing `read_only_brain` refusal. No JSON
shape changes. The cron runner adds a `[cron-run]` line and prefixes the
recorded error with the same explanation when a worker job exits nonzero with
an unexplained `EROFS` or "read-only file system" in its stderr.

<a id="module-repositories"></a>

**Additive module repositories (0.45.0, #3380).** A module's config block
accepts an optional core-owned `repositories: string[]`, removed before the
module's `configSchema` sees the block, like `enabled`. Each entry must be an
`https://` URL (or a loopback `http://` URL) with no credential, query,
fragment or dot segment; at most 16 are allowed, and duplicates collapse. An
invalid list is a load error for that module. `LoadedModule` gains the optional
`repositories` field, and `brain module list --json` reports it on every
configured module (see the [CLI component](cli.md)). The list is a request:
`@schlessera/brain-ui-server`'s cron runner fetches a repository for a module
job only when the operator's `BRAIN_UI_MODULE_REPOSITORIES` names it too. That
allow-list is read from the runner's host environment, is never forwarded to a
job, and compares repositories by origin and path, ignoring a trailing `/` or
`.git`. The runner maps a job named `<module>-<entry>` to its module through a
credential-free `brain module list --json`, matching both the name and the
entry's `brain …` command. A job whose module asks for a repository the list
does not allow, or whose fetch fails, is refused before it starts: it exits 1,
its `cron_runs` error names the repository and the setting, and nothing is
fetched for it. A granted repository is fetched into a host-private bare mirror
beside the sync mirror by the sync transport, with `BRAIN_UI_SYNC_GITHUB_TOKEN`
(else `GITHUB_TOKEN`) sent only to `https://github.com`. The job's worker gets
the mirror read-only and `url.file://<mirror>.insteadOf` rewrites for the
URL's plain, `/`, `.git` and `.git/` spellings. It never receives a Git
credential. The crontab layout is unchanged.

<a id="module-github-relay"></a>

**Additive module GitHub relay (0.45.0, #4259).** A module job granted a
`https://github.com/<owner>/<repo>` repository above also gets
`BRAIN_MODULE_GITHUB_SOCKET=/run/brain-github/github.sock` in its maintenance
worker: a per-run Unix socket bound read-only from a private server-owned
directory, alive only for that run. HTTP requests to it are relayed to
`https://api.github.com` with the host's `BRAIN_UI_MODULE_GITHUB_TOKEN` (no
fallback), never following a redirect. Relayed: `GET /repos/<owner>/<repo>/…`
for a granted repository; `POST /graphql` with `{ query, variables?,
operationName? }` when the query is one query operation whose only root field
is `repository(owner:, name:)` naming a granted repository and no field below it
selects another repository, owner or account by name (nested traversal is
otherwise bounded by the token's scope); and, only where
the operator's `BRAIN_UI_MODULE_GITHUB_WRITES` enables them for that repository,
`POST /repos/<r>/issues/<n>/comments` with exactly `{ body }` (`issue_comment`)
and `PATCH /repos/<r>/issues/<n>` with `{ state, state_reason? }`
(`issue_state`). Every other request is refused before anything leaves the
host, with `{ message, brain_relay_refusal }` and status 400, 403, 413, 429 or
503 (`unavailable` without the token). A forwarded call fails with 502 after
GitHub answers or fails to: `redirect` (never followed), `response_too_large`
or `upstream_unreachable`. A call beyond 8 in flight is refused with 503 `relay_busy` before anything is
read, and a call that arrives after the run ended, while calls in flight settle
for up to 10 seconds, with 503 `relay_stopped`. Request bodies are bounded at 1 MiB, responses at 16 MiB and calls at 500
per run. The response keeps GitHub's status,
body and `content-type`, `link`, `etag`, rate-limit and request-id headers. Each
forwarded write is a `github_write` event on the job's Activity root span:
`{ repository, operation, number, status }`, with `status: 0` when the request
was sent but its answer was lost. Neither setting reaches a job.

**Additive protected scratch retention (#1743).** The existing module helper
`pruneScratch(root, now?, options?)` accepts optional
`options.protectedPaths: readonly string[]`. These brain-relative or absolute
paths add retention for exact targets, descendants and ancestors during this
prune, including empty protected directories. Omitting them preserves the
existing age/byte cleanup. They cannot weaken durable conversation pins or
explicit `pinnedPaths`; protected bytes still count toward reported size and
overage. Hosted mask applications supply their frozen admitted protection,
without reading another policy or changing existing approval authority. This
optional module-helper parameter ships in a minor; its public signature report
is updated with it.

**`Overlay`, document layers and palette semantics (#1378; pre-1.0 minor).** `@schlessera/brain-ui-kit`
exports `Overlay`, `OverlayProps`, `OverlayVariant`, `OverlayCloseReason`, `z`
and `LAYERS`. The controlled primitive supplies sheet, dialog, fullscreen and
panel variants with dismissal reasons, focus management and inert background.
Its optional `surfaceRef` lets adapters reset destination scroll and focus;
non-modal titled panels expose a script-focusable destination heading. Panels
keep their header X under `closedBy="none"`; that value suppresses Escape,
native close requests and scrim taps. Sheets and dialogs remove their drawn
close control under `none`.
`BottomSheet` optionally draws a dismissal control. CommandPalette no longer
carries dialog semantics (`role="dialog"` and `aria-modal`); wrap it in
`Overlay` to supply modal semantics and focus management. It now renders a
named group; its pixels and callbacks are unchanged.

**Additive: transcript detail linkage (#3179).** `OverlayProps.id?: string`
sets the native dialog/panel id so a trigger's `aria-controls` identifies the
activated overlay. Existing callers and dismissal/focus behavior are unchanged.
The closed `TranscriptQualifiers` and `TranscriptSymbols` components live only
on the first-party `/internal` entry and add no supported extension seam.

**Additive: bounded sheet swipe dismissal (#1433).** `OverlayCloseReason` gains
`"swipe"`. Callers branching on the close reason must handle `"swipe"`.
Existing reasons keep their meaning and all props are unchanged, so this is a
minor addition. Touch and pen can dismiss the topmost sheet (or a centred
dialog below 900px) from its non-interactive top 56px, only under
`closedBy="any"`. Body and mouse gestures never dismiss. The D54
[gesture ruling](../decisions/design-kit/overlays.md) defines thresholds,
bounded resistance, cancellation and reduced motion. `onClose` requests
dismissal once; the caller still owns `open` and the focus policy. Ineligible
sheets rubber-band at most 12px without requesting dismissal. Dictation maps a
swipe to Stop, keeping the words for review; draining blocks it.

Before 1.0, the versioning rules above apply. From 1.0, removing, renaming or
retyping an ordinary export or a type its signatures reach, or changing its
documented behavior, requires a major version; additions ship in minors.
`api-report/` records every entry point's names and every public export's
signature with the types it reaches, and the packaging check holds the built
declarations to the same names. The removed and moved names, with migration
paths, are listed in [the boundary decision](../decisions/public-export-boundary.md#migration).

Lineage: this is the public successor of the `INTEGRATION.md` that lived in
the private brain's `scripts` directory; shapes are unchanged unless marked.

<a id="interactive-main-model-identity-additive-2037"></a>

## Interactive main-model identity (additive, #2037)

`ProviderInfo.model?: string` carries only the explicitly configured main-model
id. An absent value means the runtime chooses it; a profile id is not a model.
The additive server-only `BackendActivityEvent` variant
`{ kind: "main_model", model: string, sessionId: string }` reports the executing
main model through the current `startTurn` bridge. Claude uses root initialization
identity, excluding helper/subagent initialization; Pi uses the runtime session's
model. Per-model usage never selects the interactive or voice main model.

The host admits the journal before executing the backend. Known configured
identity populates admission metadata; runtime identity binds only the correlated
active turn's summary. Cancelled/finished turns and stale bridges from resumed
turns cannot bind. Concurrent sessions retain independent identity. Subsequent
governance events use the identity known at emission. Earlier null snapshots stay
null in storage and all reads/exports; binding does not amend or enrich them, and
historical turns are never backfilled. Pre-runtime refusals remain unknown unless
the resolved profile explicitly supplies a model. Nullable governance field shapes
are unchanged. This additive public interface requires a minor release.

<a id="explicit-autonomous-backend-turns-675"></a>

## Explicit autonomous backend turns (#675)

The optional server-only `StartTurnRequest.autonomous` request is additive. It
contains `{ origin: "autonomous", persistence: "none", allowedTools: string[],
systemPromptAppend: string }` selected by server code. It requires the enforced
no-grant posture and synchronous `BackendBridge.checkpointPermission`. It rejects
resume, invalid mode declarations and unsupported backends before runtime work.
`BackendCapabilities.autonomous?: boolean` advertises this specific turn support;
it does not advertise containment or enable autonomous dispatch.

Ordinary requests retain their persistence and `session_info`/terminal semantics.
Autonomous requests save no SDK session/history and advertise no interactive
session. Their runtime id reaches Activity via the additive
`BackendActivityEvent` variant `autonomous_identity`, and scopes content/result
frames internally. Exactly one terminal result ends an established runtime turn;
pre-identity failures may end on a bare error. Principal revocation aborts work
visibly. No client/model wire payload selects this mode or its authority.

The additive server-only `BackendActivityEvent` variant `autonomous_usage`
contains `{ usage: TurnUsage, atToolBoundary: boolean }`: cumulative usage of
completed top-level responses and whether the restricted sequential runtime is
still at that response's tool-execution boundary. It never claims a whole-turn
invoice and adds no client frame. Claude counts Messages API `message_stop`
receipts; pi counts completed assistant `message_end` receipts, excluding aborted
and error answers. Server checkpoint settlement uses these receipts as described
in the [budget guide](../inbox-budget.md). Backends without this optional reporting
retain conservative missing-receipt settlement.

The additive server-only `BackendActivityEvent` variant `worker_cleanup`
(#3815) contains `{ state: "retrying" | "resolved", bytes, turnTempBytes,
errorClass?, message? }`. Both backends report retained cleanup allowances and
their confirmation, including after a turn ends. The host records these as
`worker_cleanup` Activity events on the original run without changing its
terminal outcome. They never enter provider history and add no client frame.

The additive server-only `BackendActivityEvent` variant `resource_limit`
(#1660) contains `{ limits, fatal }`: each new host resource-limit hit of the
turn's worker, `{ limit, source, value, events }`, reported next to the step
that caused it, and once more with `fatal: true` when a limit ended the worker.
Both shipped backends report it and fail such a turn with
`worker_resource_limit`. The host records it on the run's root span and as a
`resource_limit` governance event (#1651)
([wire](wire.md)). It adds no client frame.

The additive server-only `BackendActivityEvent` variants `policy_block` and
`policy_confirm` (#1661) contain `{ toolUseId, payload }`. The payload names the
Bash tool/input, truncation, original policy-file rule index/pattern/reason and
captured policy hash; confirmation also records its approved, declined,
cancelled, timed-out or host-stopped (#4565) decision. Both adapters report these through the existing
Activity callback. The host supplies turn/session/actor/profile attribution and
keeps the validated governance receipt after Activity detail pruning. They add
no client frame and confer no execution authority.

The Activity origin vocabulary adds `"autonomous"` for spans and run rollups.
The SDK schemas accept it, and existing origin filtering selects these runs
without including interactive or cron work. Runtime identity, usage and principal
attribution remain recorded; unknown prices retain their existing unknown meaning.
The synchronous synthetic bridge captures escalation data before no-grant denial
and aborts without parking. Durable Action transitions, reservation admission,
containment and full-system enablement remain separate gated tasks.

<a id="turn-temp-promotion-additive-1655"></a>

## Turn-temp promotion (additive, #1655)

`StartTurnRequest.turnId?: string` is the host's identity for the turn. A
backend names per-turn artifacts with it; without it, the backend mints its own.
The shipped server sets it on every interactive and voice turn.

Two server-only `BackendActivityEvent` variants report what happened to a file
an answer linked in turn temp, once the worker has exited. `promotion` carries
`{ source, destination, bytes, originalLink, rewrittenLink }`: the file was
copied to `destination`, brain-relative below
`.brain/scratch/turns/<turnId>/`, and the stored answer now links
`rewrittenLink`. Its optional `aliases` (additive, #1698) lists every other
destination the answer wrote for the same file, each as `{ originalLink,
rewrittenLink }`. `promotion_refused` carries `{ source, originalLink, reason,
bytes, limitBytes }`, with `reason` a `TurnTempPromotionRefusal`
(`file_too_large`, `turn_too_large`, `not_regular_file`, `symlink`,
`multiple_links`, `missing`, `io_error` or `scratch_unavailable`); the answer
keeps the link as written. The host stores both as the governance events of the
same names ([http-api.md](../http-api.md), "Governance event kinds"), without
`aliases`, and shows no marker in the chat. For each `promotion` it sends the
turn's clients the rewritten links
([wire](wire.md#promoted-links-additive-1698)), so the open conversation
matches the stored answer.

<a id="autonomous-admission-configuration-additive-678"></a>

## Autonomous admission configuration (additive, #678)

`ServerConfig.inbox.budget?` adds `{ spendUsd: number, turns: number,
emergencySpendUsd: number, emergencyTurns: number, timeZone: string,
unpricedUsdPerToken: number }`. It remains optional for embedded configurations.
`resolveServerConfig()` supplies defaults of 5 USD, 0 operations, zero emergency
capacity, UTC and 0.01 USD per unpriced token. The six `BRAIN_UI_AUTONOMOUS_*`
environment settings and validation are specified in [the budget guide](../inbox-budget.md).
Omission or zero turns cannot enable autonomous dispatch.

The cap governs new admissions against charged spend plus active conservative
reservations; observed overruns are retained. It is not a provider-enforced
invoice ceiling. One separately dispatched model-bearing operation counts one
turn. Actual billing evidence, unknown-cost charging, frozen admission days and
crash recovery follow the [async decision](../decisions/async-collaboration.md#scheduling-budgets-and-evidence).
The reservation ledger is internal operational storage. Existing HTTP, wire,
SDK turn-request, CLI/MCP and content-index shapes remain unchanged; full-v1
containment and system proof still gate production dispatch.

<a id="restricted-autonomous-containment-additive-676"></a>

## Restricted autonomous containment (additive, #676)

`AutonomousTurnOptions.containment?: "restricted"` asks a backend to run the
turn inside the restricted envelope for untrusted execution: a private network
namespace with only loopback, an explicit read envelope instead of the host
root, no ambient project configuration, and inference only through a
server-owned relay that holds the credential. `BackendCapabilities.restrictedAutonomous?: boolean`
advertises that support and is only meaningful with `autonomous`.
`assertTurnPosture` gains an optional third argument, `supportsRestricted`
(default `false`); with it false, a turn that requests containment rejects with
`BackendRequestError` before runtime work rather than running uncontained.

`runAutonomousTurn` always requests containment and refuses a backend without
the capability. Both first-party backends advertise it. A restricted turn also
refuses with `BackendRequestError` when its profile's credential cannot be held
by the relay: a Claude subscription profile without `CLAUDE_CODE_OAUTH_TOKEN`,
or a pi profile without an API key for an `anthropic-messages`,
`openai-completions` or `openai-responses` provider. A host that cannot
establish the envelope refuses with `failure.errorClass = worker_host_unsupported`.
An autonomous request without `containment`, such as a handoff summary, keeps
its existing meaning. No wire, HTTP, CLI or MCP shape changes, and nothing
dispatches autonomous work in production.

<a id="interactive-priority-and-cooperative-autonomous-yield-additive-687"></a>

## Interactive priority and cooperative autonomous yield (additive, #687)

`KeyedLockAcquireOptions` adds optional `priority` (`"interactive"` or
`"autonomous"`), `signal`, `onYield(key)` and `yieldAfterMs`. Ordinary callers
remain interactive; equal-priority waiters remain FIFO. Interactive waiters
precede queued autonomous work. Cancellation removes a waiting acquisition;
it never forcibly releases an executing body. `createKeyedLock()` optionally
accepts clock/timer functions for deterministic verification.

`AutonomousTurnOptions` adds optional synchronous `onYield(key)`,
`yieldAfterMs` and `completedToolCalls` (readonly `{ toolName, input }` execution
receipts). Both first-party backends notify once per turn after continuous
same-key interactive contention, checkpoint before abort, then unwind their
actual writers. Different keys do not yield. Completed receipts only restrict
replay; they confer no capability and never bypass the current authority gate.
`isCompletedAutonomousToolCall()` compares exact JSON calls independently of
object property order. A fresh attempt has no runtime transcript replay.

`ServerConfig.inbox` adds optional `maxAutonomousRuns` and `yieldAfterMs`.
`MAX_AUTONOMOUS_RUNS` defaults to two and requires a positive integer;
`BRAIN_UI_AUTONOMOUS_YIELD_AFTER_MS` defaults to 20000 and requires a positive
integer below the normal 30000 ms interactive denial bound. Interactive WS
capacity remains separately reserved. Pool admission occurs atomically with
budget reservation/claim and counts operations, including batches. Yield
preserves spent turns and observed cost, releases unused conservative reserves
after unwind, and recovers work within its existing attempt limit. Exhaustion
leaves failed work and one durable dead-letter Action. Recovery retains
checkpoint and completion receipts in the operational UI database.

These server-only additions do not enable production dispatch or change client
wire, CLI/MCP, content-index or frontmatter contracts. Cooperative unwind must
finish before the interactive wait bound; a lock is never handed to another
writer while the first body can still write. Semantically different tool inputs
are evaluated as new calls under current authority, not deduplicated effects.

<a id="rail-acts-and-all-commands-additive-944"></a>

## Rail acts and All commands (additive, #944)

`@schlessera/brain-ui-kit` exports `RailAct` (`icon`, `label`, optional
`name`, `effect`, `cost`, `why`, `onClick`), and `SideRailProps` gains two
optional props, `acts?: RailAct[]` and `onOpenPalette?: () => void` (D52 §1 in
[the design-kit record](../decisions/design-kit.md)). Acts render as a vertical
toolbar named `Acts`, with one roving tab stop. Its accessible names append
the effect, the cost and `unavailable: {why}`. A `why` makes the act
`aria-disabled` and never invokes it. The collapsed rail omits acts that have
an effect, a cost or a `why`. `onOpenPalette` renders a button named
`All commands` with `aria-keyshortcuts="Meta+K"` in place of the passive ⌘K
cap. A rail given neither prop renders as before.

<a id="working-sessions-and-the-shared-composer-row-additive-949"></a>

## Working sessions and the shared composer row (additive, #949)

`@schlessera/brain-ui-kit` exports `ComposerRow` (`left?`, `right?`), the row
between the message area and the composer, and `SessionStrip` (`sessions`,
`now`, optional `keyboardOpen` and `formatClock`), the row's left half (D52
§3–4 in [the design-kit record](../decisions/design-kit.md)). A `WorkingSession` is
`id`, `label`, `state` (one of `WORKING_STATES`: `needs-you`, `failed`,
`unconfirmed`, `running`, `queued`, `unknown`, `cant-check`, `done`,
`cancelled`) and `onOpen`, with optional `need`, `outcome`, `queueNote`,
`reason`, `startedAt` and `endedAt`. `describeWorkingSession(session, now,
clock?)` returns the `WorkingSessionView` the strip prints: `word`, `detail`,
`tone`, `icon` and the accessible `name`. No age or clock time is printed
from a null or absent timestamp. `ListRowProps` gains four optional props,
`density?: "pill"`, `name`, `tabStop` and `onFocus`. `IconName` gains
`attention`, `stopped`, `unheard`, `working`, `unproven`, `unreachable`,
`finished` and `withdrawn`. A `ListRow` given none of the new props renders
as before.

<a id="runtime-approval-composition-additive-1141"></a>

## Runtime approval composition (additive, #1141)

`@schlessera/brain-ui-kit` extends `ApprovalCardProps` with optional
`onAlwaysAllow?: () => void`, `children?: ReactNode`, `wrapHeader?: boolean`
and `shortcuts?: { allow: string; deny: string }`. `onAlwaysAllow` offers a
remembered-grant action only when supplied; the host determines its eligibility.
`children` carries actual tool input or permission details. `wrapHeader` lets
tool names and full targets wrap in the header. `shortcuts` prints decision
hints while preserving the decision's accessible name; it installs no key
handler. Existing props and callbacks remain compatible. These additions ship
in a minor, with the public declarations recorded in `api-report/`.

<a id="search-result-cards-additive-1138"></a>

## Search result cards (additive, #1138)

`SearchResultCardProps` in `@schlessera/brain-ui-kit` gains optional
`segments?: readonly {text: string; hit: boolean}[]`, `title?: string`,
`type?: string` and `active?: boolean`. Supplied segments replace the
single `before`/`highlight`/`after` snippet and preserve each matched span;
an empty array clears the snippet. Omitted segments retain the existing
single-highlight API. `active` draws the surrounding list's current
keyboard selection. Existing props and their defaults remain compatible.

The Search panel and both backend search-output renderers adopt the card.
They clear absent scores and snippets instead of using presentation defaults.
The existing search tool and HTTP result schemas are unchanged; pi's
formatted output carries no score. Incompatible, ambiguous, clipped and
failed tool output retains a readable original-text fallback. File opening
uses the current root's authenticated file viewer; unsafe paths have no
open action.

<a id="streaming-waiting-status-approved-pre-10-break-1144"></a>

## Streaming waiting status (approved pre-1.0 break, #1144)

The maintainer-approved minor removes `StreamingAnswer`'s prototype defaults
for phase, target, elapsed time, answer text and cost. Callers supply those
facts explicitly; omitted facts draw no sample values. Only the phase word
is announced in the polite live region, while elapsed ticks and targets remain
outside it. `StreamingAnswerProps` gains optional `pulse?: boolean`; false
selects a static status dot. Hosts retaining the former sample presentation
must pass its values explicitly. The runtime uses the component for waiting
status while preserving rich thinking/tool/prose rendering and the composer's
single Stop; stream and cancellation schemas are unchanged. The minor changeset
records this approved migration, and `api-report/` records the added prop.

<a id="exec-wrapper-in-app-configuration-additive-1363"></a>

## Exec wrapper in app configuration (additive, #1363)

`ServerConfig` in `@schlessera/brain-ui-server` gains optional
`exec?: ExecWrapperConfig` (`{ wrapper?: string; killer?: string }`), and
`createBrainClient`'s options gain optional `exec`. `resolveServerConfig(env)`
always sets `exec` from that record's `BRAIN_UI_EXEC_WRAPPER` and
`BRAIN_UI_EXEC_KILLER`. Every brain CLI and repository-script spawn of an app
goes through its configuration's wrapper, never the process environment's, so
two apps in one process keep separate wrappers. A configuration without
`exec` keeps the process environment's wrapper, resolved once by
`createApp()`; a client built without `exec` resolves it once at construction.
Neither ever spawns unwrapped because the field is absent. A relative wrapper
path now refuses at `resolveServerConfig()` instead of failing each spawn.

<a id="logo-assets-additive-1424-1425"></a>

## Logo assets (additive, #1424, #1425)

`@schlessera/brain-ui-kit` exports `BrandMark` (`variant?: "mark" | "lockup"`,
`size?: number`, `label?: string`), which renders the accepted logo (#1423)
inline with the theme's ink and amber tokens. Below 24px the mark uses the
small-size master; without a `label` it is `aria-hidden`, with one it is
`role="img"` with that name. No prop changes the artwork.

The new React-free `@schlessera/brain-ui-kit/brand` entry exports
`BRAND_MASTERS`, the file names of the thirteen master SVGs, and
`BRAND_ASSET_SPECIFIER`. Each listed file resolves as
`@schlessera/brain-ui-kit/brand/<file>` through the `./brand/*` export, which
maps to the published `assets/brand/` directory. A listed file's name and
presence are the promise; its bytes change only with a newly accepted design.

The entry also exports `BRAND_RASTERS`, the raster files: `favicon.ico` (16,
32 and 48px PNG images), `apple-touch-icon.png` (180px, opaque),
`icon-192.png`, `icon-512.png` and `icon-maskable-512.png` (512px, the mark
inside the central 80% circle), rendered from those masters, and
`social-card.png` (1200x630) and `social-card@2x.png` (2400x1260), reviewed
raster masters (#1428). The social
card was first rendered from a `social-card.svg` master; that file is removed
before any release shipped it.
`WEB_APP_MANIFEST_ICONS` is a web app manifest's `icons` array over them
(`src`, `sizes`, `type: "image/png"`, `purpose: "any" | "maskable"`),
`WEB_APP_COLORS` its `theme_color` and `background_color` (`#0c1417`), and
`HTML_ICON_LINKS` the head `<link>`s (`rel`, `href`, optional `type` and
`sizes`). Every `src` and `href` is a bare brand file name.

<a id="logo-in-the-empty-state-additive-1426"></a>

## Logo in the empty state (additive, #1426)

`EmptyStateProps` in `@schlessera/brain-ui-kit` gains optional
`brand?: boolean`. Set, the empty state shows `BrandMark` on a plain surface
tile in place of its icon medallion; `icon` and the tone's tint are then not
drawn. An empty state without it renders as before.

<a id="consumers"></a>

## Consumers

| Consumer | Surfaces used |
|----------|---------------|
| brain-ui (`packages/ui-server/src/brain/client.ts`, `packages/ui-server/src/core-queries.ts`, `packages/ui-server/src/cron/emit.ts`) | CLI `--json` commands, the [content-index query API](#content-index-query-api) through an optional core peer (voice keyterms and the knowledge graph), file paths |
| Coding-agent sessions (MCP) | MCP server tools, CLI |
| Cron on a hosting container | `brain maintain`, module cron entries (`brain jobs scrape` …) |

<a id="model-reranker-activation"></a>

## Model reranker activation

**Approved pre-1.0 breaking behavior change (#406):** judgment reranking now
requires `reranker.enabled: true` in canonical `brain.config.ts` or
`brain.config.json`. Omitted or false means off, even with credentials, a
provider, `--rerank jev`, MCP `rerank: "jev"` or `BRAIN_RERANK_MODE=jev`.
The boolean is runtime validated; provider is optional (default `jev`).
The same setting governs CLI search/context/process, MCP search/context,
eval and configured library/backend access. First-party `hybridSearch`
injection (through the unsupported `@schlessera/brain/internal` entry) also
requires `SearchDeps.rerankerEnabled: true`; provider construction through
`resolveReranker` alone does not activate it. `rerankSetup` forwards the flag.

Off uses local lifecycle `heuristic` ordering, or retrieval order for `none`.
An explicit model-mode request warns and falls back; eval refuses disabled
flag/environment requests with exit `2` and no score, including context eval.
Dry-run previews can be constructed while disabled or keyless and send
nothing. Enabled behavior retains missing-key fallback, deadlines,
cancellation, exclusions, provider-result validation and degraded warnings.
No JSON envelopes, MCP names/schemas or frontmatter fields change.

Migration: add `enabled: true` to retain former credential-triggered model
ordering. Toggling it off preserves provider/model/key-variable/exclusion and
bound fields; re-enabling reuses them. New CLI processes reload config;
running MCP/embedding hosts restart or rebuild their context from newly loaded
config (TypeScript imports require process restart). See
[configuration](../configuration.md#reranker) and the
[decision](../decisions/reranker-activation.md) for the retained provider seam
and measurement limits.

<a id="asynchronous-ui-startup"></a>

## Asynchronous UI startup

**Approved pre-1.0 breaking API change (#286):**
`createApp(options?: CreateAppOptions): Promise<BrainUiApp>` from
`@schlessera/brain-ui-server` replaces the synchronous factory. Consumers
must `await createApp(...)` before reading the handle or passing its `fetch`
and `websocket` to `Bun.serve`. Startup refusals now reject the promise, so
catch them around the awaited call. There is no synchronous compatibility API.

The experimental `BackendModule.probeRuntime?(context: BackendModuleContext)`
from `@schlessera/brain-ui-sdk/server` now returns
`Promise<BackendRuntimeReport>`. Descriptor authors make their implementation
asynchronous and reject when their required runtime is unavailable. The
server awaits active backend probes, then the brain CLI version probe, before
opening its database or starting application services. Injecting a registry
continues to bypass first-party backend probes without explicit backend
requirements, while retaining the brain CLI check and configuration validation.

Both built-in version probes run only `--version`, with a five-second deadline
and up to 250 ms of cleanup, subject to event-loop scheduling. At the deadline
cancellation sends `SIGKILL` through `killWrapped`, including the configured
group killer while the command is running. Killer-helper execution is bounded
to 200 ms for these probes. Probe settlement never waits indefinitely for exit,
inherited output pipes or the helper; incomplete cleanup is reported as
unconfirmed, not as proof that work stopped. Turn cancellation retains its
existing behavior. Printing a version before timing out does not count as
success. Claude runtime failure refuses startup; an unknown or unreadable
brain CLI version warns and continues by default, and a known incompatible
version refuses. Version report shapes and the default CLI floor are unchanged.

**Additive host requirements (#642):** `CreateAppOptions.versionRequirements`
accepts optional `brainCli` and `backends[backendId].sdk/runtime` full SemVer
minima. They cannot weaken package constraints. Validation and requested
identity checks precede app resource creation; unsupported injected backend
verification refuses startup explicitly. An explicit content-CLI minimum
refuses unknown versions and revalidates the actual executable before client
and streaming-sync invocations. Backend minima travel through the existing
`BackendModuleContext.versionRequirements` to probes and construction. The
shared server SDK helper retains every owner/declaration, upper bounds, OR
grouping and normal per-tuple prerelease opt-in. Compatibility remains separate
from measured status and index schemas; existing wire/report meanings hold. Backend
factories also accept the optional pair and enforce owning SDK requirements
on their actual imported copies (#643). Pi's boot entry adds its primary SDK
identity without a `runtime` or `measured` field: it has no separately spawned
executable. Existing Claude report fields retain their meanings. With a Claude
runtime requirement, start/resume re-probe the SDK-selected executable and
withhold input until the bounded SDK handshake completes. A contradictory
later init version ends the turn through the existing error/result envelopes;
compatibility adds no wire fields and changes no measured verdict.

**Additive static cache policy (#4815):** `CreateAppOptions.staticImmutablePrefix?: string`
names one URL path prefix under `staticRoot` (such as `"/assets/"`) whose files
the build names by content hash. It has no default and no effect without
`staticRoot`. `createApp` rejects a value that does not start and end with `/`,
and `/` itself, before it creates any resource. A static file found under the
prefix is served with `Cache-Control: public, max-age=31536000, immutable`;
every other found file and the `index.html` deep-link fallback carry
`Cache-Control: no-cache`. A `.br`, `.zst` or `.gz` sibling is served with
`Content-Encoding` and `Vary: Accept-Encoding` to a request that accepts it.
The `GET /*` row stays Internal in the HTTP inventory; the headers are
described there but are not themselves a compatibility promise.

<a id="html-renderer-budgets"></a>

## HTML renderer budgets

**Additive option (#558):** `linkPolicy?: "visible-destinations"` shares the
concrete template policy. Omitted preserves existing renderer/CLI behavior.
Enabled retains accepted web/mail navigation with validated visible destination
text, makes refused/unavailable targets inert and checks final screen/print
visibility with document scripts disabled. A destination still obscured/clipped,
or beyond the PNG capture bound, rejects rather than emitting an unchecked
artifact. PDF checks also cover the finished annotation's own complete tagged
disclosure, physical page bounds and a 9-point legibility floor; print clipping
or shrinkage rejects. Documents with accepted links also reject if a content
security policy blocks the protective stylesheet. Existing render budgets apply.
No target is fetched by this policy.
The app's `POST /api/render` always enables it server-side for both formats,
including raw/full/bare HTML; request content cannot opt out. Its injected
`AppRenderer` implementations must honor the supplied option's final-visibility
check. The request and response envelopes are unchanged.


The deliberately public `createRenderer` API of
`@schlessera/brain-render-puppeteer` accepts `RendererOptions` and returns a
`Renderer`: `renderPng({ html, width?, linkPolicy? })` and
`renderPdf({ html, width?, linkPolicy? })`
resolve to `Buffer`; `shutdown()` is terminal. Width is clamped to
320–4096 CSS pixels. The package README documents the remaining options.
`RenderOptions`, `ENV_VARS` and `EnvVarSpec` complete the package's public
entry; see [package entry points](#package-entry-points).

**Pre-1.0 breaking behavior change (#72):** `renderTimeoutMs` now bounds page
creation, setup and PNG/PDF production, excluding queue waiting and browser
acquisition. `queueTimeoutMs` bounds waiting for a concurrency slot;
`browserTimeoutMs` bounds acquiring the shared browser, including a cold
launch. Defaults are 30_000, 60_000 and 30_000 ms respectively, so the maximum
request duration is their sum (120_000 ms), subject to event-loop scheduling.
Budgets are positive integers within the JavaScript timer range. Timeout errors
identify queue, browser acquisition or rendering; exact prose is not a machine
schema. Expired queue entries are removed and timed-out calls release capacity.
Shutdown rejects queued/new calls, drains active phases and bounds browser
closure to another 2_000 ms. It therefore completes within
`browserTimeoutMs + renderTimeoutMs + 2_000`, subject to scheduling. Default
network denial, disabled scripting and opt-in sandbox removal retain their
policy. The rationale and measurements are in
[renderer-budgets.md](../decisions/renderer-budgets.md).

<a id="scrape-address-policy"></a>

## Scrape address policy and the bounded robots.txt fetch (#2502)

`@schlessera/brain-scrape` adds `ScrapeClientOptions.addressPolicy`
(`"any" | "public-only"`, default `"any"`) and `ScrapeClientOptions.lookup`.
It also exports the `NonPublicAddressError` class and the `AddressPolicy`,
`AddressLookup` and `ResolvedAddress` types. `ScrapeClient` exposes a readonly
`addressPolicy`. With `"public-only"`, the client refuses a non-public
address before robots.txt, pacing or the request. It checks the initial
request, every redirect hop and the robots.txt fetch, whatever
`respectRobots` is set to. Every resolved address must be public. On the
native path the connection goes to the checked address, while the original
host name travels in `Host` and the TLS server name. The proxy path cannot
pin the address and documents its remaining window in the package README. A
supplied `robots` cache must carry the same policy, or the constructor
throws a `TypeError`.

`RobotsCacheOptions` gains `userAgent`, `maxBytes` (default 1 MiB),
`maxRedirects` (default 5), `addressPolicy` and `lookup`, and `RobotsCache`
exposes a readonly `addressPolicy`. The network robots.txt fetch now sends
the client's User-Agent instead of Bun's default. It follows redirects one
hop at a time, holding each hop to the policy, and refuses an oversized
body. A refusal is a failed fetch and keeps the existing permissive
outcome. `ScrapeClient` and `createBrowserSession` pass their User-Agent
into the cache they construct. Every HTTP redirect to a URL with embedded
credentials is now refused. All of this is additive and ships in a minor.
Browser navigation had no address policy until
[#5252](#browser-session-address-policy-5252).

<a id="robots-txt-cache-lifetime-additive-0450-4813"></a>

## Robots.txt cache lifetime (additive, 0.45.0, #4813)

A `RobotsCache` keeps an origin's answer for a limited time instead of for
its whole life. `RobotsCacheOptions` gains four optional fields: `maxAgeMs`
(default 24 hours, RFC 9309's limit) for a definite answer, meaning a 200
with or without rules or a 4xx; `failureMaxAgeMs` (default 5 minutes) for a
failed fetch, meaning a 5xx, a thrown or timed-out fetch or an exceeded bound;
`maxEntries` (default 1,000 origins, least recently used dropped first); and
`now`, a millisecond clock for tests. An expired entry is fetched again on the
next check, and concurrent checks still share one in-flight fetch, including
that reload. What a failed fetch means is unchanged: it stays permissive. A
cache that lives for one scrape run behaves as before; one held for days, like
the hosted Apify site-permission checker's, now reads robots.txt again daily
and retries a failed fetch after five minutes. Additive; ships in a minor.

<a id="scrape-fetch-max-bytes-additive-4768"></a>

## Bounded response bodies (additive, #4768)

`FetchOptions` (`@schlessera/brain-scrape`) gains an optional `maxBytes`. When
it is set, `ScrapeClient.getJson`, `getPage` and `getText` read at most that
many bytes of a response body, including the body of a non-2xx response they
quote in their error: a longer body is refused as it streams in, its stream
is cancelled, and the call rejects (`response body exceeds N bytes`; a non-2xx
error keeps its status and names the refusal in place of the body). Unset,
the helpers read the whole body as before, and `get` always returns its
`Response` unread and unbounded, with its final `url`. The default
robots.txt fetcher refuses a body over its `maxBytes` through the same
reader. Additive; ships in a minor.

Valid bounds (#4963): `maxBytes` is a whole number of bytes, `0` or more.
`getJson`, `getPage` and `getText` refuse any other value (`NaN`, `Infinity`,
a negative or a fractional number) with a `RangeError` that names
`FetchOptions.maxBytes`, before any request is made, and `RobotsCache` refuses
such a `RobotsCacheOptions.maxBytes` when it is built. Before, `NaN` and
`Infinity` read the whole body and a negative bound refused every non-empty
one. `0` reads only an empty body. Every valid value keeps its meaning; ships
in a patch.

<a id="scrape-body-deadline-1817"></a>

## Body reads within the request deadline (#1817)

`ScrapeClient.getJson`, `getPage` and `getText` now read a response body
within the final attempt's `timeoutMs`, which before stopped at the response
headers. A body still arriving at the deadline, including the body of a
non-2xx response they quote in their error, is cancelled and the call rejects
with `response body not read within N ms` (a non-2xx error keeps its status
and names the timeout in place of the body). A body timeout is not retried.
`get` still returns its `Response` with an unread body that has no deadline.
`FetchOptions.timeoutMs` gains documentation for both. A behaviour correction;
ships in a patch.

<a id="browser-session-address-policy-5252"></a>

## Browser session address policy and draining close (additive, 0.45.0, #5252)

`BrowserSessionOptions` (`@schlessera/brain-scrape`) gains optional
`addressPolicy` (`"any" | "public-only"`, default `"any"`) and `lookup`.
With `"public-only"`, every HTTP(S) request a page makes is checked against
the HTTP client's address rules before robots.txt or pacing, and any other
scheme except `data:`, `blob:` and `about:` is refused. A refused main-frame
navigation rejects `load` with `NonPublicAddressError`; any other refused
request is aborted and the page carries on. A supplied `robots` cache must
carry the same policy, or `createBrowserSession` throws a `TypeError`.
`runAdapters` passes its client's `addressPolicy` to the browser it
constructs. The default policy changes nothing.

`BrowserSession.close()` now lets loads already running finish, each within
its page budget, before it closes or disconnects the browser; queued and new
loads are still refused at once, and every call returns the same settlement.
Before, it closed the browser under running loads. Additive; ships in a
minor.

<a id="browser-scraping-navigation-policy"></a>

## Browser scraping navigation policy

`@schlessera/brain-scrape`'s `BrowserSession.load` checks robots.txt and applies
per-host pacing before dispatching each HTTP(S) main-frame navigation: the
initial URL, every redirect target and subsequent navigation during the load.
`BrowserSessionOptions.userAgent` is both the sent identity and the robots
matching token, defaulting to the package's identifying User-Agent.
Scripts, images, child frames and page-generated API requests are outside
these checks and pacing. The existing rule against intentional circumvention
still applies; this is not a browser network sandbox.

`PageRequest.allowDisallowed` is an explicit per-call option, default false,
for an owned host or written site permission. It authorizes only the
requested URL's original origin, never a cross-origin redirect, and never
persists into another call. Ordinary pacing and usable Crawl-delay still
apply. HTTP's `respectRobots`/`SCRAPE_RESPECT_ROBOTS` opt-out does not disable
browser enforcement. No session-wide browser override is provided.

Sessions own a robots cache and limiter by default; optional `robots` and
`rateLimiter` inputs share the run's objects. `ScrapeClient` exposes readonly
`robots`, `rateLimiter` and `userAgent` for this purpose. `runAdapters` and
the jobs runner share these objects when constructing the browser. A supplied
preconstructed BrowserSession retains the policy state chosen by its caller.
`RateLimiter.acquire(host, delayMs?, signal?)` and an injected clock's
`sleep(ms, signal?)` accept cancellation without granting a request or
letting another waiter overtake a preceding acquisition.
`BrowserSessionOptions` also accepts an optional `queueTimeoutMs` wait budget
(additive minor); `createBrowserSession` validates `concurrency` (positive
integer) and `maxQueue` (non-negative integer or `Infinity`) synchronously,
rejects `load()` calls and queued waiters after `close()`, and detaches
`page.close()` so a wedged page teardown cannot retain semaphore capacity.

`pageBudgetMs` bounds the whole page operation after concurrency admission,
including acquisition, policy waits, navigation and extraction. A refusal
or timeout rejects the load, closes its page and releases capacity. Jobs
report a board whose pages are all refused as `not_run` with errors and
persist `failed`, using the existing JSON/status shapes above.

This pre-1.0 tightening replaces unenforced browser navigation and the
implicit Chrome User-Agent. Consumers needing a disallowed navigation must
provide the authorized per-call option; HTTP behavior is preserved. The
[scraping-politeness record](../decisions/scraping-politeness.md#browser-enforcement-ruling)
records the approved request boundary and override policy.

<a id="content-index-query-api"></a>

## Content-index query API

The concrete synchronous `@schlessera/brain/queries` entry supports
`readGraphMeta`, `readGraphClusters`, `readGraphNeighborhood`,
`readGraphDiscovery`, `readGraphMaintenance`, `readLinkWalk`,
`readVoiceVocabulary`, `listIndexDocuments`, `findIndexDocuments`,
`readStorageReferences` and `pageIndexDocuments`. The additive paging
operation (0.45.0, #3643) returns one bounded page of the
[paged inventory](../content-index-queries.md#paged-inventory-and-the-overview-projection)
as `DocumentPage` (`PagedDocument` rows), the same page `brain list --overview`
and `brain_list` return. The additive Storage operation takes `{brainPath, path}`
and returns the common query envelope with `{sources: [{path, indexedAt}], truncated}`.
It limits resolved incoming sources to 200, reads index metadata only, and refuses
a symlinked index. Zero observed sources never establishes that a file is unused.
Its [complete API specification](../content-index-queries.md) is part of this
contract: signatures/reachable exports, validation/defaults/caps/order,
detached result and safe error envelopes, feature compatibility, read-only
per-operation snapshot lifetime and replacement behavior. Ordinary conditional
exports ship TypeScript source, JavaScript and declarations from the same build.
Supported result/behavior additions ship in a minor; changes follow this file's
versioning policy. The [SQL-boundary ruling](../decisions/index-query-api.md) keeps
the direct-SQL guarantees below binding during the separate consumer migrations.
No SQL/handle/provider interface is exposed by the query entry.

The pi backend's `brain_list` and `brain_graph` use these results in process,
without loading executable config or providers for those two reads. Their
existing pi text/details envelopes, listing default `20`/cap `100`, graph
default `1`/cap `4`, direction, ordering and truncation remain unchanged.
An absent indexed graph path still returns empty `edges` and `nodes`.
Pi's `brain_list` with `path_prefix`, `overview` or `cursor` (additive in
0.45.0) returns `pageIndexDocuments`' page as compact JSON text; an
`invalid_input` there names `path_prefix`, `limit` and `cursor` in its error.
Index compatibility, WAL snapshot consistency and per-call replacement checks
belong to core. Missing indexes retain the `brain index` instruction; incompatible
or corrupt indexes request `brain index --force`; busy indexes request a retry;
unavailable indexes and invalid inputs produce generic errors. Pi throws these
sanitized errors through its existing tool executor error path, never SQLite
diagnostics. Query input validation follows the linked API specification.

`@schlessera/brain/internal` is an explicitly unsupported first-party entry,
with no compatibility guarantee; use the same lockstep package version. Its
`archiveDocument`, `assembleContext`, `hybridSearch`, `indexAll`, `ingest`,
`loadVecSupport` and `openDatabase` exports serve pi's remaining search/context
and write implementation. They may accept native handles and are not supported
query APIs. This scoped classification added the internal entry and migrated
pi's imports; the [export curation](#package-entry-points) removed these
helpers from the ordinary `@schlessera/brain` entry, and moved the other
helpers pi and the modules share (path safety, scratch, generated regions,
taxonomy, context and write helpers) to the same internal entry. Modules now
take theirs from the supported `@schlessera/brain/module` entry
([package entry points](#package-entry-points)).
Existing direct-SQL guarantees remain binding until the explicit retirement.

<a id="ui-server-optional-core-peer-breaking-host-migration-697"></a>

### UI server optional core peer (breaking host migration, #697)

`@schlessera/brain-ui-server` reads the knowledge graph and the index-derived
voice vocabulary through this entry, never through its own SQL. It declares
`@schlessera/brain` in `peerDependencies` (`*`, the lockstep convention) with
`peerDependenciesMeta` marking it optional, so **a host that wants the graph
view or keyterms must now install `@schlessera/brain` itself**. Install the same
lockstep version as the server; the server accepts `>=0.40.0 <1.0.0`, 0.40.0
being the first release whose `./queries` entry ships all six operations it
calls. The [package ruling](../decisions/index-query-api.md#package-access--lazy-optional-core-peer-2026-10-03)
approved this as a pre-1.0 break.

The peer is resolved lazily, once per app. Before use, the server checks that
the resolved `@schlessera/brain/package.json` names that package, that its
version is in range, that the loaded `./queries` entry belongs to the same
installation, and that each feature's operations are functions — the five
`readGraph*` reads for the graph, `readVoiceVocabulary` for keyterms. A `brain`
binary on `PATH`, handwritten SQL and a per-query subprocess are never
substitutes. Published server declarations do not reference core.

When the package check fails, every other server feature is unaffected:

- All five `/api/graph/*` endpoints, `meta` included, answer 503
  `{ "error": "graph_unavailable", "reason": "core_unavailable" }` after their
  existing parameter validation. This is a missing capability, distinct from
  any index state and never an empty graph.
- `GET /api/voice/keyterms` and the session keyterms serve an empty vocabulary,
  `GET /api/voice/overrides` keeps the markdown pronunciation overrides, and the
  degraded result is never written to the keyterm cache; a cache left by an
  earlier installation is not served while core is unusable. Providers without
  keyterm support never resolve core.
- One warning per feature records the failed check (`not_installed`,
  `identity_mismatch`, `version_unsupported`, `operation_missing`,
  `load_failed`), the required range and any observed version — no paths or
  native messages.

With usable core, index states keep their established mappings. Graph `meta`
answers 200 for every index state: core's own description of a pre-graph or
uncomputed index, and `available: false`, `reason: "schema"`, `schemaVersion: 0`
with zero counts for a missing, incompatible or corrupt index. Subgraph modes
answer 503 `graph_unavailable` with `reason: "schema"` for those, or
`"not_computed"`; an absent or malformed center/root path is 404 `not_found`. A
lock wait is 503 `{ "error": "index_busy" }`; any other failure is a sanitized
500 `{ "error": "internal_error" }`. An index that claims the graph layout without
its tables is refused as a whole, so its links-only neighborhood now degrades
with the other modes. Voice keeps the missing-index error, degrades an
incompatible index to overrides without caching, and reports a corrupt, locked
or unreadable index as an error. `writeCache` no longer persists a degraded
result for any caller, including the post-sync rebuild.

`openBrainDb`, `withBrainDb`, `BrainDbUnavailableError` and
`MIN_BRAIN_SCHEMA_VERSION` stay exported for embedders' own readers under the
direct-SQL guarantees below; the server's graph and voice paths no longer use
them.

**Migrating a host:** add `@schlessera/brain` at the server's version to the
host's dependencies (`bun add @schlessera/brain`), reinstall and restart. A
host that serves neither the graph view nor keyterm-capable dictation may skip
it. A warning naming `core.reason` at first graph or keyterm use means the
installation is absent or skewed.

<a id="extension-interfaces"></a>

## Extension interfaces

These thirteen seams are `@experimental` until 1.0: breaking changes are
minor-version events, announced in the CHANGELOG. Each declaration carries its
own `@experimental` tag. Related experimental declarations include:
`BackendBridge`, `BackendCapabilities`, `StartTurnRequest`, `RendererPack`,
`SpeechSession`, `AsrClientOptions`, `AsrClientFactory`, `AsrClientRegistry`, `LiveConversationSession`,
`LiveConversationEvent`, `ConversationScope`, `ConversationWorkRef`, `ConversationWorkResult`, `AdapterResult`, `ScrapeContext`,
`RerankCandidate`, `RerankRequest`, `Ranked`, `AdapterStatus`,
`AdapterRunOptions`, `RunAdaptersOptions`, `AdapterOutcome`, jobs `JobAdapter`,
and the types the `ComputeProvider` seam is made of (`ComputeCapabilities`,
`ComputeContext`, the outcome unions, `JobCost` and the rest listed under
[external compute](#external-compute-seam-additive-3105)).
[#343](https://github.com/schlessera/brain-kit/issues/343) selects deliberate
public signatures, including their reachable types, for 1.0 stability; the
[package entry points](#package-entry-points) section states the boundary.
[extending/README.md](../extending/README.md#the-seams) says what each one swaps.

The client/server wire protocol is a machine contract rather than an
experimental extension interface, including when an experimental backend
implements it. Its [revision negotiation](wire.md#revision-negotiation) and documented
compatibility guarantees follow the contract-versioning rules above.

`BackendBridge.pruneScratch?(produced?: readonly string[]): Promise<void>`
is an optional host hook after a toolkit fallback writes scratch output.
`produced` contains canonical, slash-separated paths relative to the brain.
The host must retain these files for that prune pass, in addition to its
retained-conversation pins. The mask fallback supplies the mask it just wrote;
its adapter-specific reported path is unchanged. An omitted argument adds no
producer pins, and the hook retains its non-rejecting behavior. This additive
optional parameter does not change the server-owned `applyImageMask` route.

| Interface | Imported from |
|-----------|---------------|
| `EmbeddingProvider` | `@schlessera/brain` |
| `CompletionProvider` | `@schlessera/brain` |
| `AgentRunner` | `@schlessera/brain` |
| `SkillEmitter` | `@schlessera/brain` |
| `Reranker` | `@schlessera/brain` |
| `ComputeProvider` | `@schlessera/brain` |
| `AgentBackend` | `@schlessera/brain-ui-sdk/server` |
| `SpeechProvider` | `@schlessera/brain-ui-sdk/server` |
| `LiveConversationProvider` | `@schlessera/brain-ui-sdk/server` |
| `AsrClient` | `@schlessera/brain-ui-sdk/client` |
| `ToolRenderer` | `@schlessera/brain-ui-sdk/client` |
| `ContentRenderer` | `@schlessera/brain-ui-sdk/client` |
| `SiteAdapter` | `@schlessera/brain-scrape` |

`tests/seam-list.test.ts` fails when this table, the one in
extending/README.md and the tags in the source disagree.

<a id="tool-renderer-copy-text-additive-0460-4210"></a>

### Tool renderers choose what Copy output copies (additive, 0.46.0, #4210)

`ToolRenderer` (`@schlessera/brain-ui-sdk/client`) gains the optional method
`copyText(tool: ToolCallView): string`, read when the chat timeline's Copy
output control is pressed. Without it the control copies `tool.output` as
stored, as before. When a renderer that has it throws, the timeline's fallback
shows the same text as the output, with no links, and no input view, instead
of the generic view; if `copyText` throws too, the fallback says the output
can't be shown. A call still awaiting approval keeps its approval card, which
shows the input the owner is asked about. The
ui-react Gmail search and read renderers copy their
output with hidden characters as the `‹U+XXXX›` markers their cards and
fallback show, so a paste never carries a direction override the reader was
not shown. The stored output is unchanged.

<a id="external-compute-seam-additive-3105"></a>

### External compute seam (additive, #3105)

`@schlessera/brain` exports `ComputeProvider` and `defineComputeProvider`,
with the experimental types the seam is made of: `ComputeCapabilities`,
`ComputeContext`, `ComputeLogger`, `ComputeOptionsSchema`, `ComputeJsonValue`,
`ComputeRefusalCode`, `ComputeHealth`, `ComputeRefused`, `ComputeFailed`,
`ComputeUncertain`, `ComputeExitReason`, `AllocationKey`, `SandboxRef`,
`CommandHandle`, `AllocateRequest`, `SourceBundle`, `CommandSpec`,
`ArtifactRequest`, `CostObservation`, `AllocateOutcome`, `FindOutcome`,
`StageOutcome`, `ExecOutcome`, `CommandStatus`, `KillOutcome`,
`CollectedArtifact`, `CollectOutcome`, `ReleaseOutcome` and `JobCost`.
`@schlessera/brain/testing` adds `runComputeProviderContract` and
`runComputeLifecycleContract` with their harness types.

The `brain.config` key `compute.providers` selects instances by explicit id
([configuration](../configuration.md#compute)); its absence keeps every
compute operation except health refused with `compute_disabled`. The twelve
refusal codes are the stable `ComputeRefusalCode` values. The environment
inputs `BRAIN_COMPUTE_STATE_DIR` and `XDG_STATE_HOME` place the compute state
directory, which must lie outside the brain checkout and is never `brain.db`.
The built-in name `boat` resolves the separate
`@schlessera/brain-compute-boat` package, core's optional peer; its exports
are [their own component](#boat-compute-provider-additive-3106).

The job lifecycle, store and reconciliation are first-party sharing through
`@schlessera/brain/internal` with no compatibility promise; the CLI and MCP
operations and their JSON shapes are specified with their own component when
they ship. [The decision](../decisions/external-compute.md) is the contract
design and [the guide](../extending/compute-providers.md) the authoring
reference.

<a id="boat-compute-provider-additive-3106"></a>

### Hosted external compute (additive, 0.45.0, #3108)

`@schlessera/brain-ui-sdk/tool-contracts` (re-exported from `/server`) gains
`COMPUTE_TOOL_CONTRACTS`, one contract per tool (`COMPUTE_HEALTH_CONTRACT`
through `COMPUTE_COLLECT_CONTRACT`), their names, the strict input schemas
`COMPUTE_HEALTH_INPUT_SCHEMA`, `COMPUTE_REQUEST_INPUT_SCHEMA` and
`COMPUTE_JOB_INPUT_SCHEMA` (identical to core's), `COMPUTE_DEFAULT_ARTIFACT_MAX_BYTES`
and the types `ComputeToolCall`, `ComputeToolResult`, `ComputeToolRefusalCode`,
`ComputeToolName` and the three input types. The contracts join
`BRIDGE_TOOL_CONTRACTS` after the reference tools, so
`BRIDGE_TOOL_POSTURE.names` and `allowedTools(adapter)` end with them, and
`SurfaceTools` gains `computeHealth` through `computeCollect`. `/server` gains
`handleComputeTool(name, input, bridge, toolUseId?)`, which validates the
input and returns `{ text, isError }`, and `BackendBridge.compute?(call)`,
through which a backend hands the host only the tool, its parsed input and the
model's call id. `/protocol` gains `ACTIVITY_COMPUTE_CAPABILITY`, and
`ActivitySpanOrigin` gains `compute`; the shipped `BrainWsClient` declares the
capability. `JournalOutwardAction.action` gains `compute_run`. `/internal`
gains `hostComputeCredential(name)`, the env chokepoint for a bound compute
credential. Pi's internal `TOOL_RISK` classifies `brain_compute_run` and
`brain_compute_cancel` as `mutate` and the other four as `read`; its session
capabilities gain `compute`. The Claude backend disallows the six
`mcp__brain__brain_compute_*` names in every session.

Core's `/internal` (first-party, not a supported entry point) gains the
operation set and driver: `createComputeOps`, `createComputeDriver`,
`jobOutput`, `jobSettled`, `COMPUTE_TOOL_NAMES`, the three input schemas and
their envelope types, and `ComputeApproval`. `ComputeOpsOptions.hosted?:
{ sourcePolicy, approve, budget, recheck? }` lets a host admit with its turn's
frozen data-to-provider rules and its own ledger, without the
inside-a-worker refusal or a policy re-read, and `ComputeServiceOptions.recheck?(caller)`
is asked under the admission lock before the slot count and reservation; false
refuses `policy_denied` with nothing reserved. `ComputeRunHooks.onCreated`
may answer `"cancel"`, which records a cancel request before the job's first
drive, so nothing is allocated. `@schlessera/brain-ui-server`
gains the server settings `BRAIN_UI_COMPUTE_KEYS` and
`BRAIN_UI_COMPUTE_STATE_DIR`, and `ServerConfig.compute`. The tools are
specified in the [MCP contract](mcp.md#external-compute-bridge-tools-additive-0450-3108).

### Boat compute provider (additive, #3106)

`@schlessera/brain-compute-boat` is a new lockstep package and core's optional
peer. Its root entry exports `computeProvider` (the `ComputeProvider` the
`boat` built-in resolves to, id `"boat"`), `defaultKeyEnv`
(`"BRAIN_COMPUTE_BOAT_API_KEY"`), `BOAT_CAPABILITIES`, `boatOptionsSchema`
with its `BoatOptions` type, and `BOAT_MACHINES`. The instance `options` it
accepts are `machine`, `from`, `environment` and `org`, validated strictly.
It imports `@schlessera/brain` for types only, depends at runtime on `zod`
alone, ships no vendor SDK and no install script, and makes no request until a
provider method is called. Core loads it lazily; an instance naming `boat`
without it installed is `provider_unavailable`. Its behaviour against Boat
(credential-free sandboxes, readiness, stop as release rather than pause,
retention, cost and the error table) is specified in the
[package README](../../packages/compute-boat/README.md); its conformance is
the two suites above. Boat's environment variable for its own CLI is never
read.

<a id="live-service-registration-additive-3616"></a>

### Live-service registration (additive, #3616)

`CreateAppOptions` (`@schlessera/brain-ui-server`) adds
`conversationProviders?: LiveConversationProvider[]`, fixed at construction in
registration order, and `defaultConversationProviderId?: string`, the host's
default while nothing is saved. `conversationProvider` still registers one and
means a list of one. Construction fails when both are given, on duplicate ids,
on an invalid provider, or when `defaultConversationProviderId` names no
registered provider. The saved brain-wide default lives in the ui-server
settings store under `voice.live.defaultProvider` as
`{ value: string | null, revision: number }`; corrupt rows read as nothing
saved, revision 0. It is persisted server state, not part of the disposable
content index. How a Start resolves the service is in
[the wire contract](wire.md#live-service-selection-additive-3616).

`@schlessera/brain-ui-sdk/protocol` exports `LiveDefault`, `LiveProviderSource`,
`ServerLiveSettings`, `VoiceLiveSettings` and `VoiceLiveSettingsUpdate`;
`ServerHello` adds `conversationProfiles?` and `liveDefault?`,
`ClientConversationStart` adds `providerId?` and `ServerConversationOpened` adds
`providerSource?`. `VoiceSettingsResponse` (the shared `/api/settings/voice`
body, #3617) extends `VoiceLiveSettings`, and `VoiceSettingsUpdateRequest` adds
optional `defaultProvider` and `revision`. `@schlessera/brain-ui-sdk/schemas` exports
`conversationProfilesSchema`, `liveDefaultSchema`, `serverLiveSettingsSchema`
and `voiceLiveSettingsSchema`; a malformed roster or `liveDefault` is dropped
from a hello without losing the frame. `@schlessera/brain-ui-kit` exports the
presentational `LiveServiceSettings` group (`LiveServiceOption`,
`LiveServiceSettingsProps`, `LiveServiceStatus`), which opens nothing itself.

<a id="dictation-speech-integration-and-conformance"></a>

### Dictation speech integration and conformance

The [speech stability ruling](https://github.com/schlessera/brain-kit/issues/347#issuecomment-5866348379)
selects `SpeechProvider` and `AsrClient`, including their reachable authoring
types, for stability at the actual 1.0 transition. They remain experimental
before that transition. The [decision](../decisions/dictation-speech.md) preserves
dictation's current meaning beside the separately registered
[live conversation](wire.md#live-conversation-additive-957) interface; no TTS or speech-side tool/permission authority is added.

`CreateAppOptions.speechProvider?: SpeechProvider` in
`@schlessera/brain-ui-server` accepts an implementation by value. It takes
precedence over automatic Deepgram discovery; an explicit
`config.voice.provider` must equal the supplied id. Without a value, existing
built-in rules remain, including opt-in browser speech and failure when no
provider is configured. The mounted protected `POST /api/voice/session` uses
the supplied implementation. It validates a nonempty trimmed lowercase id,
four boolean capabilities and callable `createSession` before invoking it.
The returned `SpeechSession` has a string URL, finite nonnegative expiry,
optional string token and optional string-record params. Empty URL/zero expiry
remain supported for browser/local sessions. An invalid legacy value, a
`VOICE_PROVIDER` mismatch or an unregistered `VOICE_PROVIDER` keeps the server
running; the voice routes answer with the existing 500 `{ error }` envelope,
as do session validation and provider failures, without fallback.
The deprecated token route remains Deepgram-specific.

`CreateAppOptions.speechProviders?: SpeechProvider[]` adds implementations to
configured built-ins. Supplying it together with legacy `speechProvider`, duplicate
ids, invalid list entries or an unregistered `defaultSpeechProviderId` fails construction.
Legacy `speechProvider` replaces all built-ins and must match `VOICE_PROVIDER`.
`defaultSpeechProviderId?: string` sets the host default ahead of `VOICE_PROVIDER`,
then registered Deepgram; a legacy supplied value is its own default. Deepgram
and Gemini each register when their key is configured (a key adds a choice and
never makes Gemini the host default); browser speech registers only through
`VOICE_PROVIDER=webspeech`.
A saved brain-wide choice overrides the host default. Removed saved choices block
selection; with neither saved nor host choice only a sole provider is selected.

`SpeechProvider` adds optional `label?: string`, `destination?: string` and
`createSession` option `mode?: "smart" | "verbatim"`; `SpeechCapabilities` adds
`smartTranscription?: boolean`. Mode is passed only to providers declaring it.
Identity, capabilities, metadata and executor references are fixed at registration.
`VoiceProvidersResponse`, `DictationSettings`, `VoiceSessionRequest` are exported
protocol types for the [HTTP shapes](../http-api.md#selectable-dictation-providers).
`createBrainApi` adds `voiceProviders()`, `dictationSettings()` and
`saveDictationSettings(settings: DictationSettings)` (sends the revision as
If-Match). `voiceSession(signal?, selection?: VoiceSessionRequest)` sends no body
when selection is omitted. Explicit selection never substitutes another provider.

**Additive (0.45.0, #3709): choosing the dictation provider in the app.** The
ui-react Settings selection accepts `voice`; `openSettings("voice")` opens the
lazy Voice pane between Models and Accounts, and Models remains the default.
The pane reads discovery and writes the dictation settings only; it requests no
session, microphone or provider. The shipped composer sends
`voiceSession(signal, { providerId, smart })` with the provider it disclosed and
refuses a response naming another. The first take to a provider on a device
waits for an explicit acknowledgement of its `destination` (device-local, per
account, keyed by provider id and destination text) before either request.
`RecordingStore.transcribe(partition, id, progress, retry?, provider?)` gains an
optional fifth argument, sent as `Speech-Provider`; without it the upload
behaves as before. A retry refused with `transcription_provider_mismatch`
applies the returned receipt and rejects, keeping the recording. `@schlessera/brain-ui-kit`'s `Composer` adds `micTip?: boolean`, which
shows `micLabel` as the mic's pointer tooltip outside dictation, and
`micUnavailable?: string`, which keeps the mic named and focusable but
`aria-disabled`, uses the string as its accessible description and tooltip, and
ignores taps and keys; the shipped composer sets it when discovery reports no
registered dictation service. `RecordingStore.transcribe` rejections for a
pre-claim refusal carry the server's error code as `code`. No wire, HTTP or
protocol shape changes.

The route builds keyterms only when supported, snapshots provider identity and
capabilities, and publishes `VoiceSessionResponse` with connection material.
The client's matching `AsrClientFactory` receives that whole session through
an `AsrClientRegistry`; UI applications register on their root's `asr` before
mounting. Unknown ids throw rather than select another client. External ids
should be distinct from the UI's installed built-in factories. A provider using
a built-in id must remain compatible with that built-in client's protocol.
`AsrClientOptions`, `AsrEvent`/`AsrPartial`/`AsrFinal`, `VoiceSessionResponse`,
`SpeechCapabilities` and `SpeechSession` remain reachable public authoring
types. The signature inventory includes the client factory and registry.

`runSpeechProviderContract` and `runAsrClientContract` are published from
`@schlessera/brain-ui-sdk/testing` with their probe/harness types and the
existing injected `ContractTestPrimitives`. Keyless probes exercise actual
session transports, capture/recognizer state and connection closure: complete shapes, supported
nonempty keyterms, provider failures, transcript/error callbacks, hard stop,
and a buffered final delivered before graceful drain resolves and capture
closes. These suites are the conformance floor; an adapter must also cover
its protocol-specific authentication, capture and failure behavior. The
[authoring guide](../extending/speech.md) supplies complete public server/client
examples and points to executable harnesses and real route/Chrome integration.

Additive (#3708): `SpeechProvider` gains optional `label?: string` and
`destination?: string`, and `createSession` options gain optional
`mode?: "smart" | "verbatim"`. `SpeechCapabilities` gains optional
`smartTranscription?: boolean`, which declares that the provider honours
`mode`; providers without it ignore the option, and an absent mode means the
provider's default. The server rejects a supplied label or destination that is
not a nonempty string, and a non-boolean `smartTranscription`, with the
existing 500 envelope. The published provider suite checks the same types and,
for a SMART provider, that both modes mint a serializable session. The mounted
session route sends no mode yet, so SMART providers use their default.

The built-in `gemini` provider (`gemini-3.5-transcribe-live`) is selected by
`VOICE_PROVIDER=gemini` and, without `VOICE_PROVIDER`, only when
`GEMINI_API_KEY` is set and `DEEPGRAM_API_KEY` is not. `VOICE_PROVIDER=gemini`
without the key is a selection error. Its capabilities are `streaming`,
`interimResults`, `keyterms` and `smartTranscription` true, `endpointing`
false, and `savedAudio` false. Each session is one
`POST https://generativelanguage.googleapis.com/v1beta/auth_tokens`
(`x-goog-api-key`) minting a single-use token (`uses: 1`, connect within 60 s,
expire after 11 min) whose `bidiGenerateContentSetup` sets
`models/gemini-3.5-transcribe-live`, `generationConfig.responseModalities:
["TEXT"]` and `inputAudioTranscription` (`mode` `SMART` unless `verbatim` is
requested; `customVocabulary` from the keyterms, at most 100 terms of at most
64 UTF-8 bytes, omitted when empty), and whose `fieldMask` locks exactly the
fields set (`model,generationConfig.responseModalities,inputAudioTranscription.mode`,
plus `inputAudioTranscription.customVocabulary` when present). The session is
`{ url: <constrained v1alpha Live endpoint>, token: "auth_tokens/…",
expiresAt: <connect deadline>, params: { model, mode, sampleRate: "16000",
vocabulary: <JSON array> } }`. Any mint failure is 500
`{ error: "Gemini dictation session failed" }` without the key or Google's
text, and no other provider is tried. There is no session resumption: Google's
10-minute session limit ends the take through the client's provider-ended
path. The root-registered `gemini` `AsrClient` appends `access_token`, repeats
the locked setup, and streams mono PCM16 LE at 16 kHz in 100 ms base64
`realtimeInput.audio` frames, resampled from the hardware rate. Its bounds are
5 s of audio before `setupComplete`, a 10 s handshake, a 256 KiB upload
backlog (each failing the take as a network error), and a 3 s wait for the
final after `audioStreamEnd` on Done. Interim text is a replacing partial;
each final transcription is one final, `endsTurn` from `finished` (true when
absent). Keyless proofs establish protocol and resource behaviour, not
Google's acceptance, accuracy or latency
([#3710](https://github.com/schlessera/brain-kit/issues/3710)).

<a id="saved-audio-transcription-additive-1021"></a>

### Saved-audio transcription (additive, #1021)

The existing experimental `SpeechProvider` adds optional
`transcribeRecording({ audio: Uint8Array, contentType: string, keyterms: string[],
signal: AbortSignal }): Promise<SavedAudioTranscription>`; its result is
`{ text: string }`. Implementations may omit it. Implementations that supply it
must send unmodified audio server → provider using server-held credentials,
reject failures, and perform no automatic retry. They must not resolve empty
text or send audio directly from the browser. This adds no provider registry
or separate seam. `SpeechTranscriptionError(reason, providerStatus?)` records
an explicit classification; untyped exceptions, lost/unparseable/invalid
responses and local timeouts become terminal `outcome_unknown`. Definitive
HTTP error responses are classified from their status: 401/403 authentication,
429 rate limit, 408/504 provider timeout, other 5xx provider error, and other
4xx media/parameter/validation rejection. A contradictory reason cannot
make a nonretryable HTTP response retryable. Providers without an HTTP status
must supply a truthful definitive reason or use `outcome_unknown`.

`SpeechCapabilities.savedAudio?: boolean` is additive. Absent/false means
unavailable to clients. The server derives it solely from a callable optional
method for discovery, session responses and uploads; a declared flag that
contradicts that method is invalid. `GET /api/voice/capabilities` is protected,
read-only, `no-store`, returns `{ providerId, capabilities }`, and mints no
streaming token or provider request. Selection/validation failures retain 500
`{ error }`. Deepgram is the only built-in saved-audio provider; Web Speech
omits the method and reports false. Deepgram sends the raw container body to
`POST /v1/listen` with `model=nova-3`, `smart_format=true`, `mip_opt_out=true`,
server `Authorization: Token …`, the original media type and no `encoding`.
Keyterms use a conservative aggregate 500 UTF-8-byte budget including
separators, below the provider's 500-token ceiling. No live vendor call is
part of the conformance proof.

`GET`/`PUT`/`DELETE /api/voice/recordings/:recordingId/transcription` are
supported HTTP operations, specified in [the HTTP reference](../http-api.md#saved-audio-transcription).
All require a usable account principal. Agents/system principals are refused;
ambient modes use their existing account mapping (proxy users are distinct).
The host derives ownership from its existing account key; it never trusts a
client account id. The calling principal is re-resolved inside the claim
transaction after reading the bounded body. Expired authorization cannot read
a completed result. A recording id is host-wide unique, with an immutable
verified hash and owning account, rather than partitioned by login principal.
Cross-account reads and mutations return 404 without result disclosure or
provider dispatch. Reauthentication as the same account reuses the receipt.

`RecordingTranscription` is `{ recordingId, sha256: string|null,
providerId: string|null, status, attemptId, retryCount, failures,
text?, failure?, disposition? }`. Status is `transcribing | done | failed |
outcome_unknown | consumed`. Each failure is `{ reason, retryable,
providerStatus? }`; `reason` is `provider_error | rate_limit | provider_timeout |
media | parameters | validation | authentication | outcome_unknown`.
`failures` retains each failed attempt's classification plus its `attemptId`.
`retryCount` counts explicit retries (0 initially, maximum 3); it and the
failure history survive consumption. Disposition is `accepted | discarded`.
Only `done` carries transcript text. Hash/provider can be null on a tombstone
that precedes the first upload. Recording UUIDs are canonicalized to lowercase
for every route and receipt, so alternate case spellings share idempotency,
account ownership and tombstones. `GET` returns the receipt or 404.

Only an immediate transaction inserting a claim may dispatch the provider.
A repeated same-hash `done` upload returns the same receipt and text. An
in-progress receipt gives 409 `transcription_in_progress`; a different hash
gives 409 `recording_hash_mismatch`. A failed plain replay gives 409
`transcription_failed`. `PUT ?retry=<failed attemptId>` atomically claims a
new attempt only for a retryable failure: provider 5xx, 429/rate limit or a
definitive provider timeout including Deepgram 504. Each retry is explicitly
user initiated. Media, parameter, validation and authentication failures are
never retried; they give 409 `transcription_not_retryable`. Explicit terminal
classifications remain terminal even if an adapter attaches a conflicting
transient HTTP status; transient classifications cannot override definitive
authentication or validation HTTP evidence. A stale token gives
409 `transcription_retry_stale`; once three retries are used, a current token
gives 409 `transcription_retry_limit`. Simultaneous retries can claim only
one attempt. `outcome_unknown` gives terminal 409
`transcription_outcome_unknown`, never any retry. A server restart makes any
leftover `transcribing` receipt unknown. Completion updates only its still
active attempt, preventing stale replies from overwriting a tombstone.
Provider rejection is a 200 receipt with `failed`, not a lost HTTP response.
Errors use `{ error, message, receipt? }`; stored conflict/terminal responses
include the receipt. Authentication errors retain the existing guard envelope.

Receipts live indefinitely in the UI's operational database, never `brain.db`.
They outlive login rows and have no TTL or count-based pruning. `DELETE` erases
text but retains a `consumed` tombstone; delayed PUTs give 410
`transcription_consumed`. A DELETE before the first claim inserts a hashless
tombstone. The guarantee lasts for the lifetime of that operational database;
resetting it is the boundary. Recording ids are random client UUIDs.

The paired UI uploads only after the confirm row's **Upload and transcribe**
action, and uses a recording-id Web Lock. Reconnect/reload/sign-in never
uploads audio or sends a chat message. Recovery may read GET status; explicit
accept/discard may queue a durable DELETE while offline and replay that deletion
after reconnect. Success is saved to the owning local partition before review
is ready, and audio remains until explicit acceptance/discard. Unassigned
recordings require explicit association before upload. A transport loss during
partial upload retains the original bytes/hash and asks for fresh consent;
an uploaded request with an unconfirmed reply stays awaiting status. Unknown
outcomes and exhausted/nonretryable failures keep audio and offer no Retry.
The root's existing request injection accepts optional `onUploadProgress`
(callback percentage); its default uses XHR for actual byte-upload progress,
with the same account epoch and 401 guards as fetch. Injected transports that
handle this callback must report transferred bytes, never fabricated completion.

`runSpeechProviderContract` adds optional-method probes of unchanged bytes,
media type, supported keyterms, nonempty results and rejection. A provider
implementing the method supplies `recording()` transport observations in its
keyless probe. Existing providers that omit it remain valid.

<a id="siteadapter-conformance-and-migration"></a>

### SiteAdapter conformance and migration

Under the [2026-09-28 adoption ruling](https://github.com/schlessera/brain-kit/issues/344#issuecomment-5866304745),
all ten jobs boards implement `SiteAdapter<RawJob>` and production jobs
scraping uses the shared `runAdapters` runner. The seam remains experimental
until 1.0; the [decision](../decisions/site-adapter-adoption.md) records the
boundary and alternatives.

- `scrape(ctx, options)` returns `AdapterResult<T>` with `items`, required
  `status`, optional opaque `cursor`, and `errors`. `AdapterStatus` is `ok`,
  `empty`, `unparseable` or `not_run`. `ok` permits partial items with errors;
  `empty` requires positive readable-page evidence, never only zero items.
  Readable but unrecognized pages are `unparseable`; no readable result is
  `not_run`. Jobs retains its existing `PageLedger` checks and diagnostic text.
- `AdapterRunOptions` supplies `incremental`, previous `cursor`, `queries`,
  `proxy` and per-site `fetch` overrides. Adapters forward applicable options
  per request; one source's options never mutate the shared HTTP client. Jobs
  preserves explicit board pacing floors; a run may request a longer delay.
- `runAdapters` executes in selection order, supplies the shared HTTP client,
  and supplies browser context only to adapters declaring `needsBrowser`.
  Unavailable required transports, thrown options or adapter failures yield
  `not_run` without aborting later sources. A browser created by the runner is
  closed in `finally`; a caller-supplied session stays caller-owned. Constructed
  browsers share the HTTP client's robots cache, limiter and User-Agent unless
  their explicit browser options override them. Browser navigation retains
  the [existing policy](#browser-scraping-navigation-policy).
- `JobAdapter` in module-jobs extends the generic contract with source, tier,
  detail-host allowlists and detail-fetch metadata. Jobs owns cursor/logging,
  enrichment, scoring and database cleanup. Every selected source still has
  the existing CLI report row and status/error/cursor semantics above.

The approved pre-1.0 API break requires consumers to add `AdapterResult.status`,
use `JobAdapter` instead of removed `ScraperAdapter`, and use generic
`AdapterResult<RawJob>` instead of removed jobs `ScrapeResult`. Call
`scrape(ctx, options)` instead of `bind(ctx).scrape(opts)`, pass `cursor` instead
of `lastCursor`, read `items` instead of `jobs`, and take source identity from
the adapter or runner outcome. `ok([])` reports diagnostic `unparseable`, not
confirmed empty. The CLI `{ report }` envelope does not change.

<a id="agentbackend-conformance-baseline"></a>

### AgentBackend conformance baseline

Additive in #1679: a backend may expose `stateRoomAllowanceBytes`, its resolved
admission allowance for presentation. A resumed ordinary turn may include a
`StateRoomObservation` on its result, using its actual admitted inputs; omission
means unknown. The host reports timestamped allowance metadata and the latest
observation without widening any capability or grant. The public protocol
exports `stateRoomWarning` and `stateRoomCopy` so context and UI share the
approved single 75% band and factual copy. See the
[wire contract](wire.md#measured-conversation-state-room-additive-1679).

**Breaking pre-1.0 hosted pi execution (#1038, isolated-writer ruling on #674).**
Each ordinary or autonomous pi turn runs its agent session, resource loader,
extensions and shell children inside the shared pre-initialization worker
boundary. The authoritative brain is read-only there; shell writes land in fresh
scratch. `BRAIN_ROOT` keeps CLI reads rooted in the brain, while CLI writes retain
the hosted `read_only_brain` refusal. `write_file`, `edit_file` and curated writes
require the server application route and retain its existing approvals.

The `CreatePiBackendOptions` fields and `AgentBackend`, frame, session-list and
history shapes are unchanged. The documented `sessionDir` default changes from
`<brainPath>/.brain-kit-ui/sessions` to
`~/.local/state/brain-kit/pi/<SHA-256 of canonical brain path>/sessions`.
Configured session and native pi agent directories must resolve outside the
brain and its ancestors; aliases refuse. Move existing session JSONL into the
new default or an external configured directory to resume the same ids/history.
The server persists ordinary transcripts over pipes and retains committed edit
receipts across cancellation; autonomous turns remain nonpersistent. No worker
pool, new public option or extension seam is added. Pi still refuses voice turns
because it declares no voice membership. This change does not establish #676's
complete credential/egress containment or enable autonomous production dispatch.

Every conforming `AgentBackend` must honor a requested
`StartTurnRequest.enforceAllowedTools` or `StartTurnRequest.noGrantSurface`, or
reject an unsupported restricted turn with `BackendRequestError` before
runtime acquisition, protocol frames or effects. Silently ignoring either is
nonconforming. Both inputs remain optional; absent or false retains ordinary
turn defaults. This pre-1.0 tightening follows the
[maintainer's ruling](https://github.com/schlessera/brain-kit/issues/341#issuecomment-5866237390)
and [decision record](../decisions/backend-conformance.md); it does not freeze all
experimental extension interfaces.

Enforcement requires a permission decision for an off-allowlist tool, including
runtime auto-approval shortcuts. Such requests carry
`outsideEnforcedAllowlist: true`; a denial prevents the tool body from running
and reaches the model as a denial. `noGrantSurface` is valid only with
`enforceAllowedTools: true`; otherwise the turn rejects before execution. In a
valid no-grant turn, both tool grants and command confirmations are denied
promptly without an unanswered bridge request, with a named tool error and
`permission_denied` activity evidence.

`StartTurnRequest.posture: "voice"` (additive, #957) follows the same rule: a
conforming backend runs the turn on its declared voice allowlist or rejects it
with `BackendRequestError` before execution; it never runs it on the ordinary
allowlist. See [Live conversation](wire.md#live-conversation-additive-957).

`runBackendContract` in `@schlessera/brain-ui-sdk/testing` checks this baseline
with a required permission probe and observable tool-body effects. Both
first-party backends demonstrate enforcement with keyless scripted runtimes,
rather than passing solely by rejecting every restricted turn.
`runBackendModuleContract` checks a `defineBackendModule` descriptor's nonempty
profile parsing and resolution, confirmation-pattern defaults/disablement,
typed invalid-JSON failures and occupied-id collisions. A backend that passed
the earlier suite may fail these stricter cases; the testing harness's
`permission` member is newly required.

Module manifests are two-phase: `defineModule({ name, configSchema?, setup })`,
where `setup(validatedConfig)` returns the contribution. The contribution is
schema-validated at load — unknown keys are load errors — and module commands
receive `{ root, json, config, taxonomy }`, so a command must NOT re-read
`brain.config` itself. The explicit `brain travel migrate` source-edit job
above is an exception: it never computes effective configuration or
serializes evaluated TypeScript. See [modules.md](../modules.md).

<a id="hygiene-review-data-additive-1024"></a>

## Hygiene review data (additive, #1024)

`brain hygiene reconcile` joins `brain validate`'s corpus checks into hygiene
detection through a published map from each validation rule to a category and
ID evidence. It never reads a validation message. The map, the per-category
evidence fingerprints and the invalidation rules are defined in
[the hygiene review decision](../decisions/hygiene-review.md#what-the-implementation-defines).
Two IDs are fixed for review handlers: a broken wiki-link is
`hygieneId("broken-link", path, target)`, whether validation, audit or both
report it, and a missing or invalid required frontmatter field (`title`,
`type`, `created`, `updated`, `tags`) is `hygieneId("required-field", path, field)`.

The markdown under `context/hygiene/` gains disposition semantics. Each open
entry's generated lines add `- **Sources**:` and `- **Fingerprint**:`.
`dismissed.md` holds dismissed entries under `## Dismissed`; `_index.md`'s
counts add `- Dismissed: N`. A disposition made by `dismiss` or `snooze` writes
`dismissed-on:` or `snoozed-on:` (an ISO timestamp), an optional `reason:`, and
`disposition-fingerprint:`, the fingerprint it applies to. When that
fingerprint no longer matches, reconcile reopens the finding with an
`invalidated:` receipt. An entry moved by hand has no recorded fingerprint and
keeps its earlier behaviour. A date-only `until:` keeps its meaning, due on that
day. These files are the only store of a disposition: `brain index --force`
does not touch them.

`brain validate`'s output and exit status do not change: a dismissed or
snoozed error is still reported and still exits `1`.

<a id="hygiene-selection-additive-1026"></a>

## Hygiene selection (additive, #1026)

`brain hygiene next --json` refreshes the disposable index and reconciles the
markdown log using the same validation join and disposition invalidation as
`reconcile`. It selects only currently detected, open, non-informational
canonical findings. Unchanged dismissals and future snoozes are excluded;
unchanged snoozes return at their exact due instant. Resolved entries stay out
unless their problem is detected again and reconciliation reopens them.
Informational findings (including TODO/VERIFY) remain in the log and count as
`informationalNotShown`; they do not prevent a review from completing.

The finding retains `id`, `category`, `path`, stable `evidence`, `message`,
`severity`, raw `urgency`, `sources`, `fingerprint`, and `fingerprintFields`.
It adds a plain `title`, `line` (1-based in the actual file, or null), `field`
(for field findings, or null), `excerpt` (one line, at most 60 Unicode code
points around the first literal evidence occurrence, or null when absent or
unreadable), `handler` (the legacy `manual` compatibility marker),
`firstSeen`, and the log's `invalidation` receipt, if present. Reads for excerpts
stay inside the brain root. Missing fields are located by field name rather
than an invented line. Selection performs no content repair.

Additive in #1475: every selected finding also carries `handlers: RepairHandler[]`
from the existing fixed repair registry (see [bounded repair descriptors](#bounded-hygiene-repair-operations-additive-1025)).
Broken links offer `link-note` and `link-text`, plus `link-suggested` only for
exactly one deterministic slug, alias or exact-title match. Required fields
carry their typed input schema, including configured type enum values and
string-array tags. Unsupported findings carry the manual descriptor with its
file, line and explanation. This is the complete supported discovery projection;
`check` still returns only its existing single descriptor. Discovery adds no
content, repair-receipt or disposition write beyond `next`'s existing index
refresh and reconciliation. Identity, fingerprint, ordering, reason and counts
are unchanged. Empty-backlog and configuration/check-blocker envelopes are
unchanged and do not carry a handler array.

Ordering is lexicographic: severity rank, urgency rank, oldest `firstSeen`,
then canonical ID in code-unit order. Ranks are ordinals, never weighted scores.
The most severe contributing source determines severity; categories and model
judgments assign no priority.

| Source input | Severity class | Rank |
| --- | --- | --- |
| Validation `level: error`; audit/module/extra `severity: error` | `error` | 0 |
| Validation `level: warning`; audit/module/extra `severity: warning` | `warning` | 1 |
| No source severity (including silent edits/index table lag) | `unknown` | 2 |
| Audit/module/extra `severity: info` | `info` | 3; counted, not selected |

| Explicit source urgency | Rank |
| --- | --- |
| `immediate` | 0 |
| `overdue` | 1 |
| `due` | 2 |
| `upcoming` | 3 |
| Absent, `unknown`, or any unsupported value | 4 (`unknown`) |

Urgency is known only from a candidate's explicit `urgency` input (currently
`--extra` candidates); no deadline, category, message, age or snooze date
is used to infer it. If canonicalization joins multiple source urgency values,
the highest recognized urgency wins; unsupported values contribute `unknown`.
Raw urgency remains available separately on the finding. Missing first-seen
sorts after dated peers; its age is null. Future dates have age zero.

`priorityReason` is `{ severity: "error"|"warning"|"unknown"|"info",
urgency: "immediate"|"overdue"|"due"|"upcoming"|"unknown", ageDays: number|null,
newerWithSameRank: number, tieBreak:
"only-finding"|"severity"|"urgency"|"age"|"identity" }`. Age is whole elapsed
24-hour periods since the first-seen UTC day. `newerWithSameRank` counts eligible
peers with the same severity and urgency ranks and a later first-seen date.
`tieBreak` names the first differing comparison against the runner-up, or
`only-finding` when there is none. Neither field changes priority.

Counts are durable backlog totals after reconciliation, including the selected
finding in `eligibleRemaining`. `fixed` counts resolved log entries (including
`auto-disappeared`); it is not a session counter or proof of a handler's
successful repair. `dismissed` and `snoozed` count entries in those states.
`nextSnoozeDueAt` is the earliest known snooze instant, or null; unknown due
times remain snoozed and do not invent a date. `informationalNotShown` counts
currently detected open informational findings, once per canonical finding.

A configuration blocker has the loader's `message`, the detected config `path`
(or null), and `line`/`column` only when the original error identifies that
configuration file; loader implementation stack locations are excluded. It
never returns an empty-backlog receipt and writes neither the log nor the
index. Only `hygiene next` tolerates an invalid config; `reconcile`, dispositions
and `list` retain their refusal. With no configuration file, `next` retains the
CLI's missing-config write refusal. A check blocker lists unavailable checks;
reconciliation still preserves unseen entries under its existing failure
rules, and selection never claims completion from incomplete detection.

<a id="media-awaiting-review-additive-2780"></a>

## Media awaiting review (additive, #2780)

One media inventory feeds `brain sync`'s count and hygiene review. It holds
two populations: the working tree's uncommitted `MEDIA` and `LARGE` files as
`brain sync assess` classes them (never Git-ignored or `media.ignore` files),
and the regular `MEDIA`/`LARGE` files under `.brain/scratch/` that the scratch
pin snapshot lists, even when `media.ignore` matches them. The scratch area is
never walked. At most `BRAIN_MEDIA_PINNED_PATH_LIMIT` (5,000) distinct pinned
paths are read per inventory. A missing, unreadable, redirected or malformed
snapshot admits no scratch file (`links.state: "unknown"`). A valid snapshot
whose scan is not finished (`ready: false`) admits its listed paths
(`"incomplete"`). Neither state, nor `tooLarge`, ever claims that every
conversation link was checked.

Each file is one finding of category `media`, identified by its exact raw
repo-relative path, with source `hygiene/media` (informational) and/or
`hygiene/large` (warning). A file reached only through a pin has
`hygiene/scratch-media`/`scratch-large` instead: it appears in review and never
in the count. Its fingerprint fields are `sha256`, `bytes`, `classes`, `policy`
(the matching `media.track`/`media.ignore` entries), `refs`, `pins` (the sorted
session keys whose pin list holds that exact path, so an unrelated
conversation never changes it), `severity` and `urgency`. `refs` is the
reference-inventory digest (#2781): `none` when no note references the file, a
16-hex digest of each reference's note, form and destination as written (line
numbers left out), or `too-large`/`unscannable` when the bounded scan was
refused. One scan of the brain's `*.md` notes outside hidden directories and
`context/hygiene/` finds Markdown inline links and images, `<…>` destinations,
reference definitions, wiki links and embeds, frontmatter values and HTML
`src`/`href`/`poster`; code is never a reference. Its bounds are
`BRAIN_MEDIA_REFERENCE_LIMITS` (`notes` 50,000, `noteBytes` 256 MiB, `perNote`
4 MiB, `scanTime` 20 s, `refsPerFinding` 500; and for an effect's plan,
`rewrittenNotes` 200 and `preview` 1 MiB, #2781). Replacing the earlier
`unscanned` value reopens every media disposition once.

A fifth log state, `kept`, holds a media original whose permanent copy was
made, in `context/hygiene/kept.md` under `## Kept as a permanent copy`. Each
entry records `kept-on:`, `copy:`, `copy-sha256:`, `journal:` and
`disposition-fingerprint:`. It holds while the original's fingerprint is
unchanged and the copy is a contained regular file outside `.brain/` and
`workspaces/` that `media.track` keeps. Otherwise reconcile reopens the original
with an `invalidated: … kept on <day> · changed: <fields>` receipt, naming
`copy-missing`, `copy-untracked`, `kept-incomplete` or the fingerprint fields.
Editing the copy keeps it kept. `brain hygiene keep-copy` writes the entry
through reconcile's expected-fingerprint request, refusing a copy that would
not hold at once. A pruned original moves the entry to
`resolved.md` with `resolved-by: original-pruned`. `kept.md` is written only
once it holds an entry, and `_index.md` adds `- Kept: N` only while it exists.
An existing brain's hygiene files therefore stay byte-identical.

The count is `mediaReviewCounts`, read-only and shared by both callers. It
does not trust the file an entry sits in:

| Counted media finding's log state | `awaitingReview` | Set aside / kept |
| --- | --- | --- |
| open, resolved, or no entry | yes | — |
| dismissed, fingerprint unchanged (or none recorded) | no | `setAside` |
| snoozed, fingerprint unchanged and `now < dueAt` | no | `setAside` |
| snoozed and due, or fingerprint changed | yes | — |
| kept and valid | no | `kept` |
| kept and invalid | yes | — |

Hygiene review's Leave pending is per-pass operational state on the server,
not a log state. It skips a finding while its fingerprint is unchanged
(`hygiene next --defer`), and the finding still counts in `awaitingReview`.
The review state gains `pass` (a Start after a complete or idle review begins
a new pass and clears the list), `deferred: [{ findingId, fingerprint }]`, a
`kept` counter, `counts.kept`, and `media: { awaitingReview, setAside, kept }`
from the last selection. A stored row without them reads as `0` or `[]`.
Hygiene effects gain operation `defer`, and outcomes gain status `deferred`.

<a id="media-review-effects-additive-2781"></a>

## Media review effects (additive, #2781)

A media finding's four governed effects are Delete, Move, Persist here and
Keep a permanent copy. The CLI plans and writes them
(`brain hygiene media`, [cli.md](cli.md)); the UI server owns capture,
compensation, Undo and recovery, in the bounded change journal (Rollback A).

- **Capture before mutation.** Under the exclusive writer gate, a user
  journal turn covers every file the plan lists, and each pre-image (the
  media bytes for Delete and Move, each rewritten note, the config) is
  retained and verified by SHA-256 before the CLI is asked to write. A
  capture the journal's 10 GiB shared cap, or its per-file copy bound, cannot
  hold refuses as `capture-capacity`, with nothing written.
- **Per-file compensation.** A file is put back only while it still holds
  exactly what the effect wrote. Anything else is `conflict` (or
  `left-changed` for a folder no longer empty) and is left alone; the outcome
  is then `partial`. No all-file atomicity is claimed.
- **Undo** first checks that every retained pre-image still exists and every
  file still holds its post-image, and refuses before any write otherwise
  (`rollback-evicted`, `changed-since` with the path). It then applies the
  same per-file rule. Undo is not guaranteed for any period: the journal may
  evict rollback data under pressure.
- **Recovery** after a restart compensates an interrupted apply, or finishes
  an interrupted Undo, from the durable operation row. It never re-applies.
- **Keep a permanent copy** records its `kept` entry with
  `brain hygiene keep-copy` only after the copy verified (step 6b). A refused
  entry compensates: the copy is removed and the config restored. The
  original's bytes, path and pins are never touched.
- **Undo of Keep a permanent copy** removes its `kept` entry in the same
  Undo, after the copy and config are restored, with
  `brain hygiene unkeep <id> --journal <journalId>`. The original is pending
  again, without an `invalidated: … copy-missing` receipt. An entry already
  gone needs nothing; any other answer makes the Undo `partial` with reason
  `kept-entry-unremoved` (or `kept-entry-unknown`). A compensated or
  recovered copy removes an entry its lost step 6b receipt may have written
  the same way.

Additive shapes in `@schlessera/brain-ui-sdk`:

| Surface | Change |
| --- | --- |
| `HygieneEffect.operation` | gains `media-delete`, `media-move`, `media-persist`, `media-keep-copy`; the effect may carry `destination`, `premiseDigest` and `approvedBy` (the principal who previewed a broader config change, below) |
| `InboxOption.media` | `HygieneMediaPlan`: the CLI plan (`action`, `premiseDigest`, `destination`, `files`, `captureBytes`, `links`, `references`, `rewrites`, `blockers`, `configDiff`, `copy`, `resultClass`, `refusals`), and optionally `scope` (`exact`\|`pattern`\|null), `pattern`, `ignoreAdjust`, `matches` (`{ track, ignore }` of `HygieneMediaMatches`), `approvalDigest` and `media` (`HygieneMediaProbe`, below, or null), which a CLI before them omits |
| `HygieneMediaProbe`, `hygieneMediaProbeSchema` | new (0.45.0): `{ width, height, durationMs }`, the source's pixel size and duration in whole milliseconds from the first 64 KiB of its header, each a positive integer or null when the header does not say |
| `HygienePreviewRequest.requestId`, `HygienePreviewResponse` | additive (0.45.0): the request's optional `requestId` (1–128 of `A-Z a-z 0-9 . _ : -`) is echoed in the response; `HygienePreviewResponse` is the preview's 200 body, below |
| `HygieneMediaMatches`, `hygieneMediaMatchesSchema` | new (0.45.0): `{ pattern, anyFolder, count, bytes, changed, ignoredStill, sensitive, largest: [{ path, bytes, before, after }] (at most 5), digest }`, a list pattern's current matches among the files sync sees, with the class (`TRACK`\|`ARTIFACT`\|`SENSITIVE`\|null) the lists give each before and after |
| `HygieneAction.outcome.status` | gains `kept`, a confirmed Keep a permanent copy |
| `HygieneReviewMediaUndoCommand`, `HygieneReviewRequest` | new (0.45.0): `{ operation: "undo-media", journalId }`, Undo of a confirmed media effect from review (below); `HygieneReviewRequest` is it or the unchanged `HygieneReviewCommand`, parsed by the new `hygieneReviewMediaUndoCommandSchema` and `hygieneReviewRequestSchema`; `hygieneReviewCommandSchema` is unchanged |
| `HygieneReviewRead.mediaUndo` | `HygieneMediaReceipt`, on the `undo-media` response only (0.45.0) |
| `HygieneAction.outcome.media` | `HygieneMediaReceipt`: `{ journalId, action, outcome: "pending"\|"applied"\|"kept"\|"compensated"\|"partial"\|"refused"\|"stale"\|"undone", reason?, refusals?, files: [{ path, state: "created"\|"changed"\|"removed"\|"restored"\|"unchanged"\|"left-changed"\|"conflict" }], copySha256?, undo: { available, reason?, path? } }` |

A media finding's card offers Persist here, Persist with a broader rule…
(not for scratch or share-staged files), Move to a final location…, Keep a
permanent copy… (scratch only) and Delete…, before Leave pending. Persist and
Delete are planned when the card is prepared; Move and Keep a copy when a
destination is previewed (`POST /hygiene/review/preview` with the path as
`input`), and the broader rule (option `media-persist-rule`, effect
`media-persist`) when its `media.track` pattern is previewed as `input`.
When a previewed track entry would still lose to exactly one broader
`media.ignore` entry, the preview plans that ignore's removal too
(`ignoreAdjust`), with the files it stops ignoring in `matches.ignore`;
several such entries stay refused as `ignore-adjustment-required`. A plan
with an `approvalDigest` (a broader rule or ignore adjustment) records the
previewing principal as `effect.approvedBy`; confirming it as anyone else is
`stale` with reason `stale-approval`, and the CLI refuses the same reason
when the config, the diff or any match changed since. A plan with refusals keeps them on the option and has no
`premiseDigest`, so it cannot be confirmed. Confirming applies exactly the
previewed plan: an applied effect resolves the card as `fixed`, a kept copy
as `kept` (the review's `kept` counter); `stale` and `refused` leave it
pending; `compensated` and `partial` are `check_failed` with that code. An
old server that cannot parse `kept` fails closed as `check_failed`. Recovery
confirms a kept copy only when the log's entry is `kept` with the same
fingerprint and copy SHA-256; otherwise `receipt-unknown`. Routes and their
error strings are unchanged.

**Undo from review** (additive in 0.45.0, maintainer ruling 2026-11-03).
`POST /api/hygiene/review` with strict
`{ "operation": "undo-media", "journalId": "<HygieneMediaReceipt.journalId>" }`
undoes the confirmed effect of a resolved media card, for the principal that
applied it, under the same preflights as the CLI Undo: every retained
pre-image still held and no file changed since. The response is the review
read plus `mediaUndo`, the Undo's own receipt. A refusal is a 200 result,
`mediaUndo.outcome: "refused"` with `reason` (`changed-since` with `path`,
`rollback-evicted`, `already-undone`), and nothing is written. The resolved
card keeps its status and gets the Undo's receipt by inbox replication:
`outcome.status: "undone"` with `media` the Undo receipt; `check_failed` with
code `partial` when some file could not be put back; or, after a refusal, its
original outcome with `media.undo` re-read. An undone effect leaves the
review's `fixed` or `kept` counter. The finding is pending again and an
active review selects it in order, on a new card. Repeating the command
returns the same receipt and changes nothing. A `journalId` that names no
resolved media card of this principal is `review_failed` (500); malformed is
400, as for every command.

**Preview response and scan concurrency** (additive in 0.45.0, design rev 4
§3.3, rev 5 §9/§11). `POST /api/hygiene/review/preview` still returns the
pending Action, now as `HygienePreviewResponse`: the Action plus `refusals`
(always present), `requestId` (when the request sent one) and, for a media
option, `media`, the stored plan's `HygieneMediaProbe`. Named refusals are a
200 result, never an error: a media plan's own `refusals`, the CLI's when it
returned no plan (`not-detected`, `stale`), or one the route adds when it
stored nothing:
- `preview-busy`: one media preview scan runs per server, and another
  principal's is running. Nothing is queued or retried.
- `preview-superseded`: a newer media preview from the same principal
  aborted this one's scan, killing its CLI. The newer one is unaffected.
- `inventory-too-large` with `limit: "preview"`, `effective` and `observed`:
  the Action with this plan would serialize to more than the transport's
  per-message limit (512,000 bytes), so it could not be returned or
  replicated whole. It is refused, never truncated. A larger
  `BRAIN_MEDIA_REFERENCE_LIMITS` `preview` setting does not raise this bound.

`BrainClient.hygiene(args, { signal })` accepts an optional abort signal
(additive); aborting it kills the running `brain hygiene` CLI, as for search.

Repair (non-media) previews are not part of the scan gate and return
`refusals: []`. A throw is still `409 preview_refused` with no detail, and an
authority failure still `403`; the routes and their error strings are
unchanged.

**Review card** (additive in 0.45.0, #2782; design rev 4 §8, rev 5 §8.1,
rev 6 §5). `@schlessera/brain-ui-react`'s `createBrainApi` changes two
helpers additively: `hygienePreview(request, signal?)` resolves to
`HygienePreviewResponse` (an `InboxActionItem` with the fields above), and the
new `hygieneMediaUndo(journalId)` posts `undo-media` and resolves to the
review read with `mediaUndo`. An embedder that supplies its own `BrainApi`
implements the new helper. The media card sends a fresh `requestId` with
each preview and renders, or lets the commit apply, only the latest one
whose plan the replicated Action also stores. When a preview answers
`409` and a newer Action version replicates within one second (an earlier
choice's preview stored it meanwhile), the card re-sends that preview once
against it; any other `409` or `403` is stated and never retried. In the inbox
store, `deferred` (Leave pending) and `kept` outcomes settle a decision as
success, like `snoozed` and `fixed`. Leave pending is sent as a `later`
decision, because its lifecycle transition is an untimed `snoozed`.

<a id="module-hygiene-context-breaking-699"></a>

## Module hygiene context (breaking, #699)

A module hygiene check receives `HygieneContext<C>` = `{ queries, root, config }`.
The raw `db` content-index connection is **removed** (pre-1.0 break, ruled in
[#696](https://github.com/schlessera/brain-kit/issues/696#issuecomment-5969048668)).
`queries: ContentIndexQueries` is a frozen object core creates per audit, bound to
the brain root resolved once at creation. Its nine methods are those of the
[content-index query API](#content-index-query-api) with the same options minus
`brainPath`, and the same validation, defaults, caps, ordering and `QueryResult`
envelopes. A `brainPath` supplied anyway (including through a getter), an
argument to `readGraphMeta` or a later change to `ctx.root` cannot redirect a
query. Each call opens and closes its own read snapshot; no handle, SQL,
statement or transaction escapes. `ContentIndexQueries` is a type exported from
`@schlessera/brain` and `@schlessera/brain/queries`; core does not export a
constructor. `root` and parsed `config: C` are unchanged, and checks may still
return synchronously or asynchronously.

A failed query returns `ok: false` with its `QueryCode`; a check should throw on
it, which the audit reports as the existing single `module-hygiene` warning and
`failedChecks` entry rather than a clean result. The jobs `jobs-stage` check does
so with the message `opportunity stages could not read the content index
(<code>): <action>`, and its selection is unchanged: every non-archived,
non-null-status `opportunity` whose path is exactly `status.md` or ends in
`/status.md` with ASCII case folding, in path order and uncapped. Migration: replace
each `ctx.db` SQL read with the query returning the same rows and keep any path
matching in module code ([modules.md](../modules.md#hygiene-checks-read-the-index-through-ctxqueries)).
The [direct-SQL guarantees](frontmatter.md#braindb-direct-sql-reads) for other readers are unchanged.

<a id="module-dormancy-additive-527"></a>

## Module dormancy (additive, #527)

Each configured module entry gains optional core-owned `enabled: boolean`.
Omission means active. Core validates the flag and removes it before validating
the module's domain block; dormant domain config is still validated and retained.
`LoadedModule.state` is supplied by the loader as `"active" | "dormant"`;
the optional authoring property preserves constructed legacy contexts, where
omission means active. CLI, scheduler metadata, skill discovery, classifier
hints and module hygiene all read that same loaded state. Dormant types,
directory anchors, exclusions and content rules remain registered.

`ModuleContribution.instructions?: { text: string }` is strictly validated
authoritative context returned by `setup(validatedConfig)`. Text is nonempty
and contains no ownership markers. Modules declaring instructions have a
lowercase name matching `^[a-z][a-z0-9-]{0,30}$`; existing manifests without the
field retain their naming behavior. The optional manifest
`canBeDormant?: boolean` defaults to permitted; `false` makes CLI disable refuse
with `dormancyReason?: string` or a default explanation. A declared reason is
nonempty. Existing module authoring calls and required fields remain unchanged.

Toggles preflight source edits and all instruction owners before writes. Legacy
mixed generated regions require explicit migration, preserving personal prose
outside module-owned spans. No paragraph inference, whole mixed-section deletion
or saved-prose restoration occurs. The source-preserving writer changes only a
literal entry's flag; an ambiguous executable target is refused rather than
serializing its evaluated config. The same-state command can synchronize context
after an explicitly reviewed manual flag edit. Validation/ownership failures
leave config, managed links and instruction bytes unchanged. Filesystem or emitter
failures are reported as failures and require retry; success is not reported for
an incomplete context sync. See [the format and migration guide](../modules.md#instruction-migration).

The list estimate is the sum of characters/4 token estimates of the module's
discoverable model-invocable skill descriptions under existing precedence and
its contributed instruction text. It estimates hypothetical active context even
when dormant, without attributing shared contracts, personal prose or full skill
bodies. It counts the authoritative contribution once, rather than summing copies
in different agent entry files. The existing `enabled`/`available` envelope and
declared fields remain; dormant cron metadata is empty. Namespace execution exits
1 with `module <name> is dormant — brain module enable <name>` without importing
or executing the module command. Running sessions keep their loaded state;
MCP startup registration reads that same loaded state and skips dormant
modules before importing tool definitions. Dormancy is context control, not
permission revocation.

<a id="module-settings-additive-528"></a>

## Module settings (additive, #528)

`ModuleManifest.settings?: ModuleSettings<C>` describes a generic editor over
`configSchema`: data-only fields, choices, nested records, ordered lists and
record variants, plus optional module CLI actions, computed notes and a pure
migration planner. Descriptions are validated at module load. The leaf kinds
are `text`, `number`, `toggle`, `choice`, `multichoice`, `tags` and `weights`;
`record`, `list` and `variant` compose them. Unlisted representable schema
fields appear through the generic renderer. Unsupported fields show their
complete JSON value read-only; unchanged JSON subtrees retain their bytes.
Modules do not contribute React settings implementations. Content renderers use the separately declared, build-time-bundled renderer seam. A module using settings has
a lowercase name matching `^[a-z][a-z0-9-]{0,30}$`.

Core reads `settings/<module-name>.json`, a JSON object without the reserved
`enabled` key. Own object keys merge recursively over the domain block in
brain config; arrays, scalars and null replace. The original `configSchema`
then parses the combined input and supplies defaults. Both active and dormant
modules use this path, including ordinary config checks and `brain validate`.
Invalid hand-edited settings fail validation rather than silently falling back.
Config reads expose effective validated module blocks. JSON never replaces
TypeScript logic or rewrites its source. Settings files and their parent may
not alias another path through symlinks; a symlinked brain root remains valid.

`brain module settings <name> --json` returns:

```text
{ module, key, state, canBeDormant, dormancyReason,
  schema, values, inherited, overrides, provenance, inheritedProvenance,
  revision, notes, ui: { fields, actions, migration } }
```

`schema` is generated from the declaration's Zod input schema, with
unrepresentable leaves shown read-only. `values` are effective validated
settings; `overrides` are the unnormalized JSON source object. `inherited`
shows values without that JSON, and provenance distinguishes `default`,
`brain-config`, `saved` and `migrated`. `revision` is an opaque quoted hash of
the loaded config source and settings bytes. Do not derive meaning from it.

`--set dotted.key=value` parses a JSON value when possible, otherwise a
string; numeric path components address existing arrays. `--stdin` accepts
the complete overrides object. Both use the same validated writer as the UI.
`--revision REV` requires a matching revision; CLI omission uses a freshly
read revision. `--preview` with `--set` or `--stdin` validates a draft and
computes module notes without writing. `--action <id>` invokes the declared
command in its owning module's namespace, using saved config and the existing
dormancy guard; it cannot be combined with a settings save.

Successful saves add `changed: boolean` and `commit: string | null` to the
snapshot. A changed save atomically replaces only the module JSON file and
creates exactly one git commit. Structurally unchanged requests preserve all
file bytes and produce no commit. The transaction lock serializes revision
checks, writes and commit. Stale revisions or a busy transaction return 409;
validation returns 422 with `{ error, status, errors: [{ path, message }] }`
and writes nothing. Unavailable modules return 404. A write/commit failure
restores prior files and target index entries, preserving unrelated staged
work. Pre-staged target changes are refused. These errors exit CLI 1.

`--migrate --preview` runs the module's pure planner and returns its source
preview, values, paths and revision. `--migrate --revision REV` applies that
reviewed plan through the same validator and transaction. Changed settings
and content are committed together once; stale input, validation, write or
commit failure changes neither source. Jobs moves known scoring keys from
criteria frontmatter into `settings/jobs.json.scoring`, retaining raw keyword
casing, flat/tiered forms, coercible numbers, odd match values and absent
optionals. Unknown scoring keys and unrelated frontmatter/prose stay in the
document. It proves identical `parseScoringConfig` outputs before writing.
Legacy frontmatter remains a read fallback until explicitly migrated.

`module list --json` adds `settings`, `canBeDormant` and `dormancyReason` to
loaded entries in its existing `enabled` array. A malformed module appears as
an unavailable row with `error`, while valid neighbors remain readable and
editable; actions still refuse globally invalid config. The Modules editor's
HTTP routes are listed as internal transport in [http-api.md](../http-api.md).
GET settings supplies ETag; PUT requires If-Match (428 when absent), passes
through field errors and 409 conflicts, and uses the CLI writer. Every route
uses the existing authenticated-principal and origin guards. Migration,
dormancy and actions are separate confirmed requests. Domain saves never
change the core-owned `enabled` flag, migrate instruction ownership, hot
unload a module or cancel running sessions.

<a id="guarantees-consumers-may-rely-on"></a>

## Guarantees consumers may rely on

- **Containment.** Everything the CLI writes stays inside the brain root.
  Config-supplied directories, module config paths, and caller-supplied
  document paths are repo-relative (no absolute, `~`, `..`, or control
  characters) and resolved through a symlink-aware canonicalizer, so neither a
  symlinked directory nor a dangling symlink redirects a write out of the repo.
  A CLI path argument may also be absolute: one inside the brain root is
  converted to a repo-relative path first, and one outside it is refused
  (0.45.0, #3422).
- **Mutating commands require an initialized brain.** `add`, `import`, `index`,
  `archive`, `accept-mtime`, `process`, `maintain`, `sync`, `skills sync`, and
  `setup`, plus `okf export`, exit 1 when no `brain.config` is found rather than initializing a
  stray directory. Read-only commands (including `skills lint`) still run.
- **OKF exports are derived and isolated.** `okf export` only writes inside a
  taxonomy-excluded directory, wipes that derived directory before generation,
  and never modifies source concept files. `okf check` is read-only and accepts
  third-party bundle directories.
- **`module list --json` cron entries are shape-constrained.** A container
  entrypoint materializes them into a crontab with root privileges, so `name`
  is kebab-case, `schedule` is a 5-field expression, and `command` is a plain
  `brain …` argument string — no newlines or shell metacharacters can appear.
  **A consumer should still re-validate before interpolating**, including the
  module KEY: defense in depth is the contract here, not producer trust.
- **`modules` config keys** must be an npm package specifier or a contained
  `./path`, and are canonicalized before `import()` — a symlink cannot make the
  loader execute code from outside the root.

<a id="recommended-consumer-hygiene"></a>

## Recommended consumer hygiene

Keep one **contract test** that runs `brain search "x" --json` and
`brain briefing` against a fixture brain and asserts the envelope shapes
above — cheap insurance against silent breaks.

<a id="configuration-exclusions"></a>

## Configuration exclusions

`exclude.files` contains exact relative file paths; `exclude.dirs` excludes
directories and their descendants, and `exclude.segments` excludes matching
directory segments at any depth. Directory pruning and output-directory
authorization consult only directory/segment rules, never exact-file rules.

**Breaking in the next minor release (approved in #224):** configuration
loading rejects `exclude.files` entries ending in `/`, which were previously
accepted and could make stats disagree with indexing. The error identifies
the field and value and directs the author to `exclude.dirs`. To exclude a
whole directory, replace `files: ["drafts/"]` with `dirs: ["drafts"]`.
Valid exact-file, directory and segment exclusions keep their semantics;
CLI JSON shapes are unchanged.

<a id="backend-confirmation-pattern-initialization"></a>

## Backend confirmation-pattern initialization

**Pre-1.0 breaking tightening (#251):** `compileConfirmPatterns` and both
first-party backend constructors reject a nonempty `confirmBashPatterns` list
if no regex compiles, before turn or tool activity. The server's
`BRAIN_UI_CONFIRM_BASH` regex list follows the same initialization rule. The
error names both configuration fields, preserves invalid-source diagnostics,
and directs the caller to repair the list or intentionally use `[]`; exact
error prose is not a machine schema.

Missing backend configuration still uses the shipped defaults, and explicit
`[]` still disables confirmation. Mixed lists report and skip invalid entries,
preserving the valid patterns, their matching order and effects. The server's
existing malformed-JSON and structural-entry fallback retains its semantics.
The rationale is recorded in [confirm-patterns.md](../decisions/confirm-patterns.md).

<a id="nullable-asset-enrichment"></a>

## Nullable asset enrichment

**Approved pre-1.0 breaking API change (#411):** `Enrichment.describeAsset`
from `@schlessera/brain` now returns `Promise<string | null>` rather than
`Promise<string>`. `createEnrichment` returns `null` when its completion
provider lacks vision (without calling `complete`) or returns empty/whitespace
text for an image or PDF. Non-empty output is trimmed and accepted even if it
equals the title. Errors still reject; `CompletionProvider.complete` and
`Enrichment.generateChunkContext` retain their string return types.

Callers handle `null` before persisting, caching or embedding a description.
Custom implementations return `null` for no description and non-empty strings
for success; always-successful implementations may retain `Promise<string>`.
The shipped `@schlessera/brain/testing` completion contract suite now asserts
`null` and zero completion calls for no vision, and `null` for empty output.
[Caller migration guidance](../extending/completions.md#migrating-asset-enrichment)
includes an example.

The indexer leaves undescribed assets on their document/chunk/FTS placeholders,
keeps them findable by title, and queues neither description cache entries nor
embeddings for them. A later `--embeddings` run retries unchanged assets. A
`null` report says only that no description was returned, without attributing
a cause. Existing cached strings are preserved, including title-equal strings;
this change prevents new fallback entries and does not identify old ones.
Use [`--forget-cache <path>` then `--embeddings`](../concepts.md#sidecar-caches)
to regenerate a known bad entry; forgetting resets sidecar and database state
for all assets sharing its bytes. Rebuilding only `brain.db` can reuse the old
sidecar and is insufficient.

<a id="backend-authoring-permission-toolkit"></a>

## Backend-authoring permission toolkit

The deliberate toolkit is exported from `@schlessera/brain-ui-sdk/server`:

| Operation | Public signature types / result |
| --- | --- |
| `decideToolPermission` | `ToolPermissionDecisionInput` → `ToolPermissionApproval | null` |
| `createToolPermissionRequest` | `CreateToolPermissionRequestInput` → `PermissionRequest` |
| `requestToolPermission` | `Pick<BackendBridge, "requestPermission" | "activity"> | null | undefined`, `PermissionRequest`, optional `RequestToolPermissionOptions` → `Promise<PermissionDecision>` |
| `checkEditedApproval` | `EditedApprovalCheckInput` → refusal message `string | null` |
| `compileConfirmPatterns` | `readonly ConfirmPatternSource[]`, invalid-source callback → `CompiledConfirmPattern[]` |

These operations, their exported types and every signature-reachable bridge,
activity and protocol type are intentional authoring surface. They remain
experimental until 1.0, then stabilize under the existing versioning policy;
this does not schedule or freeze 1.0 early. The API report records the complete
signatures and reachable types. The
[authoring guide](../extending/agent-backends.md#the-public-permission-toolkit)
shows the binding, and the
[decision inventory](../decisions/backend-authoring-toolkit.md) records the exact
public/internal classifications under #343 Q1/Q2.

Adapters decide before dispatch, honor denial and use the same snapshotted
`updatedInput` for checking and application. Missing bridges and no-grant
surfaces deny; no-grant surfaces never ask the host. A throwing denial-activity
reporter cannot change the decision. Bridge rejections remain rejections for
the adapter to translate. Edits introducing a per-use confirmation absent from
the original input are rejected, including a changed full shell command or
archive target; an own `__proto__` key is rejected. Allowed safe edits and
unchanged confirmed inputs may execute.

Confirmation sources accept strings and `{ pattern, effect }`, compiled
case-insensitively in source order. Mixed lists report invalid entries and
retain valid ones; a nonempty all-invalid list throws. `[]` is the intentional
opt-out. Explicit tool-name matching, tool grants versus command confirmations,
archive checks and enforced-turn posture remain promised behavior.

Bundled defaults can change with documented user-visible release notes while
preserving those guarantees. Their precise entries and wording are not frozen;
policy formats and behavioral guarantees are not exempt from versioning.
Subscription-auth action values, mapping and actionable instruction helpers
remain public under the existing wire contract; instruction wording may improve.

Pre-1.0 import migration: the SDK's `DEFAULT_CONFIRM_BASH_PATTERNS`,
`ARCHIVING_UPDATE_REASON`, `archivesDocument`, `bashCommand`,
`SubprocessEnvAudience`, `SUBPROCESS_ENV`, `filterSubprocessEnv` and
`parseSubprocessEnvExtra` move from `/server` to `/internal`. Claude's
`DEFAULT_CONFIRM_BASH_PATTERNS` alias and `VOICE_ALLOWED_TOOLS`, and pi's
`DEFAULT_PI_ALLOWED_TOOLS` and `TOOL_RISK`, move from their ordinary entries to
those packages' `/internal` entries. These explicit internal paths are for
first-party implementation sharing at the same lockstep version, with no
compatibility guarantee. Their existence does not define another extension
seam or classify the other exports covered by the package-wide inventory.
Operator environment configuration retains its documented meaning; the
subprocess implementation table is internal.

<a id="shared-geo-library-additive-525"></a>

## Shared geo library (additive, #525)

`@schlessera/brain-geo` is a concrete leaf library. Its root export supplies
`RoutePoint` (`lat`, `lon`, nullable `elevation_m` and ISO `time`), strict
`parseGpx`, `routePoint`, great-circle `distanceM`, travel-compatible
`routeMetrics`, `trimRoute`, `quantizeRoute` and `writeGpx`. Existing travel
commands retain their JSON types, strict rejection, rounding and serialization.
The [travel metric contract](../../packages/module-travel/README.md#route-import)
continues to apply; metrics/writing require nonempty valid geometry.

`parseTrackGpx(source)` adds recovered file geometry. It returns `segments`,
`warnings`, `kind` (`track` or `route`), `status` (`ok`, `partial` or `no_line`),
`partial`, `counts` (`input`, `retained`, `omitted`, `segments`) and `omissions`.
Each omission names its zero-based selected-source point `index`, primary
`reason` and all `reasons`: latitude/longitude missing-or-invalid or out-of-range.
Counts cover the selected track/route geometry, not foreign metadata or waypoints.
Every omitted point splits the geometry. Valid isolated points stay in the
returned sections as evidence; `no_line` means no section has two points.
Track sections take precedence when usable, otherwise usable routes do.
With neither, track evidence takes precedence over route evidence when present.
Malformed/unsafe/over-limit inputs throw rather than becoming partial results.

Both parsers use the same guarded XML reader. Recovery never modifies the source,
bridges gaps, changes optional unknown values or proves recording/travel from file
metadata. [Shared ownership and recovery](../decisions/geo-operations.md) explains
why the new policy is separate from travel's strict compatibility entry point.

`summarizeTrack(parsed, source)` returns the original counts/status, copied geometry,
file source, `[west,south,east,north]` bounds, start/end, shape, warnings, `unknown`
field/reason records and method metadata. Its `measurements` contain `distance`,
`ascent`, `descent`, `altitudeMin`, `altitudeMax`, `elapsed` and `movingTime`, each
with `{ value: number | null, unit: "m" | "s", scope: "usable_sections" }`.
Distance uses unsimplified great-circle edges on a 6,371,008.8 m sphere. Sections
with fewer than two points remain evidence but do not contribute measurements.
Known zero remains zero. Elevation requires complete eligible section samples;
ascent/descent share three-point-median smoothing and 3 m hysteresis. Elapsed
sums each section's ordered, complete first/last timestamp interval, retaining
pauses and excluding gaps; absent/invalid/decreasing timestamps remain unknown.
Moving time is always unknown with `estimator_not_in_scope`. No-line geometry has
unknown distance rather than a successful zero. Absent bounds/start/end and
unknown shape carry reasons as well. An optional recording claim retains its
text and `verified: false`; the library never infers recording from timestamps.

`normalizeTrack(sections, kind?)` accepts arrays of normalized point objects with
numeric `lat`/`lon`, optional `elevation_m`/`time` and a default `"track"` kind.
It returns the same `ParsedTrack` recovery/count/omission contract as GPX.
Malformed structure rejects; invalid coordinates omit/split, never coerce or
clamp. At most 200,000 points (including omissions) and 200,000 sections are
accepted. Missing/invalid metadata is unknown; caller input remains unchanged.
`EARTH_RADIUS_M` is the 6,371,008.8 m sphere used by all distance methods.

`nearestTrackPoint(track, query, toleranceM)` returns status/partial/counts,
`distance: {value: number | null, unit: "m"}`, closest `point: {lat,lon} | null`,
`location: {section,index,fraction} | null`, nullable `withinTolerance`, unknown
reasons and method metadata with `"great_circle_segment"`, radius, tolerance and
`"retained_geometry"` scope. Minor arcs include interiors; gaps remain absent.
Retained singletons and repeated points are valid spatial evidence. Empty geometry
and ambiguous antipodal edges yield unknown; invalid queries/tolerances reject.

`trackCoverage(A, B, {toleranceM, sampleSpacingM?})` returns status/partial, counts
for both inputs, direction `"A_relative_to_B"`, nullable ratio/covered metres,
usable metres of A, nullable `{minimumRatio,maximumRatio}` bounds, unknown reasons
and method parameters. Its `"arc_length_midpoints"` estimate measures only A's
usable sections within tolerance of B's usable sections. Bounds use distance's
1-Lipschitz property to expose uncertainty. The default spacing is
`max(0.1,min(5,toleranceM/4))` metres; explicit spacing is >0 and ≤1,000 m.
Tolerances are finite, nonnegative and at most Earth's half-circumference.
100,000 samples / 5,000,000 comparisons bound analysis; the comparison bound counts
the edge comparisons performed, and an input is refused only when that count is
reached (the sample bound still refuses before any comparison). Zero usable length in A,
no usable line in B, ambiguous antipodal geometry and analysis-limit exhaustion
return null ratio/covered length/bounds with reasons. Partial inputs remain partial;
no gaps are filled and no denominator is invented. All helpers require validated
`ParsedTrack` inputs from the shared parser/normalizer.

<a id="shared-geo-configuration-and-server-geocoding"></a>

### Shared geo configuration and server geocoding

The root `geoConfigSchema`, `GeoConfig` and `GeoConfigInput` describe concrete
configuration. All services are disabled/unconfigured by default; `userAgent`
defaults empty. Endpoints must be credential-free HTTP(S) URLs without query or
fragment. Geocoding has `enabled`, optional `url` and `publicServiceEligible`;
the public Nominatim endpoint requires the latter explicit responsibility flag.
Routing configuration holds per-mode prepared datasets and an off-by-default
eligible demo flag; Overpass holds an enabled flag and at most three endpoints.
Optional `cacheDir`, `cacheTtlMs` (0–30 days, default one day), `timeoutMs` and
`admissionWaitMs` (100 ms–60 s, defaults 5 s) and `minimumIntervalMs` (0–60 s,
default 1 s) configure the shared concrete clients. Public operator floors cannot
be lowered by configuration. No provider registry is added.

`@schlessera/brain-geo/server` exports `GeoClient`, result/candidate/attribution,
error/source and runtime-option types. `new GeoClient(config?, runtime?)` validates
configuration. Runtime options accept `fetchImpl` and shared `admissionDir`; they
default to real fetch and the user's global geo admission directory. The root
geometry/configuration entry point imports no server I/O.

`geocode(query)` and `reverse(lat,lon)` return `GeoResult<GeocodeCandidate[]>` with
`status`, nullable `value`/`source`/`error`, `warnings`, `attribution` and candidate
`counts`. Success is `ok`, multiple matches `ambiguous`, usable mixed replies
`partial`, and genuine empty matches `no_match`; disabled and failure statuses are
distinct. A candidate has display/summary/address, numeric point, nullable bounds
and OSM identity, unknown accuracy and its reason. Inputs validate before dispatch.
No-match is recognized from an empty search or the exact Nominatim reverse error;
an unrelated 404 is never fabricated as no-match.

Source reports service/endpoint, `fromCache`, nullable `fetchedAt`/`cacheAgeMs`,
`requestSent` and `transfer: {data,sent}`. Cache hits preserve fetch age and indicate
no new transfer. Errors distinguish `disabled`, `configuration`, `ineligible`,
`capability`, `input`, `timeout`, `network`, `http`, `admission_denied`,
`admission_timeout`, `bad_response`, `response_limit` and `cache_unavailable`, with
optional HTTP/retry details. Valid provider data retains attribution and qualified
accuracy. No transient failure is stored as no-match. Disk caching/admission is
shared across cooperating processes; the [geo guide](../../packages/geo/README.md)
documents local aggregation, bounds and fail-closed orphan recovery.

<a id="shared-routing-results"></a>

### Shared routing results

`GeoClient.route(points, mode)` accepts 2–100 ordered numeric points and a
`RoutingMode` (`car`/`foot`/`bike`). Configured entries carry `url` through the
route-service prefix, `profile`, `preparedMode`, `dataset` and `verification`.
The mode must match the declared prepared dataset. Public FOSSGIS entries also
require explicit eligible demo configuration and its verified endpoint/profile.
Otherwise the client returns a capability/eligibility error without transfer.

`RoutingResult` retains `request: {mode,points}` and `attempts` even with no route.
Its nullable `CalculatedRoute` contains `kind: "calculated"`, unsimplified geometry,
all requested/snapped waypoints and snap distances, ordered legs with nullable
distance/duration, unit-bearing aggregate distance (`m`) / duration (`s`), unknown
reasons and provider-calculation method metadata. Missing/invalid estimates remain
null and partial; zero remains zero. Geometry/waypoint/leg shape must match the
request. Calculated duration does not establish movement or recording.

The served source adds dataset name/prepared mode/profile/verification and
`fallback: {used,reason,primaryEndpoint}`. Cache hits retain these and original
fetch age. Every attempt lists endpoint/cache status/request transfer and error;
a cached demo result can follow a newly transmitted primary attempt. Cache identity
includes prepared dataset/mode metadata. Requested points are snapshotted before
asynchronous work and are never overwritten with provider-snapped points.

Status is `ok`, `partial`, genuine `no_route`, disabled or error. `NoSegment` has
error code `no_segment`; OSRM errors retain `serviceCode`. Invalid query/input and
disabled/capability errors remain distinct from no-route and are never cached as
it. The demo is off until explicitly enabled and eligible. A missing primary or
one genuine availability failure can use one matching demo attempt; denial,
admission/cooldown, invalid/no-segment/no-route and local storage failures cannot.
An endpoint never retries itself as its own fallback. No geometry is fabricated.

<a id="shared-overpass-poi-results"></a>

### Shared Overpass POI results

`GeoClient.poi(PoiQuery)` accepts exactly one of `near: {lat,lon}` or
`alongTrack: ParsedTrack`, `radiusM` (1–5,000) and 1–10 AND tag filters. Values
are exact strings or `true` for tag presence, never arbitrary QL/regex. Track
queries retain section gaps, including isolated points, and refuse beyond 2,000
points, 100 nonempty sections, 64 KiB UTF-8 QL or a radius-expanded 5-degree extent
on either axis/pole crossing. Wide/date-line track envelopes are spatial-budget
errors; valid source coordinates are unchanged. No track simplification occurs.

`PoiResult` extends `OverpassResult<PointOfInterest[]>` with query parameters/counts,
nullable recovered-track metadata (`partial`, original counts/omissions), response
counts, `truncated` and method/limit metadata. Status is `ok`, `partial`, genuine
`no_match`, disabled or error. A POI retains OSM identity, nullable name, point,
`position: node | bounding_box_center`, tags, `openingHours: {value,interpreted:false}`,
representative-point distance (`m`) to the query point/retained track and unknown
reasons. Missing/empty opening-hours text is null/`not_mapped`; there is no current
open/closed interpretation. Selection uses Overpass around geometry. A way/relation
center is a representative bounding-box center and may lie outside the radius;
its distance is not the distance to its entrance/full geometry. Distance uses the
shared sphere/minor arcs, never an invented gap. Empty/undefined track distance
stays null with a reason.

Responses contain at most 1,000 usable results. A 1,001st sentinel marks a partial
capped answer with one counted omission and warns that more may exist. More than
1,001 elements is `response_limit`; invalid/duplicate elements are counted omissions,
and wholly malformed nonempty responses fail rather than cache as no-match.
Opening-hours absence alone does not mean malformed data.

`OverpassResult<T>` retains all endpoint/cache/transfer/error attempts and source
fallback `{used,reason,primaryEndpoint}`. Ordered endpoint configuration is capped
at three, duplicates are attempted once, and a cached fallback remains visible
after a primary attempt. Genuine availability failures can fall through; admission,
cooldown, quota/resource denials and local storage failures cannot, even to a cached
alternate. HTTP 504 has Overpass resource-admission meaning. JSON resource/quota
remarks likewise refuse and persist cooldown; incomplete timeout remarks are errors,
never genuine empty matches. Attribution accompanies usable OSM replies.

<a id="shared-background-geometry-and-sdk-adapters"></a>

### Shared background geometry and SDK adapters

The geo root exports the existing SDK pure coastline helpers/types, without server
I/O. SDK server exports retain their names/types and alias the shared implementation.
`CoastlineConfig` additively accepts optional canonical `geo: GeoConfigInput` and
shared runtime `admissionDir`. Required legacy enabled/url/User-Agent and optional
timeout/fetch injection remain supported. `fetchCoastline(request, config)` retains
the exact `CoastlineResult` keys and result-or-empty/partial failure behavior;
`enabled:false` prevents all requests, including with a canonical config supplied.
Legacy settings adapt to concrete shared cache/admission without wire changes.

`GeoClient.coastline(CoastlineRequest)` returns `CoastlineServiceResult`, with the
existing geometry value and per-layer `queries: {layer,result}[]`. Layers are
`CoastlineLayer` (`coastline`, `roads`, `streets`); each result is
`OverpassResult<CoastlineLayerGeometry>` (`lines`, input/omitted counts). Its source
is the latest successful layer, or latest attempted layer if none succeeded; the
complete query list is authoritative for mixed sources/cache ages/transfers/errors.
Bounds are finite in-range ordered `[west,south,east,north]`, capped at 5 degrees
per axis; width is >0 and ≤16,384. Existing detail/tolerance/geometry algorithms
are preserved. Service geometry is bounded to 10,000 ways/200,000 vertices,
including malformed entries, and shared body/time budgets. Mixed malformed data
or failed layers with usable geometry are partial; no usable data after failure
has null value/error. Genuine empty successful geometry has `no_match` and empty
value. Refusal/configuration/local storage failures stop later layers. Attribution
and every layer's endpoint/fallback/attempt evidence remain available.

`reverseGeocode(coords, ReverseGeocodeConfig)` retains exactly
`{displayName,summary,address} | null`. Required legacy enabled/url/User-Agent
settings remain; additive optional `publicServiceEligible`, canonical `geo`,
`fetchImpl` and shared `admissionDir` select the concrete client/runtime.
Canonical service/cache configuration wins; legacy `enabled:false` still prevents
requests. Public Nominatim requires explicit informed eligibility, which is never
inferred from enabled and grants no permission beyond the public-service policy.
An ineligible public request is an existing nullable failure path, preserving raw
coordinates in the location tool. First-party backends default
`NOMINATIM_PUBLIC_SERVICE_ELIGIBLE` to false; only recognized truthy tokens opt in.
Configured nonpublic endpoints remain available. Responses are validated and
cached by endpoint/exact coordinates; transient failures are not cached as null.
No MCP/tool/result/wire shape or protocol revision changes.

<a id="canonical-consumer-configuration"></a>

### Canonical consumer configuration

`brain.config.ts`/JSON optionally accepts `geo` with the shared `GeoConfigInput`
shape and defaults. Root omission remains omission: parsing `{}` produces `{}`,
and new services remain off. `BrainConfig` is the authoring input type so the
new nested defaults do not require callers to write every optional field.
`defineConfig` remains a typed identity function; load-time schema validation
still validates the whole configuration. Core's optional geo response-cache
directory uses `repoRelativePathSchema` and resolves inside the brain through
`safeResolve`, including symlink containment. `repoRelativePathSchema` is
exported from `@schlessera/brain` for a module author's `configSchema`: a
setting that names a directory inside the brain (finance's `clientsDir`,
images' `imagesDir`) validates with it, which refuses absolute, `~`,
backslash and `..` paths before the module resolves the value under the brain
root.

SDK server additively exports `GeoConfig`, `GeoConfigInput` and `geoConfigSchema`
from the concrete geo library. UI server `CoastlineConfig.geo` is optional for
existing explicit configurations; `BRAIN_GEO_CONFIG_JSON` supplies it from the
environment, validated at startup. Relative response-cache paths resolve from
`BRAIN_PATH`; invalid/empty/malformed configuration fails rather than silently
using legacy public endpoints. Canonical service settings take precedence over
legacy Overpass settings. Legacy disabled prevents requests. Existing permanent
geometry cache keys/results and 5-degree route bounds remain unchanged.
The server environment setting is not forwarded to child processes by default.

<a id="local-vector-static-maps"></a>

### Local vector static maps

Geo server additively exports `staticMap(input, client)` and `GeoClient.staticMap`,
plus `StaticMapInput`, `StaticMapTrack`, `StaticMapPin`, `StaticMapResult`,
`StaticMapReason`, `StaticMapScale` and the track/pin/leg evidence types. Input has
optional `tracks: {track:ParsedTrack,source:TrackSource,label?}[]`,
`pins: {lat,lon,label}[]`, already-calculated `routes: RoutingResult[]`,
`bbox: [west,south,east,north]`, `title`, `widthPx` and
`background: "auto" | "none" | CoastlineServiceResult`. Omitted background is auto.
No routing request is made by a map call. A concrete prefetched background sends
no background request; `"none"` also sends none.

The result has `status: ok | partial | no_map`, `kind: geometry | track_only | none`,
nullable `reason`, nullable `png: Uint8Array`/`svg: string`, `widthPx`, nullable
`heightPx`/`bounds`, complete `text`, `title`, copied `tracks`/`pins`/`legs`/`routes`,
nullable `background`, `attribution`, `warnings` and `method`. Reasons are
`unsupported_projection`, `background_extent`, `background_unavailable`,
`background_omitted`, `no_spatial_input`, `unsupported_text`, `render_budget` and
`renderer_unavailable`. Every no-map outcome has null images and preserves complete
text/source/summary evidence. Invalid or oversized input throws.

Track evidence retains one-based index/label, full unsimplified `TrackSummary`, exact
original omission indices/reasons, and visible/cropped retained-vertex counts.
Pins retain original coordinates/label, one-based index, `drawn` and nullable reason
`outside_viewport | no_artifact`. Every requested adjacent route pair has a leg with
route/index/mode/from/to, `available` and nullable `distanceM`/`durationS`; genuine
zero remains zero. Route stops not represented by explicit pins gain numbered pins.
Missing route geometry never creates a line, and imported section gaps remain gaps.
All stops/legs remain in the full legend, including cropped stops.

The method records `spherical_web_mercator`, `source_vertices_in_mercator`, the
85.0511287798066-degree latitude limit, `gaps: preserved`, bundled IBM Plex glyph
outlines and nullable scale `{value,unit:m,lengthPx,latitude,
method:mercator_at_center_latitude}`. Unsupported polar/date-line/wrapping extents
preserve source coordinates rather than clamp them. Projectable bounds wider than
5 degrees per axis skip background querying and produce a plain image. Missing
background also produces a qualified plain image. Used OSM geometry/calculated
routes retain attribution; FOSSGIS-derived graphics additionally carry the
operator's CC BY-SA 2.0 graphics link. No browser, raster tiles, system fonts or
external resources participate in rendering.

Width is 320–2,048 integer pixels, default 1,024. Maximum inputs are 100 tracks,
1,000 explicit pins, 100 route results and 200,000 aggregate source-track/route/stop
points, including track omissions. Prefetched background is bounded to 10,000 ways/
200,000 vertices. Labels and provenance text are bounded and reject controls. A complete image/legend above
32 million pixels, 16,384 height, 200,000 text characters, 16 MiB SVG or 64 MiB PNG
gives a text fallback. Unsupported glyphs and unavailable local rasterization have
distinct reasons. No stop, leg, omission or attribution is silently truncated.

<a id="geo-cli-envelopes"></a>

### Geo CLI envelopes

`brain geo` adds the five subcommands below without changing old CLI/MCP/wire/
frontmatter contracts. Types are `GeoGeocodeOutput`, `GeoRouteOutput`,
`GeoPoiOutput`, `GeoTrackOutput` and `GeoMapOutput` in core's geo command. Each
machine invocation emits one JSON document; usage exceptions remain stderr-only.

| Command | JSON fields |
|---|---|
| `geo geocode <query>` | Complete `GeoResult<GeocodeCandidate[]>` plus `operation: geocode`, `request: {query}`. |
| `geo geocode --reverse lat,lon` | Complete same result plus `operation: reverse`, `request: {lat,lon}`. |
| `geo route lat,lon... --mode car\|foot\|bike` | Complete `RoutingResult` plus `operation: route`. |
| `geo poi --near lat,lon \| --along file.gpx --radius-m metres --tag key[=value]...` | Complete `PoiResult` plus `operation: poi`, nullable brain-relative `sourceFile`. |
| `geo track file.gpx` | Complete `TrackSummary` plus `operation: track`, exact `omissions`, nullable `nearest: NearestTrackPoint` and nullable `comparison: {summary:TrackSummary,omissions,coverage:TrackCoverage}`. |
| `geo map [file.gpx...] --out file.png` | Complete `StaticMapResult` except `png`/`svg`, plus `operation: map`, nullable `artifact: {path,format:png,bytes}`. |

Coordinates are latitude,longitude in CLI arguments. Bbox order remains west,
south,east,north. Route mode is required and ordered stops remain intact. POI
requires exactly one spatial form, explicit radius and 1–10 exact AND filters;
repeatable bare keys mean presence and duplicate keys refuse. Track nearest/
comparison requires explicit `--tolerance-m`; optional `--sample-spacing-m` needs
comparison. Counts, partial status, model, tolerance, direction and unknown reasons
remain the shared results; originals are never rewritten.

Map accepts repeatable `--pin lat,lon,label` (commas after the first two belong to
the label), optional repeated routing `--point lat,lon` with required `--mode`,
`--bbox`, `--title`, `--width` and `--no-background`. Routing resolves before the
static map operation; this is explicit requested traffic rather than a hidden
route calculation in rasterization. Output is brain-relative PNG, requires an
initialized brain and explicit `--out`, and replaces a chosen regular file.
Containment checks include symlinks and repeat after asynchronous resolution;
scratch uses its existing genuine/ignored-directory write and pruning rules.
No-map returns null artifact and does not create its destination. Complete text/
provenance/omissions remain in the JSON while binary PNG/SVG contents are omitted.
Aggregate map input counts omitted source points as well as retained geometry.

Human mode prints source, fetch/cache age, all transfer attempts, dataset/fallback,
unknown estimates and applicable attribution. Exit 0 covers valid/partial results,
genuine no-match/no-route and documented map/text fallback; input/usage is 1 and a
failed service command/storage/local renderer is 2. Typed service input errors may
emit their one JSON result with exit 1; parse/path/usage exceptions print only to
stderr. `brain render` retains its existing envelope/network-denied behavior:
callers inline the already-created local PNG as data before invoking export.

<a id="imported-track-files-in-chat-additive"></a>

### Imported track files in chat (additive)

`ClientChatMessage.files?: { kind: "file"; path: string }[]` references validated
originals in the existing share staging directory. The host resolves and reparses
those originals before first, queued, native follow-up and retry dispatch. A client
cannot supply trusted coordinates, measurements or a replacement source path.
Images remain in `attachments`; at most `SHARE_MAX_FILES` (10) files and images,
with `SHARE_MAX_TOTAL_BYTES` (50,000,000) total decoded/original bytes, may accompany
one message. Existing image-specific limits still apply. Bad references fail as
`ATTACHMENT_REJECTED`, before a backend runs.

The paired UI transports `POST /api/track-upload` and `GET /api/tracks` are
[internal HTTP routes](../http-api.md#imported-track-ui-transport-526); their
published socket/block behavior remains this additive contract.

`POST /api/track-upload` uses the existing authenticated, same-origin multipart
boundary, concurrency and total-body caps. It admits validated GPX, KML 2.2 and
the supported GeoJSON subset only. `TRACK_MAX_FILE_BYTES` is 20 MiB, matching the
shared parser; a larger track returns `413 {error:"file_too_large",limit}`.
Ordinary JSON, PDF, CSV, unsupported formats, malformed or unsafe structures
return `422 {error:"unsupported_track",message}`. A title/text without a track
cannot bypass admission. A cancelled uncommitted stage is removed. Originals are
written unchanged through the existing atomic staging path; no knowledge-base
content is created. Existing `POST /api/share` retains generic file intake and
never labels an unvalidated file as a track.

An initial accepted retry receipt can include canonical `files` for the new
local user row; receipt status queries still disclose no original input.

`SharedFileMeta` additively carries `incomingName?`, `detected?:
"gpx"|"kml"|"geojson"` and `summary?: TrackFileSummary`. Validated nameless,
extensionless or generic `.bin`, `.dat`, `.tmp`, `.xml` and `.json` tracks get a
detected format extension in their sanitized, collision-safe staged name.
`sha256?` identifies a validated original; exact retries check the original
before accepting and refuse changed or unavailable files. Incoming display
name/MIME, detected format and actual staged name/path remain
separate bounded, inert metadata. `TrackFileSummary` is the shared `TrackSummary`
without geometry, plus input waypoint count and omitted waypoint count. Replayed
user messages add `files?: SharedFileMeta[]`; the operational UI database retains
this metadata, not authoritative content or original bytes. Only a byte-identical
recorded server context is removed from replay text. User-authored lookalikes
remain user text.

`GET /api/tracks?path=<staged reference>` returns `TrackFileView`: the shared
`ImportedTrack` plus canonical `file: SharedFileMeta`, recomputed from the original.
Unavailable, expired or unsupported originals return `422 {error:
"track_unavailable",message}`; a missing/overlong path returns 400. Reads enforce
containment, regular-file/no-symlink checks and actual byte limits.

Retry for a file-backed request is advertised only after the server checks
the original bytes, before consuming eligibility. The session catalog is
internal to the server (#1053).

`show_block` adds `{kind:"track",source:{path:string},title?:string}`. The source
is a staged reference only: no model-authored geometry, viewport, metric or
provenance field. The client resolves the original through the route above.
The classifier does not infer track blocks from prose. `TrackMap` is a
presentation-only kit component; `MapView.fitPoints` fits a track envelope
without extra pins, and `MapPin.marker` distinguishes start/end shapes and their
`S/E` merge. Existing place-map behavior stays unchanged.

Imports recover invalid coordinates into separate usable sections with exact
counts/reasons. Every omission and original section boundary breaks both drawing
and measurement. Valid zero, repeated and polar coordinates remain source
coordinates. Optional invalid/missing elevation and timestamps remain unknown;
elapsed includes pauses within sections and excludes gaps, with incomplete or
non-monotonic required times unknown. Moving time remains unavailable. Elevation
uses the shared three-point median/3 m hysteresis and complete eligible altitude
input. Values cover `usable_sections`; recovered values say partial. Formats and
timestamps never establish recorded travel: coordinates are file-provided.

`parseImportedTrack` in `@schlessera/brain-geo` owns adapters: GPX track/route and
waypoints; KML LineString, MultiGeometry and Point, with no NetworkLink, Model or
polygon import; GeoJSON LineString, MultiLineString, Point/MultiPoint and their
Feature/collection wrappers, with no alternate CRS or polygons. XML is strict,
UTF-8/ASCII, entity/DTD-free; input is bounded to 20 MiB, 200,000 total line and
waypoint points and 128 nesting levels. The original is never rewritten. Shared
measurement input and displayed lines are unsimplified in this cut; all retained
points remain drawn unless the entire projection is unsupported.

The static map retains a labeled track-only line when background geography is
unavailable or its drawn envelope exceeds either 5-degree query axis. It sends no
oversized geography request. A Mercator/padded frame outside the supported
latitude/longitude range gives a clear reason with the complete summary,
waypoints and original reference, without clamping/wrapping source points. PNG/PDF
sharing resolves file and optional geometry before composing static HTML; the
scriptless renderer performs no network fetch. An expired original refuses track
export rather than drawing an empty frame.

A host's manifest must advertise MIME types together with extensions. Extend its
existing generic/image entries with these track entries; use the SDK worker
handler at the same action. The generated-host change is tracked separately in
[brain-hosting-template#10](https://github.com/schlessera/brain-hosting-template/issues/10).
The example is checked through `registerShareTarget` and actual multipart parsing.

<!-- track-share-target-example -->
```json
{
  "share_target": {
    "action": "/share-target",
    "method": "POST",
    "enctype": "multipart/form-data",
    "params": {
      "title": "title",
      "text": "text",
      "url": "url",
      "files": [{
        "name": "files",
        "accept": [
          "application/gpx+xml", ".gpx",
          "application/vnd.google-earth.kml+xml", ".kml",
          "application/geo+json", ".geojson",
          "application/json", ".json"
        ]
      }]
    }
  }
}
```
<!-- /track-share-target-example -->

A `.json` or generic MIME/name is identified by validated contents. Ordinary JSON
still receives no track summary. See the [GPX schema](https://www.topografix.com/GPX/1/1/),
[KML reference](https://developers.google.com/kml/documentation/kmlreference) and
[GeoJSON RFC 7946](https://datatracker.ietf.org/doc/html/rfc7946) for source formats;
the supported subset and recovery policy above govern this import contract.

<a id="pi-native-endpoint-routing-breaking-routing-migration-762"></a>

## Pi native endpoint routing (breaking routing migration, #762)

Explicitly declared built-in pi provider/model profiles are validated against
the supported catalog, then resolved from the same configured native
`ModelRuntime` used for inference. New ordinary/autonomous turns honor native
`models.json` endpoint configuration. Ordinary persisted resumes use that runtime
without overriding their saved model and still refuse native model fallback.
The brain's transcript directory is independent of native agent-directory
model/auth/cache discovery. No new profile endpoint field, schema, custom-model
discovery or provider seam is introduced.

On every inference request, a native authentication-supplied endpoint wins;
otherwise the configured model endpoint is used. A configured proxy is
conditional on native authentication not supplying an endpoint. A differing
native auth endpoint alone is not a configuration refusal. The backend neither
forces native credentials to a configured URL nor duplicates credential
discovery/refresh, subscription/account routing or billing ownership. Native
refresh may contact authentication servers. Selected provider/model identities
and declared picker profiles stay fixed. A resident session retains its runtime;
no hot-reload promise for `models.json` is added.

This newly honored routing replaces previously ignored endpoint configuration
for new sessions. Review native model/auth configuration when adopting the
change. The [2026-10-03 endpoint policy](../decisions/pi-endpoint-routing.md) records
the prior maintainer ruling and approved migration: `contract`/`breaking`, a
`CONTRACT:` commit and same-commit backend/contract guidance plus a named minor
changeset before 1.0 (major from 1.0). No dependency change or release date is
selected. Autonomous nonpersistence, exact tool authority, loaded-runtime
compatibility and the containment/dispatch gates remain binding; endpoint
support does not enable autonomous execution.

<a id="scheduled-tasks-additive-914"></a>

## Scheduled tasks (additive, #914)

`brain schedule add|list|cancel|reconcile|due` and the authenticated host
routes below store and inspect scheduled tasks. **They never run one.** No
dispatcher is wired: every stored task reports `executionAvailable: false` with
`blockedReason: "dispatch_disabled"` until the Queue runtime trigger (#915)
exists and [#689](https://github.com/schlessera/brain-kit/issues/689) enables it.
Bridge tools (#916) and PWA review (#917) remain prepared below, not shipped.
Types, bounds and receipts are the ones in the
[prepared contract](#scheduled-task-contract-preparation-913), with the
refinements this section lists; where the two differ, this section wins.

**Storage.** The definition is `context/scheduled-tasks/definitions/<taskId>.md`
under the canonical brain root; cancellation moves it to
`context/scheduled-tasks/retired/`. Core excludes `context/scheduled-tasks`
from indexing by default ([configuration](../configuration.md#exclude)), so a
forced `brain index` neither reads nor removes definitions. Frontmatter values
are canonical JSON (valid YAML flow syntax) in the fixed order
`schedule_schema`, `id`, `when`, `scope`, `limits`, `notifyOnSuccess`; the body
is the exact prompt. A file that is not byte-identical to the approved snapshot
quarantines the task (`definition_drift`); the host never rewrites it. The
approved snapshot, fingerprint, approval, receipts and occurrences live in the
UI operational database and travel with the [operational backup](../inbox-recovery.md).
A restore pauses every enabled task as `restore_pending` and marks each
outstanding occurrence `unknown`; only operator reconciliation (below) reopens
them.
Publication is refused (`unsupported_capability`) when Git would ignore the
definition path.

**Supported tools.** The host accepts only `brain_read`, validated against the
core tool's registered input schema; its `path` must be an approved target.
Any other tool, a model alias, or non-empty `egress` is `invalid_request`
(no supported tool uses the network). Targets must be exact, normalized,
non-hidden brain-relative paths outside `context/scheduled-tasks`,
`context/policies`, `brain.config*` and `brain.db*`, with no symlinked
component. A variable input may not vary a target path.

**Execution policy.** The reviewed `executionPolicy` is the host's default
backend ID, its preferred profile ID (or null) and the operator-configured
`BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS`. While that variable is unset, proposals
are refused with `unsupported_capability`. Any change to the policy before
approval or publication is `definition_conflict`; propose again.

**HTTP refinements.** `POST /api/schedules/proposals` accepts an optional
`clientTimeZone` beside `{key, definition}`: the CLI's `--client-time-zone`.
An invalid explicit or client zone is `invalid_request`; neither falls back.
`POST /api/schedules` takes `{proposalId, approvalId?}`: the stored approval
for that proposal is used when `approvalId` is omitted, which lets a creator
publish after an operator approved elsewhere. Only the proposal's creator can
publish it. Approval requires an `owner` principal (password mode) or the
ambient principal (other modes); a delegated `agent` credential gets
`unauthorized`. Delegated principals see and cancel only the tasks they
created; operators see all. The occurrence stop route is not mounted yet.
All responses carry `Cache-Control: no-store`.

**CLI.** Syntax and envelopes are the prepared ones. `add --approve` prints the
whole materialized envelope, execution policy and fingerprint on stderr and
grants only when the operator types `approve` on an interactive terminal; with
no TTY, or any other answer, it exits 1 with `approval_required` and the stored
proposal ID. `--attempt-timeout-ms` and `--max-operations` form one reviewed
`limits` object; a missing half takes its default. The scope file is a
regular, non-symlink file of at most 8 KiB holding one JSON object. In JSON
mode, argument errors are `{ok:false,error:{code:"invalid_request",...}}`, exit
1; `credential_file_invalid` exits 1; `server_unavailable`,
`unsupported_capability` and `invalid_response` (including any redirect, which
is never followed) exit 2. Every success envelope is schema-checked before it
is printed.

**Operator reconciliation.** `POST /api/schedules/:id/reconcile` takes
`{key, decision: "reopen"}` and answers 200 `{ok: true, changed, task}`. It is
the verified operator decision the record requires before a task paused as
`restore_pending` or `unknown_effect` may run again: only an operator
principal (the same rule as approval) may make it; a delegated `agent` gets
`unauthorized`, or `not_found` for a task it cannot see. The host still
requires the definition file to match the approved bytes and the host's
execution policy to match the approved one (otherwise `definition_conflict`),
and a usable creator (otherwise `unauthorized`). It refuses while the operational restore marker is pending
(`unsupported_capability`). When a completed restore named a different brain
directory, the first reconciliation binds the ledger to it; the root identity
and every fingerprint are unchanged. Unknown occurrences keep their outcome
and their due instants stay consumed, so nothing is replayed; a one-off with
nothing left to run, or a recurrence past its `endAt`, becomes `expired`
instead of `active`. Keys are receipts as for cancel: a matched replay, or a
task with nothing to reconcile, answers `changed: false`; a key reused for
another task is `key_conflict`. `brain schedule reconcile ID --key KEY` shows
the task and its last occurrence on stderr and sends the decision only when the
operator types `reopen` on an interactive terminal; otherwise it exits 1 with
`approval_required`. Its JSON is the route's envelope.

**Occurrence admission (not wired).** The UI server package contains the
private admission boundary #915 will drive. It turns a task's latest fresh due
instant into one occurrence and its first Queue item in one immediate
transaction; concurrent callers in any process admit it once, and instants
arriving while work is outstanding are skipped as busy. Admission and every
start require the creator and the approving operator to still be usable
(otherwise `blockedReason: "authority_unusable"`) and the host's current
execution policy to equal the approved one (otherwise `"backend_unavailable"`,
which `list` and `due` also report). A start refused for one of these reasons
makes no model call and ends that occurrence `failed`, so a later due instant
can run once the cause is fixed. At or after an approved `endAt`, queued
or retrying work expires instead of starting. The Queue claim reserves
budget as for any autonomous work, and the start transaction is the
cancel-versus-start boundary. Each attempt gets the approved
`attemptTimeoutMs` (at most 600000 ms, never past the occurrence's 24-hour
expiry), and its claim is released only after the backend unwinds. Retries,
yields and continuation items share the occurrence's `maxOperations`. An
attempt that died before its backend acquired the reservation retries; one
that died after it is `unknown`, is never replayed, and pauses its task as
`unknown_effect`. A one-off ends `completed`, `failed` or `expired` with its
occurrence. No route, CLI command or core runner reaches this code, and the
production app constructs none of it.

<a id="scheduled-task-contract-preparation-913"></a>

## Scheduled-task contract preparation (#913)

**Selected design; partly implemented.** The [scheduled-tasks
record](../decisions/scheduled-tasks.md) supplies the six approved policies and this
bounded specification for #914–#917. [Scheduled tasks (#914)](#scheduled-tasks-additive-914)
ships the definition store, approval, CLI and HTTP routes except occurrence stop.
The bridge tools, occurrence stop, runtime dispatch and Activity/notification
correlation below remain unimplemented, and no permission grant or dispatch exists.
Consumers must not infer availability from these examples. Implementation adds
its actual schemas/exports/routes/receipts, compatibility tests and minor
changesets in `CONTRACT:` commits; #689 still gates production execution.
Existing contract shapes above are unchanged.

<a id="shared-definition-and-response-types"></a>

### Shared definition and response types

All new request/nested objects are strict: reject unknown fields, duplicate
JSON/YAML keys, nonfinite numbers, invalid UTF-8 and NUL. Decoded control
characters are rejected in IDs, paths, origins, names, operation and cursor;
textual prompt/tool-input values may contain LF/TAB. IDs and keys match `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`;
IDs are host-minted and keys are caller-chosen per authenticated principal/root/
operation. Date values are valid offset/Z ISO instants, normalized to UTC `Z`;
responses use integer milliseconds for durations such as `attemptTimeoutMs`
and integer counts for counters, not interchangeable date/string values.

The JSON request definition is exactly:

```ts
type ScheduleDefinitionInput = {
  prompt: string;
  when: { kind: "at"; at: string; timeZone?: string }
      | { kind: "cron"; cron: string; timeZone?: string; endAt?: string | null };
  scope: {
    operation: string;
    tools: { name: string; inputs: JsonObject }[];
    targets: string[];
    egress: string[];
    variableInputs: {
      pointer: string;
      bound: { kind: "enum"; values: JsonScalar[] }
          | { kind: "string"; maxBytes: number }
          | { kind: "number"; min: number; max: number };
    }[];
  };
  limits?: { attemptTimeoutMs: number; maxOperations: number };
  notifyOnSuccess?: boolean;
};
```

`JsonScalar` is null/boolean/string/finite number; `JsonObject` is bounded JSON
with no prototype/authority fields and recursively validated against the selected
registered tool's actual input schema. Max JSON nesting is 8, arrays 32 members,
objects 32 own keys. Scope is at most 8 KiB serialized; prompt is nonempty after
whitespace validation and at most 16 KiB UTF-8. Preserve its approved text.
Operation is nonempty, at most 256 UTF-8 bytes. At most 16 tools, 32 exact
brain-relative target paths (256 bytes each), 16 exact normalized tool-egress
origins (256 bytes each), and 32 variable leaves are allowed. No command/template
interpolation or arbitrary executable schemas. A variable pointer names an
existing tool-input leaf; enum contains 1–32 bounded scalars, strings have a
positive maxBytes <= 16384, numeric min/max are finite and ordered. It cannot
change tool names, target paths, egress, timing, limits, actor or authority.
All undeclared leaves retain exact approved values. Reject duplicates and
unregistered/unsupported inputs; string bounds do not bypass tool validation.

`when` is an exclusive union, with the validated/resolved IANA zone persisted
on both forms. CLI can supply a validated client zone explicitly; the bridge
obtains its fallback zone from verified turn `ClientEnvironment`, never model
text. If neither is usable, disclose UTC. An explicit invalid zone is an error.
Optional recurring endAt is a future offset/Z instant at first publication;
omission materializes to null. It is an immutable scheduling window, not a
live-attempt stop: at now >= endAt invalidate future/unstarted work and stale
continuations, report configuration expired, and retain a started attempt under
its original authority/deadline/freshness. Due eligibility also requires
evaluatedAt < endAt when set. Cron is <= 128 bytes and follows the record's five-field numeric grammar,
including Sunday 0/7 and bounded lists/ranges/positive star/range steps. If either
day field begins with `*`, both day predicates must match, including its step;
otherwise either may match. Reject extra fields, impossible calendars and
unsupported extensions.
First creation requires a future offset/Z one-off. A matched recorded retry
returns its original receipt even after that date passes.

Missing limits materialize to `{attemptTimeoutMs:600000,maxOperations:3}`;
provided values are positive safe integers with timeout <= 600000 and
maxOperations <= 3. Missing notifyOnSuccess materializes to false. These values
are reviewed and immutable. They grant neither budget capacity nor execution.
Definition files have exactly `schedule_schema:1`, host `id`, materialized `when`,
`scope`, `limits`, `notifyOnSuccess` as frontmatter and `prompt` as the body.
Max file size is 32 KiB; the canonical fingerprint covers all materialized fields,
exact prompt, host root/creator and the approved host-selected execution policy.
The file carries no actor/approval/runtime/control-state authority. Task definition
is the retained approved snapshot, not a claim that a drifted raw file is approved;
definition_drift/missing-file status quarantines it without silently rewriting it.

`executionPolicy` is server-owned `{backendId:string, profileId:string|null,
inferenceOrigins:string[]}` (each ID <= 128 bytes, at most 16 normalized origins).
Operator review sees it alongside scope; callers cannot select its fields, prices,
billing identity or emergency reserve. Runtime/profile changes cannot widen the
approved tool/input/target/audience bounds. Current backend availability,
conservative billing evidence and daily admission still apply.

```ts
type ScheduleDefinition = Omit<ScheduleDefinitionInput, "when" | "limits" | "notifyOnSuccess"> & {
  when: { kind: "at"; at: string; timeZone: string }
      | { kind: "cron"; cron: string; timeZone: string; endAt: string | null };
  limits: { attemptTimeoutMs: number; maxOperations: number };
  notifyOnSuccess: boolean;
};
type OccurrenceState = "queued" | "running" | "unwinding" | "waiting_for_action"
  | "retrying" | "completed" | "failed" | "cancelled" | "expired" | "unknown";
type ScheduleResult = { state: "available" | "pruned" | "unavailable";
  text: string | null }; // UTF-8 text <= 4096 bytes; available implies text != null
// pruned/unavailable require text == null; a reference is not result availability.
type ScheduleOccurrence = { id: string; taskId: string; dueAt: string;
  expiresAt: string; state: OccurrenceState; operationsUsed: number;
  maxOperations: number; runIds: string[]; result: ScheduleResult };
type BlockedReason = "dispatch_disabled" | "budget_disabled" | "capacity"
  | "authority_unusable" | "definition_drift" | "backend_unavailable"
  | "unknown_effect" | "occurrence_limit" | "restore_pending";
type ScheduleTask = { id: string; definition: ScheduleDefinition;
  creatorPrincipalId: string; createdAt: string;
  zoneSource: "explicit" | "client" | "utc_fallback";
  state: "publishing" | "active" | "paused" | "cancelled" | "completed" | "failed" | "expired";
  executionAvailable: boolean; blockedReason: BlockedReason | null;
  nextDueAt: string | null; lastOccurrence: ScheduleOccurrence | null;
  compensationPending: boolean };
type DueCandidate = { taskId: string; occurrenceId: string; dueAt: string;
  expiresAt: string; admittable: boolean; blockedReason: BlockedReason | null };
```

Returned `definition` includes all defaults/resolved zone, not optional omissions.
Host-owned zoneSource reports the original resolution, including disclosed UTC fallback.
A `publishing` task cannot dispatch. `active` describes a valid enabled definition,
not successful/available execution. `paused` includes unknown-effect/drift refusal;
completed/failed/expired are terminal one-off states; expired also records an
ended recurring configuration without inventing a successful occurrence. Recurring occurrence failure does
not erase future configuration; unknown effects pause it. Cancelled tombstones
remain inspectable. `nextDueAt` is null when no future occurrence is eligible;
`lastOccurrence` is null before an actual durable occurrence. `operationsUsed`
is an integer 0..maxOperations and runIds contains at most three real attempt IDs;
unstarted scheduling facts do not fabricate Activity roots. Only running/unwinding
states describe a started attempt. Request keys, task IDs, original-due occurrence
IDs, Queue item IDs and run IDs remain distinct.

Due candidates are read-only computed eligibility at `evaluatedAt`, not claims,
persisted occurrences or a promise of execution. The same unconsumed candidate
can recur in successive queries. One outstanding occurrence suppresses a new
candidate; otherwise choose the latest unconsumed due instant with
`dueAt <= evaluatedAt < expiresAt` (expiresAt = dueAt + 24h). Authority/budget/
backend/restore refusal is visible in admittable/blockedReason. Querying due
never advances the scheduler cursor, changes counters or creates model work.

List/due requests accept limit (default 25, integer 1..100) and optional opaque
cursor <= 1024 bytes. List supports only state (one Task state) and id (exact task
ID); due supports only the paging inputs. Responses are bounded to 512 KiB; a
page may stop before its requested limit to respect that byte cap, with a cursor
that advances past the last returned row. One entry must fit; never return an
unchanged cursor/empty page that cannot progress. Stable ordering is createdAt/id
for list, dueAt/taskId for due. Host-signed cursors bind root, authorized actor,
operation/filters, initial creation cutoff/evaluatedAt and last ordering tuple,
with 15-minute expiry. Invalid/mismatched cursors fail; no client SQL/offset.
State/authority may change between pages and must be revalidated for mutations;
pagination does not promise a frozen operational snapshot.

Exact response field types are:

```ts
type AddScheduleResult = { ok: true; created: boolean; task: ScheduleTask };
type ListSchedulesResult = { ok: true; tasks: ScheduleTask[]; nextCursor: string | null };
type CancelScheduleResult = { ok: true; changed: boolean; task: ScheduleTask;
  runningOccurrences: ScheduleOccurrence[] }; // at most one started occurrence
type DueSchedulesResult = { ok: true; due: DueCandidate[]; evaluatedAt: string;
  nextCursor: string | null };
type StopOccurrenceResult = { ok: true; requested: boolean; occurrence: ScheduleOccurrence };
```

Proposal success is `{ok:true,proposal:ScheduleProposal}` (the exact fields/types
specified below, including materialized ScheduleDefinition); approval success is `{ok:true,approvalId:string}`. All success
booleans above are literal/boolean as shown; no additional opaque transport
wrapper. runningOccurrences contains only actually started running/unwinding
work, even if the task is now cancelled.

<a id="approval-endpoints-and-receipts"></a>

### Approval, endpoints and receipts

Creation has proposal, verified review and publication stages in the same host.
A proposal stores no authoritative definition and enables no execution. Proposed
supported HTTP endpoints are all mounted behind normal auth/root/principal checks:

| Method/path | Exact input | Exact success |
| --- | --- | --- |
| POST /api/schedules/proposals | `{key, definition}` | `{ok:true,proposal}`; 201 new, 200 matched replay. |
| POST /api/schedules/proposals/:id/approve | `{fingerprint,decision:"approve"}` | `{ok:true,approvalId}`; 200. |
| POST /api/schedules | `{proposalId,approvalId}` | `{ok:true,created,task}`; 201 new, 200 matched replay. |
| GET /api/schedules | list paging/filter query | `{ok:true,tasks,nextCursor}`; 200. |
| POST /api/schedules/:id/cancel | `{key}` | `{ok:true,changed,task,runningOccurrences}`; 200. |
| GET /api/schedules/due | due paging query | `{ok:true,due,evaluatedAt,nextCursor}`; 200. |
| POST /api/schedules/occurrences/:id/stop | `{key}` | `{ok:true,requested,occurrence}`; 200. |

`proposal` is exactly `{id,taskId,key,definition,zoneSource,executionPolicy,fingerprint,expiresAt,
approvalState}`; fingerprint is 64 lowercase hex, expiry is 15 minutes from initial
proposal, approvalState is pending/approved. Proposal id and its reserved future taskId are
distinct host-minted IDs; neither is execution. The fingerprint
uses the materialized stored definition `{schedule_schema:1,id:taskId,prompt,when,
scope,limits,notifyOnSuccess}`, rootIdentity, creatorPrincipalId and executionPolicy. Canonical inputs/key are bound to the
authenticated creator/root before approval. Matched retries return the original
resolved definition/zone/expiry; changed payload conflicts. Expired unconsumed
proposals require a new request/approval, without reviving a retired task.

Only a verified operator decision may create approvalId: normal auth alone,
agent credentials, a fingerprint, or an "approved" payload is insufficient.
The approve route enforces the existing server-resolved operator authority
(owner-kind for principal-cookie mode, the configured operator in ambient modes),
checks current proposal/creator, and records actor/channel/time and the immutable
fingerprint/nonce. Bridge requests obtain this record through the trusted host
permission/Action path, not a model-visible approve tool. CLI explicit review
uses its operator credential and confirmed exact fingerprint; a delegated
credential can propose/query but cannot self-approve. Stored receipt/provenance,
not a claimed input channel or User-Agent, decides eligibility. Unavailable
operator provenance refuses approval honestly.

approvalId is opaque (ID bounds above), linked to that exact proposal/root/creator/
operator/fingerprint, expires with an unconsumed proposal and is consumed once
by publication. The host rechecks current actor authority and matching definition/
execution policy before publishing, including first-publication future one-off
and recurring endAt validation.
Concurrent uses return the one original
receipt or conflict; no broad reusable grant. No prompt/actor/profile/trust/billing
field is accepted on publish/cancel/stop. Replay reads the original publication
receipt before consumed-token/past-date checks, still under current authentication.
It returns the task's current retained state; never recreates a cancelled file,
resets counters or transfers creator authority to a replacement credential.

Cancel keys bind exact task/action within caller/root. Repeated matching cancel
returns changed:false and current retained task/runningOccurrences; a changed
payload conflicts. Cancellation atomically invalidates future/unstarted work
and stale Action continuations, journals retirement and keeps receipts. Started
attempts retain their approved snapshot and current authority/expiry limits; an
authorized move of unchanged definition bytes is not drift or a running stop. It
returns started running/unwinding occurrences honestly, not "agent stopped".
Stop keys separately bind an occurrence/action; requested means cancellation
requested, not backend drained or prior effects undone. Query until terminal;
release only after actual unwind. Pending future cancellation is independent.

<a id="cli-and-tool-mapping"></a>

### CLI and tool mapping

Prepared core syntax (all use explicit --server, optional --credential-file and
--json; argument flags are strict):

```text
brain schedule add --key KEY --prompt TEXT (--at ISO|--cron EXPR)
  [--time-zone ZONE] [--client-time-zone ZONE] [--end-at ISO] --scope-file FILE
  [--attempt-timeout-ms N] [--max-operations N] [--notify-success] [--approve]
brain schedule list [--id ID] [--state STATE] [--limit N] [--cursor CURSOR]
brain schedule cancel ID --key KEY
brain schedule due [--limit N] [--cursor CURSOR]
```

--end-at is accepted only with --cron. scope-file contains the strict scope object, at most 8 KiB, is a regular
non-symlink file and grants nothing. CLI add submits a proposal; --approve displays
the entire materialized envelope/execution policy/fingerprint and requires explicit
operator confirmation before the authenticated approval request. No TTY/affirmative
operator confirmation means no automatic grant. A pre-approved matching proposal
can publish on a later add retry without --approve; pending proposals return
approval_required with the bounded proposal ID in the message, allowing the
operator to identify its stored review; no approval secret is exposed. A terminal prompt does not replace the host's operator checks.
JSON successful add is `{ok:true,created:boolean,task:ScheduleTask}`; list/cancel/
due use the exact endpoint envelopes. Creation is not execution.

Credential audience/private-file/no-redirect/10-second request rules follow
[queue intake](cli.md#durable-share-and-cli-intake-additive-679), with a 512 KiB response
bound for these new schedule responses. No provider key, ambient cookie variable,
raw DB, local runner or offline-activation fallback. A store-capable host may
accept an approved future schedule while reporting executionAvailable:false;
an unavailable store/unsupported approval cannot falsely return created success.

The three future tools are `mcp__brain-ui__schedule_task`,
`mcp__brain-ui__list_scheduled_tasks`, `mcp__brain-ui__cancel_scheduled_task`.
Both actual backend registrations share strict SDK schemas and eager attached
executors. schedule_task input is `{key,definition}`; the host supplies fallback
client zone, proposal/approval identity and verified creator. The model cannot
supply approvalId, actor, executionPolicy, profile, trust, billing or wider granted
membership. Description: write a self-contained future prompt; propose exact
bounded scope; creation needs operator approval and does not execute work.
list_scheduled_tasks takes only the list query inputs and is read class;
cancel_scheduled_task takes `{id,key}` and is confirm class, reporting future-only
cancellation and actual runningOccurrences. schedule_task is confirm class and
not auto-allowed in voice or no-grant/unattended membership. CLI/tool/PWA mutation
responses observe the same authoritative records; tool results/errors and model
text never become approval. The PWA consumes list/cancel/detail data and the
separate authenticated stop where supported, within its reviewed design.

Shared errors are `{ok:false,error:{code:string,message:string}}`, with bounded
message <= 1024 bytes and no credential/prompt/tool/SQL echo. Closed codes:
invalid_request (400), invalid_cursor (400), credential_file_invalid (CLI only),
unauthorized (401/403), not_found (404), key_conflict (409), approval_required (409),
approval_expired (409), definition_conflict (409), server_unavailable (503 or CLI
transport), invalid_response (CLI/schema), unsupported_capability (503).
No undocumented success-shaped error. Query success, including empty due and
inspection of a failed/pruned outcome, exits 0. Validation/auth/conflict/not-found
exits 1. Unavailable/unsupported/invalid response/timeout/redirect/5xx exits 2.
JSON argument errors use invalid_request/exit 1, not an absent envelope. Retry
writes with the original key, never a new key after an ambiguous response.

Complete fictional examples use the pinned Odysseus reference date, 2026-07-12. They
are interface examples, not actual CLI/host receipts. The CLI obtains one stored
proposal, explicit operator review, then publication through the routes above:

```text
brain schedule add --server https://scheduler.example --credential-file ./operator.json
  --key ithaca-review-01 --prompt "Read notes/ithaca.md and report outstanding checks. Do not change files or use network tools."
  --cron "0 7 * * 1-5" --time-zone Europe/Athens --scope-file ./scope.json --approve --json
```

The scope file is exactly the scope in this complete add response. JSON mode
keeps review/confirmation on the terminal/stderr and emits one result on stdout.
The corresponding schedule_task input is `{key:"ithaca-review-01",definition}`
with this complete definition; approval/proposal IDs are obtained by the host,
not supplied by the model. Successful creation still reports disabled execution:

```json
{
  "ok": true,
  "created": true,
  "task": {
    "id": "task_ithaca_review",
    "definition": {
      "prompt": "Read notes/ithaca.md and report outstanding checks. Do not change files or use network tools.",
      "when": {
        "kind": "cron",
        "cron": "0 7 * * 1-5",
        "timeZone": "Europe/Athens",
        "endAt": null
      },
      "scope": {
        "operation": "Report outstanding Ithaca checks",
        "tools": [
          {
            "name": "brain_read",
            "inputs": {
              "path": "notes/ithaca.md"
            }
          }
        ],
        "targets": [
          "notes/ithaca.md"
        ],
        "egress": [],
        "variableInputs": []
      },
      "limits": {
        "attemptTimeoutMs": 600000,
        "maxOperations": 3
      },
      "notifyOnSuccess": false
    },
    "creatorPrincipalId": "principal_example_operator",
    "createdAt": "2026-07-12T06:00:00.000Z",
    "state": "active",
    "executionAvailable": false,
    "blockedReason": "dispatch_disabled",
    "nextDueAt": "2026-07-13T04:00:00.000Z",
    "lastOccurrence": null,
    "compensationPending": false,
    "zoneSource": "explicit"
  }
}
```

A subsequent list reads the same record:

```json
{
  "ok": true,
  "tasks": [
    {
      "id": "task_ithaca_review",
      "definition": {
        "prompt": "Read notes/ithaca.md and report outstanding checks. Do not change files or use network tools.",
        "when": {
          "kind": "cron",
          "cron": "0 7 * * 1-5",
          "timeZone": "Europe/Athens",
          "endAt": null
        },
        "scope": {
          "operation": "Report outstanding Ithaca checks",
          "tools": [
            {
              "name": "brain_read",
              "inputs": {
                "path": "notes/ithaca.md"
              }
            }
          ],
          "targets": [
            "notes/ithaca.md"
          ],
          "egress": [],
          "variableInputs": []
        },
        "limits": {
          "attemptTimeoutMs": 600000,
          "maxOperations": 3
        },
        "notifyOnSuccess": false
      },
      "creatorPrincipalId": "principal_example_operator",
      "createdAt": "2026-07-12T06:00:00.000Z",
      "state": "active",
      "executionAvailable": false,
      "blockedReason": "dispatch_disabled",
      "nextDueAt": "2026-07-13T04:00:00.000Z",
      "lastOccurrence": null,
      "compensationPending": false,
      "zoneSource": "explicit"
    }
  ],
  "nextCursor": null
}
```

Cancelling before any attempt started retains the task and invalidates future
work. Repeating this key returns changed:false and the same retained identity:

```json
{
  "ok": true,
  "changed": true,
  "task": {
    "id": "task_ithaca_review",
    "definition": {
      "prompt": "Read notes/ithaca.md and report outstanding checks. Do not change files or use network tools.",
      "when": {
        "kind": "cron",
        "cron": "0 7 * * 1-5",
        "timeZone": "Europe/Athens",
        "endAt": null
      },
      "scope": {
        "operation": "Report outstanding Ithaca checks",
        "tools": [
          {
            "name": "brain_read",
            "inputs": {
              "path": "notes/ithaca.md"
            }
          }
        ],
        "targets": [
          "notes/ithaca.md"
        ],
        "egress": [],
        "variableInputs": []
      },
      "limits": {
        "attemptTimeoutMs": 600000,
        "maxOperations": 3
      },
      "notifyOnSuccess": false
    },
    "creatorPrincipalId": "principal_example_operator",
    "createdAt": "2026-07-12T06:00:00.000Z",
    "state": "cancelled",
    "executionAvailable": false,
    "blockedReason": null,
    "nextDueAt": null,
    "lastOccurrence": null,
    "compensationPending": false,
    "zoneSource": "explicit"
  },
  "runningOccurrences": []
}
```

Empty due and explicit approval failure retain their exact envelopes:

```json
{
  "ok": true,
  "due": [],
  "evaluatedAt": "2026-07-12T06:00:00.000Z",
  "nextCursor": null
}
```

```json
{
  "ok": false,
  "error": {
    "code": "approval_required",
    "message": "Review the stored schedule proposal before creation."
  }
}
```

<a id="activity-notification-and-recovery-compatibility"></a>

### Activity, notification and recovery compatibility

The implementation adds optional scheduleId/occurrenceId correlation to actual
autonomous Activity roots/rollups and authenticated result links, without changing
existing origin or outcome meanings. Original-due identity links up to three
attempts/continuations. Pruning must leave an honest result/link state and retained
occurrence outcome/counters; no invented run for unstarted/skipped work.

Success completion intents default off per schedule; failure/stuck/Actions keep
existing semantics. Deduplicate final occurrence notices across intermediate
roots/restarts, preserve generic push payloads and durable authenticated results.
Existing 20-intents/hour suppression and three failed attempts/five-minute retry
backoff remain. Intent/provider acceptance never claims receipt or reading.
Coordinated Git plus operational backup retains all new relations/approval/
compensation/receipt/counter/result/notice state and validates it before gated
restore/admission. Existing backup version/schema checks must cover those added
relations; old tests/images are not schedule recovery proof. Matching restored
bytes alone cannot disprove later cancellation/revocation: require authoritative
later receipts or verified operator reconciliation and keep uncertain tasks paused. The 24-hour recovery
point and unknown-effect investigation remain binding.

<a id="video-watching-opt-in-module"></a>

## Video watching (opt-in module)

`brain video watch <url|path> [--question TEXT] [--start T] [--end T] --json`
returns `{ source, engine, model, clip, answer, timestamps, warnings }`.
`source` contains `kind: "youtube" | "file"`, nullable `url`, `path`, `title`,
and `durationSeconds`. `engine` is `"gemini"`, `model` and `answer` are strings,
`clip` has nullable numeric `start`/`end` in seconds, and `timestamps` and
`warnings` are string arrays. Unknown metadata is null; model observations are
never metadata. Timestamps are deduplicated in answer order, inside the clip;
invalid/outside citations produce warnings rather than fabricated evidence.
The answer is returned verbatim. Failure emits no success envelope and exits
nonzero. Disclosure and diagnostics use stderr, preserving JSON stdout.

The experimental `ContentPart` union adds a `kind: "video"` variant with
`mimeType`, optional numeric `clip: { start?, end? }`, and exactly one source
(`uri`, `path` or `data`). `CompletionProvider.capabilities.video?: boolean`
treats omission as unsupported, preserving existing providers; built-in Gemini
reports true and Anthropic false. `complete` adds optional `signal: AbortSignal`.
Video requests do not use configured completion fallback. Uploads created by
a request are deleted after success or failure; failed cleanup throws.
See [the module README](../../packages/module-video/README.md) for defaults,
source restrictions and privacy disclosure. These are additive minor changes.

<a id="bounded-hygiene-repair-operations-additive-1025"></a>

### Bounded hygiene repair operations (additive, #1025)

These operations require valid configuration, except the read-only
`check configuration-blocker`. They use #1024's canonical IDs/fingerprints.
Confirmed resolve/Undo and ordinary check require an initialized brain; flags
before the subcommand or positional arguments after `--` cannot bypass that
write guard. Repair previews and the configuration-blocker recheck remain read-only.
CLI invocation confirms an effect; server principal authorization and durable
Action execution remain the server's responsibility. No inference runs.

| Operation | Input | JSON result / exit |
| --- | --- | --- |
| `hygiene resolve <id> --handler <name> --input <json> --expect-fingerprint <fp> --dry-run` | Handler and its typed JSON input | `status: "preview"`, `id`, `handler`, `diff`, `previewToken`; exit 0. No brain file, index or log is written. |
| `hygiene resolve <id> --handler <name> --input <json> --expect-fingerprint <fp> --expect-preview <token>` | The same input and the preview's opaque premise token | `status: "fixed"`, `id`, `changedFiles`; exit 0, only after real file validation and detection succeed. `stale`, `refused`, `check_failed` exit 1. |
| `hygiene undo <undoToken> --dry-run` | Opaque receipt token from a failed post-check | `status: "preview"`, `id`, inverse `diff`; exit 0, writes nothing. |
| `hygiene undo <undoToken>` | Confirm that inverse effect | `status: "undone"`, `id`, `changedFiles`; exit 0. `stale` or `refused` exit 1 and writes no content. |
| `hygiene check <id>` | A logged finding ID | `status: "still_detected"`, `id`, `handler`, or `status: "not_detected"`, `id`, `changedFiles`; exit 0. `check_failed` or `refused` exit 1. Still detected and failed checks write no brain file or log. |
| `hygiene check configuration-blocker` | Reserved configuration blocker identity | `status: "blocked"` (exit 1) or `"ready"` (exit 0), `id`, `handler`; blocked also has `reason` (loader diagnostic). Both are read-only. Other hygiene commands still refuse invalid configuration. |

A `diff` carries `path` (brain-relative), `before` and `after` (complete exact
UTF-8 text), and `changes: [{before, after, line}]` (every bounded replacement,
1-based line). A `handler` carries `name`, `category`, `kind` (`choice`, `field`,
`manual`, `blocker`), `input: {type, values?, example?}`, `effect`, `postCheck`,
`path`, `line`, `explanation`, and optional `suggestedPath`. `input.type` is
`none`, `path`, `string`, `enum`, `date` or `strings`.

The fixed handler set is:

- `link-suggested`: input `null`; available only for exactly one contained
  note matching the target's slug, alias or exact title. No fuzzy match.
- `link-note`: input a brain-relative path to an existing, included Markdown
  document inside the brain. Outside paths, symlink escapes, symlink documents,
  excluded/non-document/missing targets and unrepresentable link paths refuse.
- `link-text`: input `null`; remove this target's link tokens, keeping each
  display label (the original target when unlabelled). Code and frontmatter
  tokens are preserved. Link-to-note effects retain labels and heading suffixes.
- `required-field`: typed input for the field named by the finding: `title`
  (non-empty string), `type` (configured taxonomy enum), `created`/`updated`
  (real calendar date `YYYY-MM-DD`), `tags` (non-empty string array of lowercase,
  hyphenated tags). Only that key is edited; a minimal-editor refusal never
  falls back to serializing frontmatter. Other validation categories are manual.
- `manual`: no content effect; file/line and explanation for an explicit edit,
  then `check`. `blocker`: reload configuration before starting review.

Content effects refuse non-UTF-8 source files (`reason: "not-utf8"`) rather than
normalizing unrelated bytes. Refusals carry `reason`; invalid field input additionally carries
`fieldError: {field, message}` with format/enum guidance. Stale results carry
`reason` and write no content or log. The fingerprint binds category evidence;
`previewToken` additionally binds the handler, input and exact replacement
bytes (including repeated token multiplicity), excluding unrelated file bytes.
An unrelated edit after preview is preserved. An apply without a preview token
is a usage error (exit 1). Neither token is an authority grant.

`check_failed` carries `code`, `undoToken`, `changedFiles`; the written effect
remains, the finding stays open and nothing rolls back automatically. Undo
requires the complete file to still match the effect's written bytes, offers
its own inverse preview, and restores the exact pre-effect bytes only upon
explicit invocation. Repeated Undo becomes stale. Repair receipts are Markdown
under `context/hygiene/repairs/<opaque-token>.md`; they hold the before/after
text and handler with standard valid frontmatter drawn from the configured
taxonomy, with no authoritative state in `brain.db`.

Only a successful repair records `resolved-by: handler:<name>`; a successful
manual recheck records `resolved-by: check`. Other findings keep their state
and evidence. Reconciliation still reopens a resolved finding detected again.
File validation failure, detector failure or unavailable resolution recording
cannot report `fixed`. Unexpected storage/publication errors use the standard
internal-error exit 2; an interrupted receipt requires recheck/reconciliation,
not blind replay of a content write. The compare-then-rename writer retains its existing
last-read-to-rename race limitation; these commands supply no multi-file
transaction or server-level replay/authorization guarantee.

<a id="human-started-hygiene-review-additive-1027"></a>

### Human-started hygiene review (additive, #1027)

The authenticated host exposes `GET /api/hygiene/review` and
`POST /api/hygiene/review` with strict `{ "operation": "start" | "pause" | "resume" | "refresh" }`
(and, additive in 0.45.0, `undo-media`: see [media review effects](#media-review-effects-additive-2781)).
Both return `{ "review": HygieneReviewState, "action": InboxActionItem | null }`.
The read is operational state; start/resume select through the supported
`brain hygiene next --json` boundary without inference. Owner and ambient
principals may operate the review; delegated agent and system principals cannot.
The normal auth/origin/body limits apply. Missing auth is 401, narrower authority
refusal is 403, malformed commands are 400 and unavailable/failed CLI reads are
`review_failed` (500). No new WebSocket capability is implied: clients discover
these HTTP operations through this contract; Actions use existing inbox replication.

`HygieneReviewState` has `version: 1`, `status` (`idle`, `active`, `paused`,
`complete`, `blocked`), nonnegative `position`, `fixed`, `dismissed`, `snoozed`,
optional `pendingActionId`, optional C2 `counts` and optional CLI `blocker`.
Additive in 0.41.0 (#1490): optional `pauseReason` is
`{ kind: "actions-limit", retiredActionId, retirementReceiptId }`.
When the shared hard Actions cap drops the pending review card (including a
snoozed card), its retirement and the review pause commit together. The review
clears `pendingActionId`, returns `action: null`, and retains the dropped Action
and shared FYI receipt through `pauseReason`. The three disposition counters and
hygiene Markdown dispositions are unchanged; the original suppression remains.
Read, reload, recovery and lifecycle sweeps never re-admit this card.

An explicit human start/resume re-admits the unchanged canonical finding under a
fresh operational Action and thread identity, with freshly generated previews,
through normal admission and the same hard cap. It clears the reason only when
selection succeeds. Concurrent/repeated requests retain one pending card. If the
fresh card immediately loses at the cap, the review pauses again with its new
retirement receipt; there is no retry loop. A human Pause during in-flight
Resume cancels that admission. Selection still reconciles through
`next`; if that selects a different finding, the supported `list` read confirms
that the retired fingerprint is still open before its retained finding is used.
Changed or no-longer-open evidence follows the ordinary fresh selection instead.
CLI failure preserves the paused reason for a later explicit attempt; a CLI
blocker can coexist with it. Operational backups validate the referenced dropped
hygiene Action and matching FYI receipt as well as pending/snoozed pointers.
If a confirmed CLI operation is already in flight at retirement, its journal
remains backed up with the dropped card and matching retirement receipt. Its
actual result settles that journal without changing the terminal card or review
disposition counters. Recovery checks an uncertain operation through the existing
read/check path; it never repeats the write or re-admits the card. Retirement
itself does not revoke principal authority or cancel an already confirmed write.
A lost CLI receipt retains the started journal and releases the in-process guard,
including when the card was dropped during dispatch. A later check-only recovery
settles it without updating the terminal card or repeating the content write.
Position counts presentations in this durable review, including a due snooze's
return. The three counters count confirmed review dispositions; C2 counts retain
their distinct backlog meaning. A reload or another device reads the same state.
Manual pause neither disposes the finding nor changes its pending Action. Start/resume
returns an existing pending Action. An empty selection returns deferred counts
without an Action; a configuration/check blocker returns the CLI blocker instead.

`refresh` (#1493) explicitly re-reads the pending canonical finding through
`brain hygiene next --finding <id> --dry-run --json`. This targeted form keeps
the existing finding/counts envelope and returns current evidence/handlers for
that detected open noninformational finding, even when another finding would
win ordinary selection. An absent/ineligible finding is null. `--finding`
requires a nonempty ID and `--dry-run`; malformed usage exits 1. Dry-run refreshes
the disposable index but writes no Markdown, including hygiene logs. Counts
reflect the existing durable log against current detection, without reconciling
its dispositions. Ordinary `next` retains its selection and reconciliation.

If the fingerprint changes, the server prepares current handler previews and
rechecks the finding after preparation. In one transaction it retires the old
Action as `dropped` with a `superseded` outcome and replacement ID, and admits
one new pending Action. Each Action retains its immutable finding identity,
fingerprint and stored resolution effects. A fingerprint returning to an earlier
value creates another new Action, never revives a terminal one. Supersession
records no resolution effect, repair, dismissal, snooze or cap suppression; it
writes no Markdown, changes no review counters or position, and never runs cap
retirement of other cards. Existing inbox replication publishes both cards.

An unchanged fingerprint is a no-op returning the current card. A disappeared
finding or intervening edit leaves the old card pending with `stale`; unavailable
checks leave it pending with `refused`. An in-progress effect or concurrent Action
revision refuses refresh (`review_failed`, 500) without replacement. Authority is
rechecked after I/O. Every old-card preview or confirmation is refused, including
requests from another device. A fresh card still needs a separately confirmed
repair. Reload/restart retain the superseded receipt and new pointer. Refresh
preserves a normal Pause; a review with no pending card (including cap retirement)
requires explicit Start/Resume for admission, never Refresh.

An Action may carry optional `hygiene`:
`{ findingId, fingerprint, finding, outcome? }`. `finding` retains the supported
C2/C3 projection, including the complete `handlers` descriptors, priority reason,
provenance, presentation and invalidation receipt. `outcome` is
`{ version: 1, status, reason?, code?, undoToken?, fieldError?, supersededBy? }`; its statuses are
`applying`, `fixed`, `stale`, `refused`, `check_failed`, `still_detected`,
`not_detected`, `undone`, `dismissed`, `snoozed`, `superseded`. A superseded
outcome also carries `supersededBy`, the replacement Action ID. The Action's ordinary `version`
advances whenever its outcome or confirmed options change, emitting the existing
upsert delta. Failed/uncertain outcomes survive restart and stay pending.

Stored options may carry `input` (the CLI descriptor: `type` is `none`, `string`,
`enum`, `date`, `strings` or `path`, plus optional `values`/`example`) and
`preview` (`{ path, before, after, changes: [{ before, after, line }] }`).
A new v1 `hygiene` resolution effect carries `operation` (`resolve`, `check`,
`undo`, `dismiss`, `snooze`), `findingId`, `fingerprint`, and optional `handler`,
`input`, `previewToken`, `undoToken`. This kind is admitted only by the concrete
human-review coordinator, never generic model escalation. Strict validation
rejects extra authority fields. All existing effect kinds retain their meaning.

`POST /api/hygiene/review/preview` takes strict
`{ itemId, optionId, expectedVersion, input }`, where input is null, a string
(maximum 4096 characters), or at most 128 strings (maximum 256 characters each).
It runs C3's read-only dry-run, validates the current principal and item version
again after I/O, then stores a new immutable option revision and publishes the
updated Action. A successful response is that Action; failed handler validation
is a persisted refused/stale outcome on the pending Action. Missing auth is 401,
authority refusal 403, malformed data 400 and stale/unavailable preview
`preview_refused` (409). Diff before/after/replacement strings follow
`MAX_PROMPT_CHARS`; changes are bounded to 1024. Oversized previews are refused,
never truncated into a confirmation. Input-free repairs are previewed at start;
field/picker repairs require this endpoint before confirmation.

`inbox_resolve` adds optional `input` with those same bounds. It must equal the
value bound to the stored preview; it never supplies an effect, fingerprint or
new authority. Resolution uses the existing principal/option/frozen-revision
checks and its generic refusal envelope. A content repair requires both the
stored fingerprint and preview token, passed to C3. Only `fixed` completes a
repair; `stale`, `refused`, `check_failed` and `still_detected` never advance.
`Done, check again` completes only on `not_detected`. `check_failed` with an
undo token adds a separate `Undo change` option with C3's inverse preview;
confirmed Undo remains pending and invalidates forward previews. Nothing applies
Undo automatically. Generic `inbox_snooze` refuses hygiene Actions: select their
stored `later` option so the shared server calendar time reaches both Action
`waitUntil` and markdown `until:` (CLI `list.dueAt` is the instant, while legacy
`list.until` remains the day). Optional dismissal feedback uses existing `reason`.

A confirmed fixed/dismissed/snoozed disposition admits at most one next Action
while active. Identical replays create no next item and run no second repair;
conflicting terminal responses are refused. Due hygiene snoozes remain in Later
until C2 selects them; the generic sweep cannot create a second pending hygiene
card beside the current one. This review does not enqueue agent work.

The operational database journals confirmed dispatch before CLI I/O. Boot, or
an explicit check after an unknown receipt, recovers interrupted repairs by
reading the recorded finding/fingerprint and invoking `check`, never by replaying
`resolve`. A `not_detected` recovery records fixed; a changed fingerprint stays
stale. Interrupted dispositions are verified against CLI log state and their
exact due instant. An uncertain inverse remains `check_failed`; it is not
reapplied. Neither leaving nor disconnecting stops an already confirmed effect.

#### Managed worktree findings in the review (additive, 0.44.0, #2431)

When the host runs managed reference worktrees and core's hygiene functions
load, the same review also selects host-only findings about those worktrees.
They are never written to `context/hygiene/` and never appear in
`brain hygiene list` or any other CLI output; their findings and dispositions
live in the host's operational database
([decision](../decisions/managed-worktrees.md#hygiene-and-cleanup)).

- A worktree is at most one finding, with `category: "managed-worktree"`, `path:
  "reference-worktree://<worktree id>"`, an ID and fingerprint from core's
  `canonicalFindings`, and an additive `worktree` object (`id`, `domain`,
  `state`, `changedPaths`, `removal`; a public worktree adds `repository`,
  `revision`, `commit` and `sample`). A private worktree's card names no
  repository, revision, commit, changed path or principal.
- Its repair handler is `delete-worktree` (input `none`), offered for retained
  unfinished work and for a failed removal, never for a worktree whose holder,
  owner or work is unknown. Its preview `path` is the logical
  `reference-worktree/<worktree id>`, with an empty `after`.
- `start`/`resume` pick across both backlogs by the CLI's ordinal rules and
  report summed counts; every operation on a worktree finding is answered by
  the host and never sent to the CLI. Dismiss, snooze and check keep the CLI's
  result shapes and fingerprint semantics; a dismissal or snooze never removes
  a worktree.
- A confirmed removal is revalidated by the worktree service immediately before
  it deletes: the reviewer's authority, the exact native identity, no live or
  unknown holder, the reviewed fingerprint and preview against a fresh
  assessment. Any change returns `stale`. A removal that fails returns
  `check_failed` with `code: "cleanup-failed"` and a fixed `reason`; the same
  finding then reappears with a new fingerprint.

<a id="owner-only-private-worktree-details-additive-0440-2734"></a>

#### Owner-only private worktree details (additive, 0.44.0, #2734)

The owner principal may read what a private worktree's replicated card leaves
out ([decision](../decisions/managed-worktrees.md#hygiene-and-cleanup)).

- `HygieneReviewRead` gains optional `privateDetailAccess: { itemId }`. The
  host adds it per request, to `GET /api/hygiene/review` and the `POST`
  command response, only when the caller is a usable owner principal and the
  pending Action is a private `managed-worktree` finding. It is never part of
  the replicated Action; its absence means no access.
- `GET /api/hygiene/review/details/:itemId` returns
  `HygieneWorktreeDetailsRead` (`hygieneWorktreeDetailsReadSchema`), with
  `Cache-Control: no-store`. Every other principal, including the worktree's
  own delegated agent and any ambient principal, gets 403
  `{ error: "Unauthorized" }`; authority is read again after the host read.
- `{ status: "details", details }` carries `owner` (`{ label, kind: "agent" |
  "device" }`, or `null` for a removed, revoked or expired principal),
  `repository`, `revision` and `commit` (`null` when not recorded),
  `changedPaths` (`null` when the work is not established, never `0`), the
  recorded `sample`, `unverifiedPaths` and `assessedAt` (epoch milliseconds,
  or `null`).
- A card whose finding is no longer open, or that is not a pending private
  worktree card, reads `{ status: "gone" }`; recorded facts that no longer
  match the card's fingerprint read `{ status: "changed" }`. Neither carries a
  detail value.
- The read uses recorded facts only: it never selects, checks, reassesses,
  previews or writes, so a finding's fingerprint, `last_seen` and state are
  unchanged. Clients keep the details in memory only.
- `HygieneCardProps` adds optional `details?: ReactNode`, rendered between the
  evidence and the fix controls on the full card only. Its content is the
  caller's; the kit fetches and decides nothing.

## Governed hosted workers (additive, 0.42.0, #1649)

Ordinary interactive and voice hosted turns default to the governed writable
profile. Claude's native write tools and Pi's direct file tools are available
subject to their existing tool permissions; voice retains its narrower roster.
`createApp` accepts optional `workerProfile: "governed" | "strict"` to tighten
ordinary turns. Autonomous turns remain restricted. Server application tools
keep their approvals and exact-base semantics. Snapshot consumers execute
configuration from complete read-only startup views with a separate validated
write path, as ruled on #1649. In 0.42.0, startup inputs and publication copies shared a
separate bounded output-staging allowance (256 MiB by default), admitted through
the worker ledger; exhausted aggregate capacity refuses as `worker_state_busy`
with Retry. `BRAIN_UI_OUTPUT_STAGING_BYTES` and
`BRAIN_UI_OUTPUT_STAGING_BUDGET_BYTES` configure it. Invalid values refuse boot;
oversized starting copies refused as `worker_state_exceeded`. Under the native
storage requirement below, inputs use native checkpoints; writes beyond
the filesystem allowance fail with `ENOSPC`. Internal launch/request fields remain internal.

### Native hosted storage (breaking host requirement, #1790)

The maintainer approved managed Btrfs storage and its capacity scope on
2026-10-14. Hosted `createApp` requires `ServerConfig.nativeBrain` with
`socketPath`, `timeoutMs` and `maxDeltaBytes`; environment resolution uses
`BRAIN_UI_NATIVE_BRAIN_SOCKET`, `BRAIN_UI_NATIVE_BRAIN_TIMEOUT_MS` (30000) and
`BRAIN_UI_NATIVE_BRAIN_DELTA_BYTES` (67108864). The last two values are
positive finite transport bounds, not storage allowances. Optional `leasePath`
(`BRAIN_UI_NATIVE_BRAIN_LEASE_PATH`) selects the persistent checkpoint ownership
ledger; it defaults to `DB_PATH.native-leases.sqlite` and is required explicitly
for an ephemeral UI database. Keep it across restarts, outside the brain.
Readiness verifies
that the configured brain is the manager's authoritative live subvolume.
Unsupported, absent or mismatched storage refuses startup with setup guidance;
there is no full-copy fallback.

The host runtime (`@schlessera/brain-host-runtime`, #5256) ships the host-only
`brain-native-store` launcher. It reads one fixed,
root-owned configuration file and serves a Unix socket; it cannot provision,
format or resize storage. Its manager operations and checkpoint identities are
internal implementation details, not a new general filesystem API.

Read-only native checkpoints now supply complete immutable startup inputs.
The 256 MiB output-staging allowance still bounds writable staged outputs, but
no longer holds full input copies. Native checkpoints instead consume the
separate, explicitly configured finite managed-volume capacity. Retained
changed-file versions, journal metadata and object-write reservations retain
the existing 10 GiB journal cap. No numeric total-volume default is supplied.
See the [storage decision](../decisions/native-brain-storage.md).

### Qualified worker identity (additive, #1677)

`WorkerHostCheck` and `GovernedStatus` gain the optional verified identity and
UID fields described in the [HTTP contract](http.md#verified-worker-identity-additive-1677).
`WorkerNoteFacts.identity` optionally carries `{ kind: "separate_uid",
workerUid }` from a successful host probe, so capability notes name the actual
worker identity. Existing callers may omit these facts.

For separate-UID native recovery, the fixed root-owned `brain-native-store`
configuration optionally sets `workerUid` to a positive UID different from
`appUid`. It must match the qualified helper's UID. Native journal manager
adapters may supply optional `readCheckpoint`, `statCheckpoint` and
`listCheckpoint` operations; the server validates the fixed reader's UID
before consuming private bytes. Existing adapters remain valid, with explicit
unreadable results when they cannot recover a private input. These operations
retain existing owned checkpoint authority and storage caps; they do not
authorize arbitrary host paths. See the [host boundary](../hosting/agent-workers.md#separate-worker-identity)
for descriptor transfer, supervision, cleanup and best-effort limits.

### Managed turn data trees (additive, 0.45.0, #2911)

The native manager client gains two operations, and the lease owner wraps
both:

- `prepareTurnTree(id, allowanceBytes)` returns `NativeTurnTree`
  (`{ id, path, allowanceBytes }`). `id` is a caller-generated UUID and
  `allowanceBytes` a positive multiple of 4096. The manager alone chooses the
  path: `<store>/.brain-native/trees/<id>`, owned by its fixed app UID and
  group with mode `0710`. It refuses with `capacity` when the live trees'
  allowances, this one and one emergency reserve's worth of headroom do not
  fit the volume's free space, or while the emergency reserve is consumed. A
  retry with the same identity and allowance returns the same tree; a
  released identity refuses with `released`.
- `releaseTurnTree(id)` returns `{ id, state: "deleted" }` once the manager has
  removed the directory and observed a filesystem commit. It refuses with
  `unavailable`, removing nothing, while any process still mounts the tree. An
  unrecorded directory refuses with `unknown`. An unknown identity with no
  directory is recorded as deleted, which fences a later create.

`NativeRecoveryRecord.kind` gains `tree`, and records gain an optional
`treeRequest` (`{ allowanceBytes }`). Checkpoint operations refuse a tree
identity with `invalid`, and the tree operations refuse a checkpoint or stage
identity the same way. The lease owner records a `tree` root lease before each
request. It releases only its own trees, or a dead owner's during recovery,
and its lease table migrates in place. No call accepts a host path, UID or
mode. The rules are in the
[native storage decision](../decisions/native-brain-storage.md#turn-data-trees-on-the-managed-volume-2911).

### Reference pool storage (additive, #2428)

The root-owned `brain-native-store` configuration accepts an optional
`referencePool` object for the separate reference source/worktree volume of
the [reference-worktree decision](../decisions/reference-worktrees.md). It
enables no consumer: no acquisition, worktree tool or worker mount uses the
pool in this release, and `ServerConfig` is unchanged.

| Field | Meaning |
| --- | --- |
| `storePath`, `devicePath`, `fsid` | Root-owned top-level mount, block device and UUID of a single-device Btrfs volume that is not the brain store. |
| `combinedLimitBytes` | Combined allowance for source, worktrees and staging; default 10 GiB (10737418240). |
| `operationLimitBytes` | Per acquisition/snapshot/worktree allowance; default 2 GiB (2147483648). |
| `emergencyBytes` | Pool-local allocation released only to record recovery outcomes under ENOSPC; outside the combined allowance. |
| `physicalFloorBytes` | Free space kept on the physical backing; never spendable budget. |
| `headroomLedgerPath` | Required for sparse loop backing: a file in a root-owned directory on the backing filesystem, shared by every consumer of that physical capacity. |
| `maxIdentities` | Bound on retained pool identities, default 4096, at most 65536. |

All byte values are explicit positive multiples of 4096; invalid values refuse
startup. The operator provisions the volume with simple quotas enabled
(`btrfs quota enable --simple`, btrfs-progs 6.7 or later, or
`BTRFS_IOC_QUOTA_CTL` with `BTRFS_QUOTA_CTL_ENABLE_SIMPLE_QUOTA`) before any
data is written. Data, metadata and system profiles must each be `single` or
`dup`. The mount must be read-write, without synchronous discard or
`user_subvol_rm_allowed`, and appear only once outside managed root views.
Loop backing must be a root-owned private file of the device's exact size and
must not live on the brain store volume. Unqualified pools report their refusal;
they never block brain storage startup or recovery.

`brain-native-store pool status|recovery [--after <id>]|release <id> <config>`
queries the running manager over its socket and prints one JSON object with
`schema_version: 1`. Success has `ok: true`, `action` and `status`,
`records`/`next` or `record`. A manager refusal has `ok: false`, `action`,
`code` and `message` and exits 3; usage errors exit 2. `status` reports
qualification and refusal, configured limits, the accounting basis
`btrfs-space-info-disk-used+simple-quota-owner` with its observation
generation, unique aggregate allocation including profile replication,
emergency allocation, charged, owner-attributed and global bytes, per-profile
space, pending reservations, the reservation factor and available allowance,
plus the physical backing's kind, unbacked bytes, ledger consumers and headroom.
Records carry `id`, `purpose`, `from`, `allowanceBytes`, `state`
(`reserved`, `writable`, `sealed`, `deleting`, `deleted` or `reclaimed`),
`root`, `path`, `ownerBytes` and `reason`. The native manager client gains
`poolStatus`, `poolCreate`, `poolSeal`, `poolRelease` and `listPoolRecovery`
with `NativePoolStatus`/`NativePoolRecord` results; they are reachable through the
existing client signature and add no request path, host path or general
filesystem API. The lease owner adds the same pool methods, refuses deletion
without a recorded lease, and reports `retainedPool` from `recoverDeadOwners`,
which never deletes pool roots.

### Reference publication (additive, #2429)

The native manager client and the lease owner gain `poolPublish(id, view, name)`,
`poolUnpublish(view, name)` and `poolWithdraw(id)`. `view` is a caller-generated UUID naming one
sharing domain; `name` is 1–128 characters of lowercase letters, digits and
`._@+-`, starting with a letter or digit, and never a UUID. Publish requires a
sealed `source` root and returns its `NativePoolRecord`; unpublish returns
`{ view, name, removed }`; withdraw removes a published root's names, moves it
out of its view and returns its record with `view: null`. `NativePoolRecord` gains `view`: the view whose
directory holds a published root, else `null`. The lease owner publishes only
roots it holds. Records from earlier pools read as `view: null`. Neither call
accepts a host path. Worker masks now include the pool's `roots` and `views`
directories, and a sealed root's top directory becomes `0755 root:root`. The
mechanism is recorded in the
[pool decision](../decisions/reference-pool-accounting.md#publication-views-2429).

Managed acquisition (#3613) opts a new source root into permanent withdrawal
with `poolCreate(id, purpose, from, allowanceBytes, signal?, true)` (the native
control request adds `permanentWithdrawal?: true`). Only `source` roots accept
the option. Their records include `publicationRevoked: false` initially;
`poolWithdraw` durably changes it to `true` under the publication mutation
lock before hiding the root. Every later `poolPublish` of that identity
refuses with `released`, even across restart. Interrupted withdrawal finishes
before the keeper serves requests. Retained sealed bytes stay charged and
may seed a newly authorized root with a different identity. An identity's
withdrawal mode cannot change on a create retry. Legacy calls and version-1
roots retain reversible withdrawal. Opted-in roots use version-2 durable
intents, which older keepers refuse rather than ignoring the guard; older
strict control schemas also reject the new option before creating a root.
The managed host refuses missing support, without an unguarded fallback.

The client also accepts `poolPublish(id, view, name, signal?, expectedRoots?)`.
The optional native `expectedRoots` is a list of one or two generated root
identities or `null` for an absent name. Under its mutation lock, the keeper
refuses with `unavailable` unless the current alias target is in that list,
before moving a root or replacing the alias. Managed publication binds this
native comparison and an atomic catalog comparison to the publication it
observed before acquisition. A concurrent newer revision cannot be replaced
by a delayed request. Live cache/recovery repair accepts only its own root or
an absent alias; it cannot overwrite another root. An older strict keeper
refuses this optional field and the host never retries it unconditionally.

### Reference source acquisition (additive, #2429)

Bind preparation skips an invalidated source only while its exact catalog root
and validation timestamp still match confirmed native hiding. A replacement or
renewal expires independently, and incomplete hiding is retried before binding.
Only permanent native withdrawal can retain hiding confirmation across binds;
reversible roots and catalog orphans are confirmed again for each bind.
Native-confirmed unpublished staging stays outside worker views without losing
publication authority; staging already exposed in a view is still contained.
Startup recovery preserves validation another owner renewed after its scan.
Expiry compares the observed root, validation timestamp and freshness atomically;
a newer renewal survives. Managed expiry retires that publication while a
separate authorized acquisition can finish. Retired roots cannot renew validation,
and retired staging cannot commit a delayed publication after native hiding.

`ServerConfig.referenceSource?` is `{ validationMs, refreshMs, operations }`.
The host edge resolves it from `BRAIN_UI_REFERENCE_VALIDATION_SECONDS` and
`BRAIN_UI_REFERENCE_REFRESH_SECONDS` (default 300 each, 1–86400) and from
`BRAIN_UI_REFERENCE_ACQUISITIONS` (default 2, 1–16); invalid values refuse
startup. An absent field in a programmatic configuration uses those defaults.
When the native manager reports a reference pool, `createApp` starts the
reference source service and reconciles owned source roots at boot. It also
cancels and withdraws private source when a grant or principal is revoked. No
HTTP route, tool or worker mount exposes it in this release. The behaviour is
recorded in the [acquisition decision](../decisions/reference-source-acquisition.md).

### Managed worktree storage (additive, #2430)

The native manager client and the lease owner gain worktree checkpoints and
access generations. `poolCheckpoint(id, from)` returns `NativePoolCheckpoint`:
a sealed `checkpoint` record of the writable worktree `from`, with its native
`transaction` and `readOnly: true`. `poolDelta(from, to)` returns the same
framed metadata delta as `delta`, for two checkpoints of one worktree.
`poolReadCheckpoint`, `poolStatCheckpoint` and `poolListCheckpoint` read a
checkpoint through the fixed worker-UID reader, with the bounds of
`readCheckpoint`. `poolAccessOpen(access)` and `poolAccessClose(access)` return
`NativePoolAccess` (`{ access, path, roots }`); `poolAccess(id, access)` and
`poolPark(id)` return the worktree's `NativePoolRecord`. `access` is a
caller-generated UUID naming one worker generation. `NativePoolRecord.purpose`
gains `checkpoint`, and records gain `access`, the generation holding a
writable worktree, else `null`; earlier records read as `access: null`.
Host worktree records retain `repository_url` separately from their canonical
repository key, populated from the actual source endpoint at allocation.
Migration 092 backfills retained catalog endpoints. Revalidation binds that
URL to the stored key before dispatch, including after grant revocation has
removed the source catalog row. Historical legacy records with neither a
retained URL nor a catalog endpoint refuse with `unavailable` until the source
is explicitly requested; they never guess an endpoint by adding `.git`.
`poolCreate` refuses the `checkpoint` purpose and a checkpoint as its source.
`poolRelease` refuses a writable worktree whose record names an access
generation with `invalid`, deleting nothing; park it first (#2729).
The host client also accepts `poolPark(id, signal?, expectedAccess?)` (#3613).
With a generated `expectedAccess` UUID, the manager parks only while its native
record still names that generation, under the same mutation lock as grants.
A mismatch returns the unchanged record, including its current `access`, and
never moves the root. Omitting the argument retains unconditional parking.
This optional internal control field is additive; an older strict manager
refuses it, so failed cleanup stays explicit rather than falling back to an
unconditional park.

The lease owner checkpoints only a held worktree, reads and diffs only held
checkpoints, and moves only held worktrees; its lease table migrates in place.
No call accepts a host path, UID or mount. Worker masks now include the pool's
`access` directory, and `brain-native-store pool` records carry the new fields.
The mechanism is recorded in the
[pool decision](../decisions/reference-pool-accounting.md#worktree-checkpoints-and-access-generations-2430).

<a id="reference-pool-growth-status-additive-0450-3515"></a>

### Reference pool growth status (additive, 0.45.0, #3515)

`brain-native-store pool growth <config>` prints the same envelope as `status`,
with `action: "growth"` and `growth`, and the same exit codes. The native
manager client gains `poolGrowth()`, which takes no identity, path or selector
and returns `NativePoolGrowth`:

- `basis` is `btrfs-space-info-disk-used+simple-quota-owner`. `state` is
  `available` or `unavailable`. `reason` says why the whole status is
  unavailable; `generation` is the observation's filesystem generation.
- `thresholds` are `{ worktreeRatio: 0.25, refreshRatio: 0.75, retainedSources: 2 }`,
  exported as `REFERENCE_POOL_GROWTH_THRESHOLDS`.
- `worktrees` (writable or sealed) and `refreshes` (sealed sources with a
  `from`) are `NativePoolGrowthComparison`s:
  - `id`, `from`, and `cold`, the cold acquisition at the root of the chain;
  - `ownerBytes`, null when the accounting has no charge for the root;
  - `basisBytes`, that acquisition's charge when it was sealed;
  - `thresholdBytes`, `basisBytes` times the ratio, rounded down;
  - `state`, and `flagged`, true when `ownerBytes` is strictly above
    `thresholdBytes`.

  A basis or charge that cannot be read gives `state: "unavailable"` and null
  bytes, never zero, and is never flagged.
- `sources` are `NativePoolGrowthSources`, one per published name: `name`,
  `roots` (`id`, `view`, `ownerBytes`), their summed `ownerBytes`, and
  `flagged` when more than `retainedSources` views publish the name. A root
  with no recorded charge has `ownerBytes: null`, and so does the sum: never
  zero. The count flag still applies.
- `flags` are `NativePoolGrowthFlag`s: `kind` (`worktree`, `refresh` or
  `retained-sources`), `subject` (root id or name), `observedBytes` (null only
  for a retained-sources sum that includes an unknown charge),
  `thresholdBytes` (null for the count), `threshold`, and `observedCount`
  (null for a ratio).
- `omitted` counts comparisons, groups or flags left out to keep one reply
  within the 64 KiB control bound. Unflagged detail goes first.

The private request parser has a separate 512 KiB bound for worst-case escaped
stat paths. It does not change the 64 KiB control reply, intent-file, stage-row
or paginated-list limits. Metadata read operations return a small fixed-reader
ticket over HTTP; stat/list data travels over the existing separately bounded
reader stream, rather than being embedded in a control reply.

The status is read-only. It neither reconciles, deletes, resets nor reserves
anything, and nothing in it forecasts savings or freed capacity. It is
unavailable in these cases:

- the pool refuses for any reason other than `capacity`;
- the owner accounting is unreadable;
- a view holds a non-link entry;
- a published name resolves to anything but a recorded sealed source in its
  own view, such as a path, another view or a stale identity.

The manager records each root's charge when it is sealed, so the basis
survives the root's release. Roots sealed before this release carry none. A
released one reads as unavailable, while a live sealed one uses its current,
unchanging charge. The rationale is in
[the pool decision](../decisions/reference-pool-accounting.md#background-deduplication-is-rejected-residual-growth-is-reported-3515).

<a id="reference-and-worktree-tools-additive-0440-2432"></a>

### Immutable reference read (additive, 0.45.0, #3613)

`/tool-contracts` and `/server` add `REFERENCE_READ_TOOL_NAME`,
`REFERENCE_READ_INPUT_SCHEMA`, `REFERENCE_READ_CONTRACT`, `ReferenceReadInput`
and `ReferenceReadView`. The contract joins `REFERENCE_TOOL_CONTRACTS` and
`BRIDGE_TOOL_CONTRACTS`. `SurfaceTools` adds optional `referenceRead`.
`ReferenceToolCall` adds the `reference_read` case with optional runtime
`toolCallId`; missing identity is refused by a supporting host. The call id is
not an input-schema field. `ReferenceToolResult` adds the successful `read`
case described in the [MCP contract](mcp.md#immutable-reference-read-additive-0450-3613).
`handleReferenceTool` accepts an optional fourth `toolCallId` argument and
forwards it only for immutable reads. Existing callers and reference operations
retain their signatures and behavior.

The concrete host read service and `reference_reads` evidence table are
internal. Records retain an acquisition snapshot, read principal/turn/call,
regular blob/path/range/digest and exact result digest. They contain no source
content and survive acquisition eviction. `prepared` proves no result delivery;
`observed` means the final backend hook reported that exact text segment;
`unknown` cannot be promoted by later replay. It is not a provider-inference
receipt or a source-trust capability. Both supported backends keep their
provider tools, system and earlier messages unchanged across later turns.

### Reference and worktree tools (additive, 0.44.0, #2432)

`@schlessera/brain-ui-sdk/tool-contracts` (re-exported from `/server`) gains
`REFERENCE_SOURCE_CONTRACT`, `REFERENCE_WORKTREE_CONTRACT`,
`REFERENCE_TOOL_CONTRACTS`, their tool names and strict input schemas,
`REFERENCE_WORKTREE_ACTIONS`, `REFERENCE_WORKTREE_LIST_LIMIT` (20) and the types
`ReferenceToolCall`, `ReferenceToolResult`, `ReferenceToolRefusalCode`,
`ReferenceSourceView` and `ReferenceWorktreeView`. Both contracts join
`BRIDGE_TOOL_CONTRACTS`, after `turn_temp`, so `BRIDGE_TOOL_POSTURE.names` and
`allowedTools(adapter)` end with `reference_source` and `reference_worktree`.
`SurfaceTools` gains `referenceSource` and `referenceWorktree`. `/server` gains
`handleReferenceTool(name, input, bridge)`, which validates the input and
returns `{ text, isError }`, and `BackendBridge.referenceAccess?(call)`, through
which a backend hands the host only the tool name and parsed input. The
tools themselves are specified in the
[MCP contract](mcp.md#reference-source-and-managed-worktree-tools-additive-0440-2432).

The native manager client and lease owner gain `poolView(view)`, which opens
one view's root-owned `0755` directory before its first publication and returns
`{ view, path }`; it accepts no host path and publishes nothing.
`/internal` gains `WORKER_REFERENCE_ROOT` (`/tmp/brain-reference`), and the
internal `WorkerSandbox.references?: { public?, private? }` binds those view
directories read-only at `public/` and `private/` beneath it. The launcher
refuses a view that is not a root-owned `0755` directory outside the brain, and
any view in a restricted, maintenance or transport launch.
`createApp` sets `referenceWorktreeAccess` whenever a reference pool exists.
Pi's internal `TOOL_RISK` classifies `reference_source` as `read` and
`reference_worktree` as `mutate`.

Hosted admission state (`WsHost.governedTurns`) and the server's contention lock
(`WsHost.workerLock`) are internal wiring. They do not extend the supported
embedder surface of `WsHost`; generated API reports retain that classification.


<a id="session-profile-picker-additive-1663"></a>

## Session profile picker (additive, #1663)

`ModelPickerProps.chat?` adds the approved This chat native radio group and
Limits disclosure: `profile` (governed/strict/null), `disabledReason?`,
`saving?`, `error?`, `running?`, `limits` (facts or null), and `onProfile?`.
Confirmed selection remains visible while saving or after failure; pending
controls preserve focus without accepting a second save. Voice, offline,
policy-locked and unavailable states show their reason read-only. The picker
remains reachable for a fixed model without effort controls. Native keyboard
behavior, 44px rows, Escape and return focus reuse the existing picker.
`SessionWorkerProfile` and `sessionWorkerProfileSchema` are additive SDK exports.

## Hosted policy review (additive, #1662)

The SDK exports `PROPOSE_POLICY_CHANGE_CONTRACT`, its name/input schema,
`PolicyChangeInput`, `POLICY_CHANGE_REVIEW_SCHEMA` and `PolicyChangeReview`
through `tool-contracts` and `server`. `BackendBridge.proposePolicyChange?`
accepts a native tool-use request id and that input, returning the server-held
review/receipt; absent capability means no hosted policy-proposal tool.
`PermissionRequest.kind` additionally accepts `policy`; this never receives
remembered or automatic approval. The machine behavior is specified in the
[MCP contract](mcp.md#hosted-policy-proposal-additive-1662).

`ApprovalCardProps.wrapActions?` allows long decision labels to wrap into
separate rows while retaining effective 44px targets. Omitted preserves the
existing card layout. `AgentPolicyRead` carries read-only policy hash/source,
validation notices, effective profiles, protected paths and the host's recorded
worker-resource limits. Parsed budget/scope/egress values are not enforcement
facts. No new extension seam or editor is introduced.

### Completed inference budget facts (additive, #1669)

`BackendActivityEvent.usage` reports cumulative completed-response usage for
ordinary interactive/voice turns; the existing autonomous variants retain
their Queue semantics. `budget_backstop` reports Claude's SDK budget stop.
`StartTurnRequest.maxBudgetUsd` passes the host's remaining turn limit to that
SDK. `ServerUsage`, `TurnBudgetReceipt`, `BudgetObservation` and `BudgetScope`
are the additive public wire types. `TurnJournalSummary.budget` shares the
existing receipt; its list-price cost never changes the effective billing cost.
`TurnFailure.budgetScope` supports the reviewed conversation handoff and UTC
day refusal. These are facts on existing backend and protocol surfaces, not a
new policy parser, budget provider or grant interface.

### Scope lifecycle and decision facts (additive, #1670)

The SDK protocol exports `ClientScopeDecision`, `ServerScopeDecisionReceipt`,
`ScopeDimension`, `ScopeCapReceipt` and `TurnScopeSummary`.
`TurnJournalSummary.scope` is optional. `StartTurnRequest.workerStarted` is a
server-only parent lifecycle callback; it is never serialized into workers and
never accepts a client/model capability. Both first-party adapters notify it
with the launched worker's concrete freeze/resume/kill/exit handle.
`WorkerSandbox.scopePolicy` feeds the existing capabilities-note generator from
the immutable admitted policy; `WorkerNoteFacts.hardTimeoutMs` states the
independent hard deadline. Kit `AskUserOption`/`ChoiceOptionProps.disabled`
make pending/offline scope options inert with a readable reason supplied by
the surrounding card. These additions ship in a minor; the wire behavior is
[specified separately](wire.md#turn-scope-additive-1670).

## Optional transcript diagnostics and recovery (additive, #1806)

`@schlessera/brain-ui-sdk/server` exports `createTranscriptStore`, the existing
`TranscriptStore` interface, and the additive `RecoverableTranscriptStore`,
`TranscriptDiagnostic`, `TranscriptRecord`, `TranscriptMetaRecord`,
`TranscriptMessageRecord`, `TranscriptFailure`, `TranscriptRecoveryProvenance`,
`TranscriptCorruptionError` and `TranscriptRecoveryError`. The factory returns
`RecoverableTranscriptStore`; existing third-party `TranscriptStore`
implementations gain no required members. Healthy `create`, `append`, `list`
and `history` signatures and results retain their existing shapes.

A malformed JSON/UTF-8 line or unsupported record quarantines that file in
place. Required metadata is the first nonblank record: `kind: "meta"`, an
`id` matching the filename, nullable string `title` and finite nonnegative
`createdAt`. Later records have `kind: "message"`, finite nonnegative `ts`, a
supported `SessionHistoryMessage` and optional finite nonnegative `costUsd`.
Unknown additive properties remain intact. Empty files, missing/wrong metadata
and repeated metadata are corrupt. Blank lines are allowed. Valid final JSON
without a newline is healthy; append supplies a separating newline.
Admission also refuses malformed optional fields that the wire reader would
normalize or discard: a verified raw prefix must remain valid without alteration.

`list()` excludes quarantined files, without aborting healthy enumeration.
`history()` and `append()` on a quarantined file throw
`TranscriptCorruptionError` (`code: "TRANSCRIPT_CORRUPT"`, `diagnostic`). Unknown
history remains empty; unknown append still refuses. Filesystem errors other
than absence propagate rather than being classified as transcript corruption.
No operation silently repairs, truncates, relocates or logs original content.

- `diagnose(sessionId)` returns `{ sessionId, status: "missing" }` for absence.
  Otherwise it returns `sessionId`, `sourceVersion` (SHA-256 of all source
  bytes), `prefixBytes` (exclusive verified byte boundary), and `records`
  (the contiguous admitted records, with original objects). Healthy results
  have `status: "healthy", complete: true`; quarantined results have
  `status: "quarantined", complete: false, failure`. The failure carries
  one-based `line`, zero-based `byteOffset`, `position: "final" | "interior"`
  and `reason: "invalid-json" | "invalid-record" | "invalid-utf8" | "missing-meta"`.
  Position describes whether nonblank bytes follow the failed line, not a
  guessed crash cause. No records after the first failure are admitted.
- `quarantined()` explicitly enumerates only quarantined diagnostics, including
  their qualified prefixes. Ordinary history never presents these as complete.
- `recover(sessionId, { sourceVersion })` is explicit authorization for the
  inspected version. It returns a **new** session id, with metadata title
  `Recovered: <original title or source id>` and `recovery` provenance containing
  `sourceSessionId`, `sourceVersion`, `prefixBytes`, `prefixRecords`, and the
  original `failure`. The original identity/bytes remain unchanged. Message
  lines, timestamps, costs and unknown properties are copied byte for byte;
  only metadata is replaced, with a trailing separator added if needed.
  Provenance persists in metadata and is accessible through diagnostics;
  normal `ChatSession` and history shapes gain no required fields.

Recovery refuses missing/changed source with `TranscriptRecoveryError`
(`code: "SOURCE_CHANGED"`), healthy source or missing valid metadata with
`"NOT_RECOVERABLE"`, and incompatible existing recovery content with
`"RECOVERY_CONFLICT"` (corrupt existing recovery raises `TranscriptCorruptionError`).
It hashes the full source at admission and again around publication, refusing
observed concurrent edits. Callers must serialize external transcript edits
with recovery: this is optimistic filesystem validation, not an OS lock against
arbitrary writers. The store itself never appends to the quarantined source.

Recovery validates its complete output, writes and fsyncs a hidden `.pending`
file, atomically links it without replacing an existing target, then fsyncs the
directory. The target identity is deterministic for source identity/version;
concurrent attempts and retries converge on that identity, including after
subsequent valid appends. Interrupted staging cannot appear in `list()`;
a process crash can leave hidden staging evidence. A failure after publication
may leave a complete labelled recovery, and retry validates it and syncs the
directory instead of creating a duplicate. A different source version requires
a new inspection/authorization and represents a distinct recovery.

Only optional plain API-loop backends use this helper. No shipped backend
currently calls it; Claude/pi keep native persistence. Adopting backends keep
normal `listSessions`/`getHistory` delegation, catch the typed per-session
corruption outcome, and invoke diagnostics/recovery only through deliberate
host-owned actions. They expose the returned title unchanged and resume the
new returned identity. No wire frame, HTTP route, UI destination or native
backend recovery interface is added by this SDK change. These supported
additions ship in a minor under the recorded #1806 rulings.

## Custom Other drafts (additive, #1887)

`AskUserCardProps` in `@schlessera/brain-ui-kit` gains optional `otherText?:
string` and `onOtherChange?: (text: string) => void` for a controlled custom
answer draft. Without them the card keeps a local draft. While Other is open,
the persistent Submit action invokes the existing `onOtherSubmit` callback
with current nonblank text, as Enter does. Blank text disables Submit with an
explanation. `showActions={false}` and closed exchanges still omit actions.
The client preserves selected predefined answers beside custom text in a
multi-select and the existing grouped-question submission path. No wire,
CLI/MCP or answer-delivery contract changes.

### Backend Storage roots (additive, #2010)

`AgentBackend.storageRoots?()` is a synchronous host-only observation of already
owned transcript/archive roots: `readonly {kind: "transcripts" | "archive";
path: string}[]`. It performs no setup or provider discovery. The server consults
only already initialized owners, never passes these paths to a worker bridge,
and converts them into opaque root IDs before transport. Older backends remain
valid and report unavailable transcript accounting. Claude supplies its exact
brain-specific live/archive leaves; Pi supplies its already resolved session root.

### Host Storage reader (additive, #2010)

`@schlessera/brain/storage` supports host-shell authors who need bounded live
physical metadata without evaluating a content repository. The operation
`readStorageInventory({brainPath, gitRoots?, signal?})` returns a promise of the
version-1 Storage inventory envelope, with the existing 100,000-entry/30-second
limits and isolated/reaped filesystem worker. `brainPath` is absolute;
`gitRoots` contains at most sixteen explicitly approved absolute external stores.
Invalid roots reject before traversal. The host must enforce user authorization;
this is not an agent-facing filesystem browser.

This inventory operation executes neither Git nor the brain CLI, and loads no repository
configuration/providers. It reads only fixed Git location markers (`.git`,
`commondir`, `objects/info/alternates`) through bounded non-followed descriptors,
approving external stores before reading their markers. It supports ordinary
worktrees and linked-worktree/alternate layouts; unsupported markers, redirects,
mount transitions and encodings remain partial evidence. It does not implement
Git configuration semantics or discover a repository from parent directories.
Host-selected root aliases retain the inventory's canonical-root semantics.

The ordinary standalone `brain storage inventory` CLI retains its existing Git
resolver contract and must run through the maintenance boundary when invoked by
a governed server. The HTTP inventory uses the public metadata reader so it
measures the canonical live objects, not a maintenance worker's native copy.
The same structural inventory schema is consumed; available allocation is still
a qualified charge and never a reclaimability guarantee. Bun/types/default
exports resolve source/declarations/build from the same release. Older core
installations without this entry produce unavailable inventory, with no CLI or
internal-import fallback.

### Storage maintenance protocol (additive, 0.44.0, #2011)

`@schlessera/brain-ui-sdk/protocol` exports `StorageMaintenanceKind`,
`StorageMaintenanceRequest`, `StorageMaintenanceItem`,
`StorageMaintenanceObservation`, `StorageMaintenanceReceipt` and
`StorageMaintenanceRow`. These describe the three fixed host-owner operations,
caller-owned durable identity, qualified state/outcome, headroom disclosure and
independent store/capacity measurements in the
[maintenance HTTP contract](../http-api.md#storage-maintenance-additive-2011).
They do not add an agent tool or generic executor. Existing automatic retention
and owner APIs retain their previous defaults.
Additive in #4540: the receipt and row `headroom` adds nullable
`packingRequiredBytes`, core's pack preflight need on a `pack-git` receipt
([pack headroom](http.md#storage-maintenance-pack-headroom-additive-4540)).

### Selected attachment application (additive, 0.44.0, #2012)

`@schlessera/brain/storage` additionally exports `STORAGE_ATTACHMENT_LIMITS`,
`StorageAttachmentRefusal`, `storageAttachmentPath`, `inspectStorageAttachment`,
`removeStorageAttachment`, `restoreStorageAttachment`, `storageAttachmentVacant`,
`inspectStorageAttachmentFacts`, and the `StorageAttachmentVersion` and
`StorageAttachmentFacts` types. The inventory reader keeps its existing contract.

Raw-file operations bind an absolute canonical Linux root, relative path and
exact descriptor-derived version (hash, size, mode, inode/stamp and parent chain).
They refuse symlinks, aliases, nested mounts and executable/protected targets.
The caller must own exclusive writer coordination, current human authorization,
verified durable recovery and intent before calling removal. Its optional final
`assertCurrent` callback revalidates authority immediately before unlink or restore;
restoration uses a caller-leased verified original and never overwrites a present
entry. These primitives neither provide a journal nor change its retention policy.
Raw hashing supports cancellation and bounded file size/time.

`inspectStorageAttachmentFacts(root, paths, signal?)` evaluates Git and bounded
current Markdown. Hosted consumers must run it inside their qualified maintenance
worker and discard outputs. It is not a privileged host-side Git reader, and its
unchecked scopes prevent interpreting an empty reference list as proof of no
consumers. Core semantics have no dependency on the UI database. Server contracts
and bounds are defined by the [removal HTTP contract](../http-api.md#recoverable-attachment-removal-additive-2012).

`@schlessera/brain-ui-sdk/protocol` exports `StorageRemovalInspection`, `StorageRemovalReviewRequest`,
`StorageRemovalStartRequest`, `StorageRemovalUndoRequest`, `StorageRemovalFile`,
`StorageRemovalReview`, `StorageRemovalItem`, `StorageRemovalReceipt` and
`StorageRemovalCapability`. They contain relative paths and opaque identities,
never private recovery roots, executable choices or credentials.

### Storage presentation (additive, #2013)

`@schlessera/brain-ui-kit` exports `StorageMap`, `StorageMapItem` and
`StorageMapProps`. Items supply opaque identities, names, ownership
(`brain`, `app`, `operator`), known disjoint bytes, a size/share label and optional
`smaller`/`interactive` flags. Props supply those items, CSS-pixel width/height,
an accessible group label and description ID, and `onOpen(id)`/`onUp()` callbacks.
The component performs no I/O; callers own the bounded, deduplicated inventory
and equivalent complete list. Unknown and nonpositive sizes have no tile area;
small tiles have no activation target. It preserves one roving tab stop.

### Storage breakdown ownership and rows (additive, #4544)

`StorageMap` keeps its props and `StorageMapItem` shape. Its skin changes:
ownership is tint, edge and label with no hatching (#4537 D8). Brain tiles
draw a solid edge, App an inner dotted edge, Operator a dashed edge, and the
`smaller` aggregate a neutral outline whatever its `owner`. Tiles of at least
62 × 40 prefix their name with the owner's letter (`B ·`, `A ·`, `O ·`) at
any width, and the legend decodes the letters. Neighbouring tiles are
separated by a 2px gutter, with areas proportional before the trim and the
label and target sizes measured on the drawn tile. It adds optional
`highlightedId`, `onHighlight(id | null)` and `muted`. A tile's accessible
name uses the owner word, and the aggregate's ends in "Open list.".

`@schlessera/brain-ui-kit` also exports `StorageMapLegend`, `StorageConsumerList`,
`StorageConsumerRow`, `StorageFilterRow`, `StorageSelectionBar`,
`StorageBreadcrumb` and `StorageSummaryRow` with their props types, the types
`StorageOwner`, `StorageMapLegendOwner`, `StorageSortKey`,
`StorageSortDirection`, `StorageCrumb`, `StorageGitFacet` and
`StorageEligibility`, `storageUnknownReason(reason)` and
`STORAGE_PARTIAL_REASON`. They take pre-formatted strings, numbers and
callbacks and perform no I/O. A row with a `null` size is the unknown row: a
`?` mark, `? not measured` and its reason, never a bar or a zero. Rows have no
Open action; the caller places Open in its inspect panel and the breadcrumb's
`actions` slot.
- `StorageConsumerRow` takes `action: "none"` (additive, #4549) for a row with
  nothing to open, such as a folder's own metadata. It renders as text, with
  no button, no glyph and no tab stop, in an interactive row's columns, and
  `onActivate` is optional for it.

### Storage volumes, history and tools (additive, #4542, #4543, #4545)

`@schlessera/brain-ui-kit` exports `CapacityGauge`, `VolumeCard` and
`VolumeGroup` with their props types and the types `CapacityLevel`,
`VolumeGroupItem` and `VolumeStatus`. It also exports the gauge geometry:
`capacityDrawable`, `capacitySegments`, `percentLabel`, `thresholdsValid`,
`tickLayout`, `CapacityFigures`, `CapacitySegment`, `CapacitySegmentKind`,
`CapacityThresholds` and `TickLayout`.
- The gauge draws used → reserved → available against total, with Low and Very
  low ticks at the fractions its caller passes.
- An unknown total, or figures that do not add up, draws no bar and shows a
  text mark.
- `VolumeGroup` is a radio group with one tab stop.

It exports `HistoryChart`, `EventList` and `Sparkline` with their props types,
`SCENARIO_DASH`, `projectionReasonText`, and the types
`HistoryEvidenceReason`, `HistoryMarker`, `HistoryPoint`, `HistoryScenario`,
`HistoryScenarioWindow` and `HistoryThresholds`.
- The chart is hand-rolled SVG with an equivalent data table.
- A `null` point is a gap, never a zero.
- Each qualified window is one dashed line (#4537 D9), and the chart never
  forecasts: scenario endpoints and labels arrive as props.
- `Sparkline` takes `showValue={false}` when its host row prints the value.

It exports `ToolRow` and `ToolList` with their props types and the types
`ToolRunState`, `ToolChange`, `ToolNotMeasuredReason`, `ToolOutcomeCounts`,
`ToolHeadroom` and `ToolHeadroomFigure`.
- A `ToolChange` is either a delta or a not-measured reason, never
  "unknown → unknown".
- A missing headroom estimate shows a `?` mark, never a bar.
- Short headroom never disables Run, because the server decides admission.
- `actionDisabled` (additive, #4549) holds the action button in place, inert,
  while the caller has another request in flight, so a focused Run or Cancel
  keeps focus. It reflects the caller's busy state, not headroom.

All of these take pre-formatted strings, numbers and callbacks, and perform no I/O.

The ui-react Settings selection accepts `storage`. `openSettings("storage")`
and the existing palette open the same lazy pane after Modules; Models remains
the default. This adds no main destination or keyboard shortcut. Requests and
local selections remain scoped to the current root and authentication lifetime.


### Storage history presentation (additive, #2059)

`AppShell` includes a persistent owner-scoped Storage status. It and the lazy
Settings pane consume named server guidance; there is no client warning or
forecast engine. `useHashRoutes()` accepts `#/settings/storage` after a current
authorized guidance read, preserves Settings leave guards and clears the link
when Storage closes. These additions create no navigation destination, keyboard
shortcut or new exported component. Evidence is isolated by root, account and
authentication epoch; forbidden responses clear it.

### Storage pressure policy constants (additive, #4539)

`@schlessera/brain-ui-sdk/protocol` (and the package root) exports the pressure
policy from the [storage guidance decision](../decisions/storage-guidance.md) as
named numeric constants. The host's severity computation reads them, so a client
drawing threshold ticks, bands or recovery copy stays in step with the severity
`GET /api/storage/guidance` reports:

| Constant | Value | Meaning |
| --- | --- | --- |
| `STORAGE_PRESSURE_LOW_PERCENT` | 10 | Low enters at or below this percentage of total available. |
| `STORAGE_PRESSURE_CRITICAL_PERCENT` | 5 | Critical enters at or below this percentage. |
| `STORAGE_PRESSURE_LOW_RECOVERY_PERCENT` | 12 | A Low capacity cause recovers only above this percentage. |
| `STORAGE_PRESSURE_CRITICAL_RECOVERY_PERCENT` | 7 | A Critical capacity cause recovers to Low only above this percentage. |
| `STORAGE_PRESSURE_LOW_FORECAST_DAYS` | 30 | Low enters when either qualified scenario is within this many days. |
| `STORAGE_PRESSURE_CRITICAL_FORECAST_DAYS` | 7 | Critical enters when both qualified scenarios are within this many days. |
| `STORAGE_PRESSURE_LOW_FORECAST_RECOVERY_DAYS` | 45 | A Low forecast cause recovers when both scenarios are beyond this. |
| `STORAGE_PRESSURE_CRITICAL_FORECAST_RECOVERY_DAYS` | 10 | A Critical forecast cause recovers to Low when either scenario is beyond this. |
| `STORAGE_PRESSURE_RECOVERY_OBSERVATIONS` | 2 | Consecutive qualifying fresh observations a recovery needs. |
| `STORAGE_PRESSURE_RECOVERY_SPACING_MS` | 60000 | Minimum time from the first to the last of those observations. |
| `STORAGE_PRESSURE_EVIDENCE_WINDOW_MS` | 21600000 | Evidence or a refusal older than this (six hours) is not current. |

Percentages compare caller-available bytes with the capacity total. Entry is
inclusive and recovery strict; a non-depleting scenario counts as beyond every
recovery horizon. Every active cause must recover, and an owner no-space refusal
still enters Critical independently of these values. The thresholds are not wire
fields: no HTTP or wire payload changes, and a client derives threshold bytes
from a capacity's `total`. A future change to a value is a change of meaning and
follows the breaking rule.

### Claude cumulative usage evidence (additive, #2025)

The server-only `BackendActivityEvent` variant `claude_session_usage` carries
optional `completed: TurnUsage`, `cumulative: TurnUsage` and
`reportedCostUsd: number`. `completed` is this host turn's completed root/child
response usage; `cumulative` and `reportedCostUsd` are source-qualified runtime
session totals, never turn receipts. Repeated events refine one host turn;
they do not represent additional spend. An absent cumulative total or completed
receipt stays unknown. The host persists a conservative auxiliary high-water
reconciliation separately from main usage, without assigning title-helper
provenance or relying on a model name. Direct backend consumers receive own
completed token counts on `result`; its absent cost remains unknown until a
host prices those counts. Autonomous Queue semantics are unchanged.

## Content-renderer entries (additive #2081)

The experimental `@schlessera/brain-ui-sdk/client` content seam exports
`ContentRenderer`, `ContentRendererProps`, `ContentRendererPack`,
`ContentRendererRegistry`, `ContentRendererTheme`, `createContentRendererRegistry`,
`defaultContentRendererRegistry` and `registerContentRenderers`.
Components receive source, optional path, mode (`chat | file | share`) and
theme (`light | dark | print`). Exact, case-sensitive language and extension
claims resolve first-registration-wins. Extensions include the leading dot.
Pack object identity dedupes registration; reset clears claims and identities.
A missing lookup returns null.

The React/DOM-independent `@schlessera/brain-ui-sdk/render` exports
`StaticRenderer`, `StaticRendererPack`, `StaticRendererRegistry`,
`ContentRendererTheme`, `createStaticRendererRegistry`, `registerStaticRenderers`
and `staticRendererFor`. Static entries carry claims, `needsBrowser`, and
`toStatic(source, { theme, path? }): Promise<string>`. The default lookup checks
language before extension on ambiguity. Client and static builds register
independently; neither loads code named by content/runtime configuration.

The experimental `@schlessera/brain-ui-sdk/testing` exports
`contentRendererConformance(pack, fixtures)`, `ContentRendererFixture` and
`ContentRendererFixtures`. A real-browser mount harness lets the suite exercise
client components in every mode/theme and static output in every theme.
The [authoring guide](../extending/content-renderers.md) specifies the token
block/root ground convention. Conformance tests trusted bundled code; it is
not a sanitizer. Dispatch, manifests and concrete packs are separate epic work.

### Stable hosted application roster (#2048)

The additive, trusted `StartTurnRequest.applicationAuthority?: "server"` field
identifies a deployment whose authoritative mutations use the server route.
The UI server supplies it on every interactive turn, independent of posture,
strict fallback or temporary bridge handler availability. It is session-stable
host configuration, never client/model input or a grant. Claude uses it to keep
legacy project MCP writers shadowed even when `applyBrain` is temporarily absent;
its fixed in-process application tools then refuse unavailable routes at call
time. Direct unhosted consumers omitting it retain their legacy project MCP
roster. Existing custom bridges without the field retain the prior `applyBrain`
presence fallback. Autonomous authority/rosters are unchanged.

### Deferred application indexing (breaking, 0.44.0, #2835)

`BrainApplicationResult` adds `indexStatus?: "pending"`, and `indexed` now
means the index covers the result's committed changes: a host that defers the
update reports `indexed: false` with `indexStatus: "pending"` and no error, as
specified in the [application contract](mcp.md). `BackendBridge` adds the
optional `awaitIndex(toolName)`. A backend awaits it before admitting any tool,
under the name the runtime calls it, and refuses the tool with the rejection's
message; the host resolves at once for tools that do not read the index. The
Claude and pi backends call it from their every-call admission paths (the
`PreToolUse` enforcement hook and the shared pi permission decision). A custom
backend that never calls it can read an index that misses applications its
turn already committed.

### A turn's data tree (additive, 0.44.0, #2848, #2846)

`BackendBridge.awaitIndex` takes an optional second argument, the tool's
`input` where the backend has it: `awaitIndex(toolName, input?)`. The host may
also refuse a read it cannot serve current. The first-party Claude backend
passes `tool_input` from its `PreToolUse` enforcement hook, and the host refuses
a Claude `Read` of a brain path this turn applied, naming `mcp__brain__brain_read`.
A backend that omits the input keeps the earlier behaviour.

The internal `WorkerSandbox` gains optional `@internal dataTree`
(`WorkerDataTree`: `{ root, index, indexWritable?, masked? }`, exported from
`/internal` with `WORKER_DATA_ROOT`, `/tmp/brain-worker-data`), and
`StartTurnRequest` gains the matching `@internal workerDataTree` for the
restricted envelope, as `workerProviderMasks`. The launcher mounts `root`
read-only at `WORKER_DATA_ROOT` and `index` read-only over its
`.brain-index/`, repeats the provider masks there, and sets `BRAIN_ROOT` and
`BRAIN_WORKER_DATA_ROOT` to `WORKER_DATA_ROOT` and `BRAIN_WORKER_CONFIG_ROOT`
to the brain path. Only a worker on an immutable startup view may receive one.
`WorkerProviderMasks` gains `@internal indexWritable`: the private index is
now mounted read-only unless the host's own build sets it. The first-party pi
backend reads its brain tools, `read_file`, `grep` and `brain_read` from the
tree and runs its shell there. In `@schlessera/brain-ui-server`,
`GovernedTurnHold` adds `dataTree?: TurnDataTree`. `AppliedEffect`'s
`content` and `base` also accept a `Uint8Array`: an image mask's PNG reaches
the tree through the same `commit` (additive, #2892).

### Prompt-cache diagnostic events (additive, #2050)

`BackendActivityEvent` adds `prompt_prefix` (`prefix: PromptPrefixFingerprint`,
`resumed: boolean`) once before the first request, and `first_request_cache`
(`usage: FirstRequestCacheUsage`) once for the first main request's receipt.
Both use the existing `BackendBridge.activity` channel and are observational,
never permission grants or provider-cache promises. Raw assembly text must be
hashed within the backend. Missing input components/counters stay `null`.
The host validates digest/counter shapes, copies only documented fields and
retains the first receipt; invalid or duplicate evidence cannot overwrite it.
Title helpers and child channels must never be reported as the first main
request. Their separately retained accounting remains independent.

`PromptPrefixFingerprint`, `FirstRequestCacheUsage` and `ActivityCacheDiagnostics`
are additive protocol types; their HTTP meaning and retention limits are in
[cache diagnostics](http.md#prompt-cache-diagnostics-additive-2050).

## Module content renderer declarations

`ModuleContribution.renderers?: Record<string, ModuleRenderer>` is an additive
module input. `ModuleRenderer` has optional `fences: string[]` and
`extensions: string[]`, required `client: string` and optional `static: string`.
Declarations are strict: unknown fields fail loading. Fence names match
`^[a-z][a-z0-9-]*$`; extensions start with `.`. Both entry specifiers
name export subpaths of the declaring module's own package, verified against
its `package.json` name.

Duplicate active fence/extension claims fail load naming both module owners.
Dormant declarations do not claim dispatch names. Built-in Mermaid reserves
`mermaid`, `mmd`, `.mermaid` and `.mmd`. Module lint resolves entries and
requires the static entry's named `toStatic` export to be a function. Ordinary
loading does not execute renderer entries. No runtime browser loading is added.
See [modules](../modules.md#content-renderers) and the
[renderer decision](../decisions/module-renderers.md).

## Claude title-helper evidence (additive, #2052)

The server-only `BackendActivityEvent` gains `claude_title_usage` with
`coverage: "observed" | "partial" | "unknown"` and `receipts`, an array of
`{ receiptId: string; source: "generate_session_title"; usage: TurnUsage;
costUsd?: number }`. It follows worker/exporter shutdown and precedes release
of the held terminal result. It does not replace or add to the existing
`claude_session_usage.completed` root/child receipt.

Purpose comes from the installed runtime's supported OTLP API-request event,
not a model name. Receipt identity deduplicates exports/replays; measured
helper usage is allocated only against the matching newly reconciled auxiliary
delta in the session transaction. A separate `Claude session title` Activity
run retains that usage/cost, while unmatched usage remains unattributed and
main/cache usage retains its existing completed-response semantics. Missing
or unjoinable evidence stays unknown/partial, not a free helper or an inferred
main-model charge. Operator telemetry destinations and opt-outs are preserved;
without a local receipt, ordinary unattributed accounting still applies.

### Built-in Mermaid content renderer

The built-in browser pack claims `mermaid` / `mmd` fences and `.mermaid` /
`.mmd` source files through the content-renderer registry. Its static entry
requires a browser and produces self-contained vector SVG without HTML
`foreignObject` labels. Shared PNG/PDF output and browser print use the kit's
opaque white `print` palette. Light and dark screen palettes remain unchanged.

`inlineMermaidDiagrams(markdown, theme?)` remains a compatibility entry point;
it now dispatches all bundled browser-only content renderers and defaults to
`print`. An explicit `light` or `dark` argument still selects that palette,
and `print` is an additive accepted theme. `shareMarkdown` retains its
`inlineMermaid` dependency name for existing callers. Failed or oversized
static rendering preserves the source fence and reports a lint warning.

### Deployment renderer registration (additive, #2087)

`@schlessera/brain-ui-react` exports experimental
`registerContentRendererPack(pack, { name, version })`, accepting the SDK's
`ContentRendererPack` plus the bundled module manifest name and package version.
Call it before mounting. Registration is build-time trusted code, identity
idempotent, with first-claim dispatch. It never imports server-named code.
`@schlessera/brain-ui-sdk` exports `ContentRendererDeclaration` for the
[authenticated bootstrap metadata](http.md#content-renderer-bootstrap-declarations-additive-2087).


### Native persisted Claude memory observation (additive, #1658)

`StartTurnRequest.persistClaudeMemory` is an optional host-only callback for
validated native Claude memory copy-out. The backend supplies a direct note,
its host-owned external directory, exact before/after bytes and before mode,
and a synchronous save closure. A null observation explicitly reports copy-out
that could not be inspected before a note callback. It is never serialized into a worker or
accepted from a client. The first-party server retains/pins versions and a
private pending receipt before invoking the closure, then publishes a steering
change only after the save succeeds. Failed or interrupted finalization remains
partial/unconfirmed. Other backends need not implement Claude native-memory
persistence; this adds no agent history authority or new public request route.

The callback may return a promise (additive, #2814): the first-party server
commits its journal records on a write worker, off its event loop, and invokes
the save closure only after they commit. A backend awaits the returned value
before it persists the next note or ends the turn; a callback that returns
nothing behaves exactly as before.

### Journal and Activity writes commit off the event loop (#2814)

Ruling 1 on [#2789](https://github.com/schlessera/brain-kit/issues/2789)
moves the hosted server's journal, Activity and native-lease commits to a
write-worker thread at `synchronous=FULL`, and makes their callers
asynchronous. On the `TurnJournal` reachable through `WsHost.journal`:

- `writeOperation` takes statements (`JournalStatement[]`) instead of a
  callback, and resolves with each statement's change count once they commit
  as one accounted write.
- `bindSession`, `persistClaudeMemory`, `recordClaudeMemory`, `reserveRevert`,
  `finishReserved`, `withRetainedRemoval`, `withRetainedVersion` and
  `version().stream()` return promises that settle after their commits.
  `bindModel` still answers synchronously, from the active turn's binding.
- `ready` settles once startup recovery has committed. It rejects with the
  refusal that `createTurnJournal` used to throw.
- `begin` (via its options object) and `reserveRevert` accept optional
  `principalId?: string | null` to record the executing principal on the turn
  row, and `turnPrincipal(sessionId, turnId)` returns the recorded principal ID
  or `null` when absent or unattributed (`createTurnJournal`,
  `packages/ui-server/src/brain/turn-journal.ts`).

`AwaitableActivityStore` is the Activity store as the hosted server holds it.
Its reads are the `ActivityStore` reads. Its writes may return promises that
settle after their commit. An `ActivityStore`, whose writes all commit before
they return, satisfies it. Refusal classes and transaction order are
unchanged. These shapes change at a pre-1.0 minor under that ruling.

The optional `ActivityStore.lifecycleSnapshot(turnId)` returns a lifecycle and
its `highWaterSeq` from one read transaction, or null when absent. The built-in
store provides it. Without either atomic lifecycle reader, REST and the stream
read the sequence through the store before its lifecycle row; REST still returns
that conservative `lifecycleSeq` for prior store implementations.
`ActivityStore.snapshotRun(runId, rootOnly?)` optionally reads only open roots
with the full run sequence from the same transaction. The index stream lowers
that floor only before a run change above the shared pump cursor, whose normal
delta will reach that socket. It keeps the full floor for already-passed
changes, including reconnects. Older stores returning full run snapshots
remain supported.

The internal startup observer's `missing(name, omitted?)` accepts an optional
positive omitted observation count. The safe observer wrapper forwards that
count without allowing diagnostics to fail a turn. This supports bounded SDK
sampling and the lifecycle's additive `backendEvidenceOmitted` count.

### Consistent Activity lifecycle snapshots

`ActivityStore` adds optional `snapshotLifecycles({ turnId?, sessionId?, limit? })`,
returning `{ lifecycles, highWaterSeq }` from one read transaction. Each lifecycle
includes its separately stored client receipt, and each sequence belongs to that
same database snapshot. `AwaitableActivityStore` inherits this synchronous read.
Prior store implementations need not provide it: the Activity stream reads a
conservative sequence floor before re-reading lifecycle data, permitting replay
without losing a receipt delta. Existing methods and factory return shapes remain
compatible. This additive API ships in a minor release.

### Late Activity session association

`ActivityStore.patchSpan` accepts an optional `sessionId` to bind an unnamed
active span when the backend reports its session after the first frame. Repeating
the same identity is allowed; changing an established identity or patching a
terminal span returns false without modifying the row. The recorder persists
this identity in both the queryable session column and the existing attributes.
This additive API ships in a minor release.

## Backend host exec configuration (additive, #1429)

`BackendModuleContext`, `ClaudeBackendOptions`, `CreatePiBackendOptions` and
`BackendRegistryOptions` accept optional `exec: ExecWrapperConfig`.
`probeBackendRuntimes` accepts the same optional configuration as its sixth
argument. The app passes its resolved `ServerConfig.exec` to startup probes
and backend construction. Both first-party backends use that host configuration
for runtime probes, Claude SDK workers and Pi grep/bash tools, including tools
inside Pi workers. An explicit empty object disables the optional wrapper;
an absent field preserves ambient-wrapper compatibility. Standalone backend
factories preserve omission, resolving the ambient wrapper and killer at the
existing turn/tool-spawn boundaries; Pi serializes that host fallback into each
worker turn. Explicit host configurations are copied at construction.

A Pi worker's view gains each configured helper file read-only at its
configured path, and nothing else of the directory holding it, in ordinary and
restricted workers alike. Each helper a worker runs, the Pi wrapper and killer
and the ordinary Claude worker's wrapper, must be an absolute path naming a
regular file, directly or through a symlink; anything else refuses the turn
before any relay, reservation or worker is acquired. Existing argv, environment
and permission semantics remain unchanged; the optional wrapper never replaces
worker isolation.

## Module metadata admission cancellation (additive, #2457)

`BrainClient.modules({ signal })` accepts an optional abort signal. It cancels
metadata waiting for execution admission, including a required CLI version
probe. Once an execution owns its admission locks, its worker, output
publication and cleanup drain normally. Cancellation between a version probe
and the module lookup prevents the latter from starting. Calls without an
option preserve their existing behavior and result shape.

The internal host boundary carries a separate admission signal so existing
execution cancellation, including search worker termination and output drain,
keeps its semantics. The optional `BrainClient.modules` input is an additive
public TypeScript change and ships in a minor.

`createApp()` passes each `/api/status` and `/api/modules` request's signal,
so a caller that disconnects cancels its queued metadata. `close()` cancels
every metadata request still waiting for admission as soon as it begins.
Admitted metadata is a shared run: it drains within `close()`'s 10 s grace
period and is then cancelled with the other shared runs (#2473). The response
shapes and status codes are unchanged.

## Pi provider sign-in export (additive, #2485)

The `@schlessera/brain-backend-pi` root exports `createPiAuth(options?)` again,
with the types its signature reaches: `CreatePiAuthOptions`, `PiAuth`,
`PiAuthProviderStatus`, `PiAuthRuntime`, `PiLoginFlow` and `PiLoginFlowStatus`.
`PiAuth` is the headless OAuth sign-in service ui-server's `/api/pi-auth/*`
routes drive through the optional backend loader. The curated root dropped it
in 0.41.0, so those routes threw on every request; restoring it changes no HTTP
shape.


The #3070 contextual conversation amendment adds optional `contextualTasks`
evidence/open negotiation and `LiveConversationSession.bindContextualWork`.
`ConversationWorkRef` and receipts discriminate contextual task/native identity
from reviewed utterance identity; contextual work has no utteranceId. Result
acceptance may explicitly be unknown; `returnWork` can report acceptance evidence.
Unassigned fragments may carry explicit unavailable timing and native finalization
evidence instead of a provider interval. Exhaustive consumers must handle unknown
work/delivery and `voice-context` message provenance. These pre-1.0 breaking
changes ship in a minor under the October 28 #3070 ruling; see the normative
[wire amendment](wire.md#contextual-conversation-tasks-3070-october-28-ruling).


### Conversation output recovery and control ownership (#3053)

The React root's conversation client exposes `outputRecovery` independently of
`micOn` and `recoverOutput()` for an output-only timeout. `attachControls()`
returns an idempotent release callback; a same-commit control remount retains
ownership, while releasing the last owner ends conversation at the microtask
boundary. Cleanup is not a manual Mute. The [client lifecycle](wire.md#shipped-conversation-client-960)
defines the breaking semantic change from repeated Resume to continuous consent.

Manual Send, reviewed question answers and Discard end input through bounded
output recovery rather than leaving `outputRecovery` in `speaking`. Discard
retires the reviewed input identities; late recognition cannot restore them.
These actions and Mute cancel pending automatic review timers, while output recovery
remains independent of microphone consent.

### Conversation capture intent and meter readings (#3699)

Additive. The conversation client's state carries `capture`, the intent behind
`micOn`: `idle` before Start in an entry, `listening` while consent stands
(recoverable transitions restore capture on their own), `muted` after a manual
Mute until Unmute, and `stopped` when a genuine failure withdrew consent and only
a new Start resumes capture. Manual Mute stays `muted` across teardown and
reconnects. `levels()` returns display-only 0–1 readings, `{ input, output }`:
the newest microphone block while capture is open, and the 10 ms window of the
reply sounding now. Neither value gates capture, endpointing, output recovery or
permission routing.

<a id="start-card-persona-choice-3698"></a>

### Start-card persona choice (#3698)

Additive. The conversation client's state carries `personaChoice`, the
`ConversationPersonaRef` this entry's Start sends instead of the saved persona's
`personaRef`; `null` sends the saved one. `choosePersona(ref | null)` sets it
before Start: a persona picked on the Start card, `{ id: "standard", revision:
"builtin" }` for "Use Standard this time", or a ref with `voice: "default"` for
"Use the default voice this time". It is ignored once Start was agreed, saves
nothing, and is cleared on Enter and Leave. The host still refuses a revision
that is no longer current. When the host refuses a first Start that opened
nothing, the entry may choose its service (`chooseService`) or persona again
before the next explicit Start; a `CONVERSATION_PERSONA_CHANGED` refusal also
clears `personaChoice`. Neither call opens a microphone, reads history or
contacts a provider.

### Retained dialogue data (#3177)

The SDK protocol exports `DialogueEvidence`, `DialogueRecord`, `DialoguePage`,
`ClientDialogueRead` and `ServerDialogueHistory`, with runtime schemas in the
existing schemas entry. These are data-only retained history, not provider-native
messages or task admission. Their identities/bounds/coverage and the breaking
retention supersession are defined in the [wire component](wire.md#durable-live-dialogue-breaking-retention-supersession-3177).
Optional history-owner metadata on conversation open/start and plain chat input
is additive; legacy backend session IDs and native provider guards keep their
meaning. No provider history-selection API is delivered by this slice.


`DialogueEvidence` additionally includes `voice_interruption` and `voice_end`
(#3729, additive in 0.45.0), with their runtime schemas in the same entry.
`DialogueJournal` gains `interruption()` and `ended()` for the host's existing
write path. The [wire amendment](wire.md#retained-barge-in-and-conversation-end-additive-0450-3729)
defines when each is written and how the client draws them.

For account-owned retained history (#3963, additive in 0.45.0),
`DialogueOwner` gains optional `principal_account`, the stored account beside
`principal_id`; `SessionCatalog` gains optional `dialogueAudience(owner,
principalId)`, whether that login may receive the owner's pages; and the
`DialogueJournal` publish callback receives the owner as an optional third
argument after the unchanged page and `principalId`. Existing catalogs and
callbacks keep compiling and behave as before. The
[wire amendment](wire.md#retained-voice-history-belongs-to-its-account-additive-0450-3963)
defines who may use the history.

Failed-write live text exposes optional `ServerConversationEvent.retention` and
`ServerError.historyOwnerId`, plus the existing client projection's explicit
unsaved recognition/output fields (#3177). These are additive evidence and
failure-scoping data. `DialogueJournal.voice` reports commit success to its
callback; current-epoch text remains observable when the callback reports a
failed write. No provider-facing history or authority interface changes.

## Existing-chat live context (#3178)

`LiveConversationOpenOptions.history?: ConversationHistoryEnvelope` is an
additive input on the existing live-provider seam. Version 1 contains ordered
`HistoricalItem` values and coverage with explicit `HistoryGapReason` values.
Optional host-only `newestRefs` identifies the possible newest items after exact
causal joins; it qualifies omissions and never enters provider text.
Typed chat (including recorded dictated/submitted-voice source), uncertain
recognized speech, generated voice replies, completed
host facts and gaps remain distinct. `HistoricalResultRef` preserves the exact
conversation/epoch/request/turn join internally; all source references,
provider identities and operational metadata stay out of provider text.
Recognized speech is never authenticated operator dialogue; generated text
never proves playback. Historical items grant no admission or permission.

The host reads canonical journal pages after authorization and known-chat
admission, joins native backend-owned answers only by exact position witnesses,
and reads completed facts through exact retained receipts. Live user items require recorded source provenance: exact turn identity, or
ordinal matching with equal full native/source duplicate counts when turn IDs
are unavailable. Unproven user items become in-place `source_unavailable` gaps
with partial coverage; ordinary chat display keeps its existing fallback. Native
assistant text remains historical data. This excludes contextual task wrappers
regardless of journal paging or receipt retention, as well as raw audio, hidden
thinking, tool requests and native response handles. Missing cross-stream position evidence qualifies order, without
replacing full native answers with range copies. A read failure refuses startup;
there is no automatic provider retry or context-free fallback. Authorization,
entry lifetime and owner/generation are rechecked after reads.

Both first-party adapters freeze one historical-data seed per native open.
Selection uses a combined exact serialized UTF-8 text ceiling, framing and
omission markers included: Gemini 24,000 bytes/16,000 fact bytes; GPT 7,500/5,000.
GPT's byte ceiling estimates headroom under its documented 8,192 rendered-token
limit; it is not a tokenizer proof. History previews within one-third of total,
reserving only actual bytes. Resync uses the remainder with the explicit fact
cap; history is selected again from remaining total/fact bytes, excluding only
exact result identities actually emitted by resync. Newest request/state and
newest historical discussion take priority, then whole facts (resync first),
then older discussion. At most 128 historical items are selected. Whole omitted
items leave in-place gap markers and coverage; `tailOmitted` reports an omitted
newest item, conservatively also qualifying discarded text whose cross-stream
recency is unknown. Partial coverage uses “may be missing” copy rather than a
claim about the exact newest item. These bounds never delete the display archive.

`LiveConversationSession.historyCoverage?` exposes the adapter's actual bounded
historical selection as `{state, tailOmitted, includedMessages?}`. The optional
`includedMessages` (additive, #3699) is the number of prior chat and spoken
messages the startup context actually carried; completed results and gap markers
are not counted, and it is 0 when no history block was sent. It is host-only
display data: it is never part of any provider-facing text. Third-party providers may ignore
the additive history input but cannot thereby claim existing-chat continuity.
The frozen provider prefix/tools/instructions are never rewritten within an epoch.

The reachable `SessionCatalog.attachMessageSources` signature also accepts
optional `strict?: boolean`. The default preserves ordinary display recovery's
existing fallback. `true` propagates source-read failures for live startup so
internal task carriers cannot be reclassified as typed chat after a read error.

`WsHost.prepareHistory(sessionId, messages, strictSources?)` performs strict source
joining in the ordinary position, after exact native turn/failure identity joins.
It must not normalize file-bearing user bytes before those prefix digests match.
Unwitnessed native prefixes precede the earliest journal evidence as a selection
policy, not a chronology witness. Later unpositioned runs follow their native
predecessor before the next witness. Exactly witnessed assistant ranges stay at
their recorded positions even when their request is unwitnessed. Unknown order
always carries a gap/partial coverage; missing request records in a partial source
do not prove that a turn predates the journal. Bounded selection preserves the
newest journal discussion and conservatively qualifies discarded ambiguous text.
An exact contextual receipt/turn/submitted-text join excludes a task carrier when
its asynchronous source metadata write failed, without filtering unrelated equal
user text. Any exact unclassified carrier without a provable native answer/nearest-
user join fails the snapshot closed, regardless of task state or later native turns.
Receipt lookup also requires the exact conversation, principal and session.

`ConversationProfile` and `conversationProfileSchema` are public SDK exports for
`{providerId, capabilities, disclosure}`. Hello may advertise this profile and
Start may echo it, with the intentional legacy admission refusal documented in
the wire component.

The host helper `ConversationHost.profile(contextualTasks?)` supplies the same known
provider-free effective disclosure for hello, admission comparison and opened
receipts. The host refuses undisclosed legacy starts before touching their scope;
the wire section records the deliberate privacy admission compatibility correction.


## Indeterminate storage settlement (#3185)

`StorageSettlementIndeterminate` is an additive error export from
`@schlessera/brain-ui-server`. Its `operation: string` names the bounded wait;
optional `cleanup?: Promise<unknown>` observes the original owned operation
through its genuine eventual success or failure. Awaiting the error's cleanup
is optional and can remain pending indefinitely. Neither the error nor a
rejected close proves persistence, cancellation, worker exit or resource
release.

`BrainUiApp.close()` refuses new admission at once and monitors real outstanding
requests on both its shared UI/journal SQLite worker and its separate native-lease
SQLite worker throughout cleanup. Native manager RPCs do not acquire a SQLite
deadline. A request pending at
close gets ten seconds from observation; a later submission gets ten seconds
from submission, including native FIFO queue wait. An unsettled native request
rejects close while retaining the actual cleanup continuation. This is not a
whole-app wall-clock deadline: protected CLI writers may outlast the CLI grace,
healthy reads canceled at the end of that grace still let close resolve, and
Activity preserves its own transport deadline and exact genuine error identity.
Close keeps one public outcome across repeated calls. Borrowers drain in their existing order,
then the actual writer closes before the reader. No worker termination or early
reader close is introduced. A genuine cleanup failure that settles without a native storage deadline
keeps its original identity; later cleanup errors remain observable through
`cleanup`. The deployment shell owns physical process exit.
`WsHost.close()` likewise bounds dialogue settlement and rejects indeterminate
storage without releasing the actual journal or writer ownership.

This is an additive diagnostic/lifecycle clarification in a minor release.
Existing successful close, FULL durability, archive retention and no-replay
guarantees remain. The error supplements existing close rejection rather than
turning a timeout into successful disposal.


## Local recording duration (breaking before 1.0, 0.44.0, #3225)

The [maintainer ruling](https://github.com/schlessera/brain-kit/issues/3225)
selects ten minutes of actual audio and a separate 660,000 ms monotonic
backstop. Exported `LocalCaptureChunk.startMs`/`endMs` and `Recording.durationMs`,
`savedThroughMs` and `interruptedAt` now measure complete emitted WebM/Opus
packet audio. Unsupported codec/container forms, including audio/mp4, retain
conservative elapsed-wall timestamps for the rest of that recording. Old stored
wall timestamps remain readable without migration. No field, stop reason or
state is added. This semantic change ships in a minor before 1.0.

<a id="read-only-serving-app-handle-breaking-0460-5262"></a>

## Read-only serving app handle (breaking, 0.46.0, #5262)

`BrainUiApp.db` from `@schlessera/brain-ui-server` is read-only once
`createApp` resolves. The app commits every write on its write worker's own
connection, and the handle has `PRAGMA query_only = ON`, so a write through it
(an `INSERT`, `UPDATE`, `DELETE`, DDL or `BEGIN IMMEDIATE`) fails at SQLite
with `SQLITE_READONLY`. Before, such a write committed on the event loop. Reads
are unchanged. A handle for an in-memory database (`DB_PATH=":memory:"`) has no
worker and stays writable. No signature changes; `api-report/` is unchanged.

Migration: a host that wrote through `app.db` opens its own connection to the
database file and writes there, as the cron runner does. Writing the app's own
tables is not part of the contract, before or after this change. The maintainer
ruling is on #5262 (Re-ruling 6). This breaking change ships in a minor before
1.0.

<a id="local-capture-stop-deadline-additive-0460-5264"></a>

## Local capture stop deadline (additive, 0.46.0, #5264)

`startLocalCapture` in `@schlessera/brain-ui-react` waits at most 3 seconds
after a stop for the recorder to report it stopped. `LocalCapture.stop`,
`LocalCapture.ended` and `LocalCaptureSink.end` then settle and the microphone
is released even when the recorder never reports it; before, they never
settled and the microphone stayed live. In that case the reason is
`interrupted` instead of the one `stop` was given, since the last chunk may be
missing, and a chunk the recorder delivers afterwards is not handed to the
sink. A recorder that reports its stop in time behaves exactly as before. No
field, stop reason or signature is added; `api-report/` is unchanged.

<a id="composer-attach-label-additive-0450-3045"></a>

## Composer attach label (additive, 0.45.0, #3045)

`ComposerProps` in `@schlessera/brain-ui-kit` gains optional
`attachLabel?: string`, the attach trigger's accessible name. Omitted or empty,
it is "Attach — photo, camera, files" (previously the fixed
"Attach — photo, camera, file"). An actionable trigger also paints that name as
an `aria-hidden` pointer tooltip; an inert trigger, including a dictating
composer's, has neither. Existing props and defaults are otherwise unchanged,
and no wire schema changes. `api-report/` records the added prop.

<a id="composer-mic-control-additive-0450-3727"></a>

## Composer mic control (additive, 0.45.0, #3727)

`ComposerProps` in `@schlessera/brain-ui-kit` gains optional
`micControl?: ReactNode`, a caller-drawn mic (the kit's `MicButton`) in the
`send` and `plain` field's mic slot. When it is set, `mic`, `onMic`,
`micLabel`, `micTip` and `micUnavailable` are ignored, the slot takes the
control's 44px target with -4px
block margins (a 54px field), and the field aligns its controls to the last
line of a multi-line draft. The `voice` variant keeps its own disc. Omitted,
the composer renders exactly as before. No wire schema changes.
`api-report/` records the added prop.


<a id="spoken-turn-details-additive-0450-3728"></a>

## Spoken-turn details (additive, 0.45.0, #3728)

`SpokenTurnProps` in `@schlessera/brain-ui-kit` gains optional
`details?: SpokenTurnDetails`, and the package exports the new type
`SpokenTurnDetails` (`Omit<TranscriptQualifiersProps, "trigger">`). With it, a
spoken turn renders one visually hidden "Details" stop, named by the existing
transcript-qualifier string and marked `aria-haspopup="dialog"`, that shows as a
pill on keyboard focus or after a 300ms pointer hover. Enter, Space, Shift+F10,
the ContextMenu key, a right-click (unless text inside the turn is selected) and
a 500ms touch long-press open the existing transcript details dialog, and focus
returns to the stop on close. No glyph renders. `TranscriptQualifiersProps`,
now reachable through that type, gains optional `trigger?: "glyphs" | "reveal"`;
omitted or `"glyphs"`, the trigger renders exactly as before. A turn without
`details` is unchanged. `api-report/` records the added props and type.

## Prospective trust policy data (additive, #3607)

The governance policy types reachable through ui-server's public signatures
accept optional `taint.trusted_sources` and resolve it to a validated list,
empty by default. The [supported input](../supported-inputs.md#prospective-trust-policy-data-additive-3607)
defines strict selectors, capability defaults and bounds. The same-commit API
reports record this additive type change. Pure canonicalization and matching
helpers remain on the existing brain-common internal governance-policy entry
point and establish no new extension seam or runtime authority. No SDK safety
capability, HTTP endpoint, history DTO or provider conversation changes here.

### Human trust Settings publication

Security Settings now consumes the protected trust publication surface. The
list GET is available to authenticated callers and adds `mutationAllowed`;
this reflects a live password/passkey owner at read time, never grants commit
authority. It exposes only the current served brain's trust policy facts, not
operation identities, review bytes, private grants or history. Prepare, commit
and per-request receipt reads retain the live owner checks. Mixed-version hosts
that omit `mutationAllowed` are read-only in the UI. List reads recheck live
principal usability after the brain-lock wait: a revoked or expired caller gets
no policy facts. Losing owner availability invalidates private review bytes and
pending mutation replies; a readable downgrade (`mutationAllowed !== true`)
during a dispatched save (`committing`, `uncertain` or `receipt-lost`) drops
private review bytes while keeping the receipt request ID so "Check save
receipt" returns when owner authority is restored without replaying the save,
and a failed list refresh disables writes until a fresh successful read.
Operation responses (`/api/trust-settings/prepare`, `/api/trust-settings/commit`
and `/api/trust-settings/:request`) include the additive boolean
`review.expired`, evaluated against the host clock under the brain lock
(`readCurrent`, `packages/ui-server/src/brain/trust-settings.ts`; optional
`expired` field on `TrustOperation`,
`packages/ui-react/src/lib/trust-settings.ts`). Only host-proved expiry
(`review.expired === true` on a `prepared`/`not_published` receipt or a
`request_expired` commit refusal) lets the UI discard a review as unpublished;
browser clocks ahead of the host and older hosts that omit `review.expired`
leave a dispatched save uncertain until host evidence establishes its outcome,
while unknown publication remains uncertain. The list's optional `instances` maps each rule ID to an observation-only source
incarnation token captured with that policy. It grants no publication authority.
An edit/remove draft can refresh across unrelated trust revisions only when its
selected rule bytes and incarnation are unchanged. A changed/missing incarnation
or selected rule requires explicit re-selection; older hosts without tokens keep
the conservative same-revision requirement. A denied read clears every protected
draft field. Missing retained receipts can be left as outcome unknown, without
replay or a success claim. Required enforcement capabilities are rechecked for
both Review and Save; removing a rule remains available when enforcement is
unavailable. Enforcing policy facts refresh with list reads and after Save; old
facts during refresh are labeled last-read, never current enforcing facts. Missing runtime capabilities
never imply active trust; repository rows remain disabled/unverified while
repository enforcement is unavailable. Settings edits are prospective and never
commit historical safety verdicts. The SDK schemas entry point exposes the
existing canonical trust parsers and rule/list validators for browser inputs.

The optional `/api/trust-settings` HTTP surface is a policy-publication
building block. `GET /api/trust-settings` reads the current trust-only revision,
exact policy hash, `origins`, `repositories`, repository-identity availability,
and independently advertised runtime enforcement capabilities. The composed host enables origin/recipient enforcement; repository enforcement remains unavailable.
`POST /api/trust-settings/prepare` accepts strict version-1 JSON with
`expectedTrustRevision`, `expectedPolicyHash` and exactly one `change`:
`{action:create|edit,rule}` or `{action:remove,ruleId}`. The host issues the
request/operation/review IDs and retains exact base/proposed UTF-8 policy text,
reviewed SHA-256 and a 15-minute expiry. A selector change requires remove/add.
Repository creates/edits use the concrete fixed host metadata path. Browser
stable IDs must match independently observed provider IDs. The review retains
`repositoryIdentity` (or null) and `includesFutureRepositories`; owner rules
explicitly include future repositories currently owned by that namespace.
Every commit obtains fresh metadata inside the journal observation window,
compares repository/owner IDs, canonical names and privacy with the reviewed
identity, and checks its exact selected grant/credential authority at the final
synchronous publication boundary. Unknown metadata, changed identity, missing
private grants and lost API recipient permission withhold publication. No agent
turn or generic relay is created. Existing repository rules can still be read
and removed when metadata is unavailable.

Each metadata operation has a 30-second deadline and a 1 MiB charged-wire
allowance further bounded by the ordinary policy's egress byte limit. Host
allow/deny rules remain effective; public metadata stays anonymous. HTTP
cancellation ends that operation. The lookup establishes no incoming source
trust, general recipient permission or Git acquisition/write capability.

`POST /api/trust-settings/commit` accepts only `{version:1,requestId,reviewId,
reviewedBytesHash}`; `GET /api/trust-settings/:request` only reads that caller's
receipt/review and current policy. Both mutation routes require a present exact
same-origin Origin and JSON, at most 65536 bytes, plus a live password-mode
password/passkey owner. Agent, ambient, voice and body-supplied identity/channel
fields supply no authority. Authority is checked after waits and at publication.

Receipts bind principal/credential lifetime, served brain, operation, request,
exact base/topology and reviewed hash. Prepared state precedes any write; the
shared privileged publisher syncs staging bytes and the containing directory.
Only a FULL durable proof written after this operation's publication establishes
`publication:proved`. The same transaction retains a bounded current GitHub
owner-boundary fact tied to the operation, principal, authority, exact reviewed
bytes and selector. It survives bounded operation-receipt pruning, while rule
removal/target change retires it. Equal current policy bytes and prepared
metadata cannot create this evidence. It is historical publication evidence;
a future source-rule verifier must still qualify the actual read and fresh
current identity independently. The internal `repositoryApproval` reader is
host-only and grants no runtime capability. The original v1 selector format is
unchanged. A crash in writing/rename before that proof returns
`unknown`, even if current file bytes match. Retries with identical commit data
only read the original outcome; changed data conflicts. Expired handles can
never create operations. Prepared/readback text survives stale-base refusal.

The receipt stages are `prepared|file_published|committed|partial|unknown|refused`;
`committed` with `enforcement:enforced` reports a qualified origin/tunnel publication only after the live revision and active input fences have updated. Repository publication and hosts without origin enforcement continue to return `partial` with `enforcement:unavailable`.
`currentRule:present|removed|changed|unknown` is refreshed on reads, independently
of historical publication proof. Readback loads the durable operation and policy
projection within the same brain lock after any in-progress commit finishes. An enforced origin removal has already fenced later active-turn admission and interrupted affected source streams.
No agent turn, provider message or ordinary governance snapshot is changed.
The journal awaits asynchronous metadata and publication before releasing its
Settings observation window. It records intervening changes with their ordinary attribution before
entering the synchronous approved write, and a failed lookup or a callback that
publishes nothing cannot grant user-policy attribution. A missing publication
callback cannot produce proof.
The live trust projection retains last-valid rules on invalid policy, reports
an error, and increments its decimal uint64 revision only for trust-list changes.
Exhausted revisions refuse both new reviews and publication of retained reviews
before any protected policy write; request revisions above uint64 also refuse.
The composed host shares its live trust revision with proxy and backend admission. The protected policy proposal publisher refreshes the same projection while it holds the shared brain lock, before reporting updated; qualified turn preparation refreshes it too. A synchronous anchored trust-list check never serves stale disk/projection matches during that refresh gap. When stable verified `trusted_sources` differ from the durable projection, such as after a hand edit or sync during an active turn, a live read serves a restricted view rather than refusing (#4352). It keeps the durable revision and policy hash and only the rules the edit left byte-identical. It keeps a source instance only where that rule's selector and `incomingContent` are unchanged. So a removed, retargeted or disabled source fails its own fence with `source_trust_changed`, an added or edited rule authorizes nothing until projected, and unrelated sources, recipients and model relays continue. A read whose anchored verification itself changed still refuses (`stale_revision`). Either case schedules one background reconciliation per reader under the trust projection lock. It waits at most ten seconds and retries by timer one second after a failure, and no turn waits on it. Each reader notifies its own subscribers whenever the view it serves changes: on the restricted view, and when any reader's durable projection lands. While a turn subscribes, the reader also checks the policy's metadata generation every second. An edit is therefore fenced and reconciled without another admission, a Settings read, a new turn or a restart. An owner-policy snapshot is never taken from a restricted view. Invalid policy retains last-valid rules with an error. Ordinary turn budgets, commands and profiles retain their admitted snapshots.

`OriginTrust.refresh` returns without taking a lock when the observed policy hash equals the durable projection's hash and the projection carries no error. Otherwise it queues the trust projection lock (`trust-projection`), never the brain lock (`BRAIN_LOCK_KEY`), cancellable on turn abort, so a changed policy is projected while an index holds the brain lock (#4404). Every durable trust projection write holds the trust projection lock. Lock order: a holder of the brain lock may take the trust projection lock; a holder of the trust projection lock never waits for the brain lock. Settings list, read, prepare, snapshot and repository-approval reads take it inside the brain lock for their refresh only. A Settings commit holds it from its base check through publication and its own post-publication projection, so no other refresh writes a revision between them and the publication proof's `expectedTrustRevision + 1` stays exact. The policy proposal publisher takes it only for its post-publication refresh; a turn refresh that projects the published bytes first leaves that refresh unchanged.

The HTTP boundary admits at most 32 concurrent requests per principal and 256
for the served brain, including lock waiters; excess requests return retryable
`busy` (503) before joining another wait and recover as earlier requests finish.
There are at most 32 outstanding reviews per principal, 256 per brain, 10000
receipts and 16 MiB reserved payload/receipt storage. New requests fail at
capacity; live receipts are not evicted. Terminal receipts survive at least
24 hours. Unknown writes are never replayed, including after pruning. Settings
migration 080 has no dependency on occurrence-ledger migration 079/081+;
migration 094 adds the owner-boundary evidence without changing earlier applied
migrations. The
loader applies each unapplied filename in sorted order on every startup.
## Extraction classifier setting (additive, 0.45.0, #4088)

The governance policy types reachable through ui-server's public signatures
accept optional `taint.classifier` (`"off" | "heuristics"`) and resolve it to
`"off"` by default. The [supported input](../supported-inputs.md#governance-policy)
describes what `heuristics` does. The same-commit API report records this
additive type change. No SDK type, HTTP endpoint, card field or provider
conversation changes: the classifier's card and refusal are existing
permission requests and tool-result text.

## Extraction judge setting (additive, 0.45.0, #4089)

The governance policy types reachable through ui-server's public signatures
accept optional `taint.judge` (`{ mode?: "off" | "jev"; floor?: number }`, a
floor from 0.5 to 1) and resolve it to `{ mode: "off", floor: 0.9 }`. The
internal `ProviderOperation` gains `"extraction_judge"`, the operation each
judge call is recorded under in the turn budgets. The same-commit API report
records these additive type changes. No SDK type, HTTP endpoint, card field or
provider conversation changes: the judge's answers stay host state, and a call
it leaves on the card or refuses uses the existing permission request and
tool-result text.

## Google policy block (additive, 0.45.0, #4204)

The governance policy types reachable through ui-server's public signatures
accept an optional `google` block and resolve it to a complete
`EffectiveGovernancePolicy["google"]`, disabled by default. The
[supported input](../supported-inputs.md#governance-policy) describes its
fields. The same-commit API report records this additive type change. The
schema and the pure decision function that reads the block are internal
(`@schlessera/brain-common/internal/google-operations`); no SDK type, HTTP
endpoint, card field, tool or provider conversation changes.

## Live brain orientation and task status (additive, #3623)

`LiveConversationOpenOptions.orientation?: ConversationOrientation` supplies an
authorized per-epoch snapshot. Its `guidance` entries are
`ConversationGuidance { source, topic, text }`, with topics `preferences`,
`capture_policy`, `purpose` and `conventions`; its `knowledge` entries have
`source`, `text` and topic `identity`, `current_focus` or `domains`.
`unavailable: readonly string[]` names missing/withheld source categories.
Guidance is scoped user instruction; knowledge and history are data, never
execution or permission authority. Absence preserves the prior startup data
shape. First-party adapters bound the whole serialized orientation to 3,200
UTF-8 bytes and subtract its actual bytes from the existing shared
history/resync ceilings. Source/selection bounds and omissions are specified
in [the guidance reference](../live-conversation-guidance.md).

`AgentBackend.conversationGuidance?: readonly ConversationGuidance[]` exposes
only selected configured conversation/capture guidance. Both first-party
factories derive it from their existing `systemPromptAppend` option with the
same section selector; their full append is never exported to voice. Older
and third-party backends may omit it, yielding explicit missing context.
This is an additive input to the existing two-backend/two-engine seams, not
a new context-provider extension point. API reports include the reachable
types. The common interaction brief also appears in the default typed append;
configured overrides retain their existing replacement semantics.

`LiveConversationSession.reportWorkStatus?(ref: ConversationTaskRef, status:
{ state: "queued" | "running"; intent: string }): void` is optional ordered
progress feedback. `ConversationTaskRef` contains `conversationId`, `epoch`,
`taskId`, `requestId` and `nativeHandle`. A first-party session requires its
exact current contextual binding, rejects backward progress and suppresses
duplicate state. Status does not consume the handle, settle the request, grant
permission or acknowledge a result. A missing method preserves older provider
behavior; the host never fabricates provider acceptance feedback for it.
The host calls queued only after initial task persistence and running only
after host turn admission starts (before governance/backend entry may finish);
stale, withdrawn, ended or unauthorized tasks receive
neither. Status-send failure ends the epoch without retry/replay. This API
does not report provider acceptance or audible output.

Gemini uses continuing function responses with the exact call id, queued
`WHEN_IDLE` and running `SILENT`. GPT uses commentary/thinking appends with the
exact `delegation_id`, at most 500 serialized UTF-8 content bytes. These minimal
model-needed facts are appended once; UI receipts and internal accounting stay
host-side. Progress append acknowledgements cannot settle the existing result
acknowledgement promise. Reviewed-only tasks keep their existing admission and
result behavior. The [wire/disclosure amendment](wire.md#live-orientation-disclosure-and-progress-additive-3623)
adds no frame, revision or client permission grant.

## Live-conversation personas (additive, 0.45.0, #3617)

`LiveConversationProvider` (`@schlessera/brain-ui-sdk/server`) gains three
optional fields, all present or all absent: `voices: readonly
ConversationVoice[]` (one to 128 unique `{ id, label }`), `defaultVoice` (one
of them) and `personaInstructionBytes` (1 to 6,000). `assertLiveConversationProvider`
refuses a partial or inconsistent set. A provider without them supports only
Standard, and the host refuses any other persona for it.

`LiveConversationOpenOptions.persona?: ConversationPersona` (`{ voice?: string;
instructions: string }`) is the persona the host froze at Start. Absent means
Standard and must reproduce the provider's behaviour before personas exactly.
`voice` is one of the provider's `voices`; absent means `defaultVoice`.
`instructions` is normalized plain text (line endings to LF, trimmed) within
`personaInstructionBytes`. A provider frames it after its own fixed rules and
never lets it reach tool declarations, permissions or history; the first-party
adapters refuse an unoffered voice or an over-cap text rather than substitute
or truncate. This adds fields to the existing live-conversation seam; it is not
a new extension point.

`@schlessera/brain-ui-sdk/protocol` exports `ConversationVoice`,
`ConversationPersonaRef`, `LivePersona`, `LivePersonaSummary`,
`LivePersonaInvalidReason`, `LivePersonaListResponse`,
`LivePersonaCreateRequest`, `LivePersonaUpdateRequest`,
`LivePersonaProviderStatus`, `LivePersonaStatus`, `VoiceSettingsResponse`,
`VoiceSettingsUpdateRequest`, `ServerLivePersona`, `STANDARD_PERSONA_ID`,
`STANDARD_PERSONA_REVISION` and `LIVE_PERSONA_LIMITS`; the schemas entry point
exports their zod schemas. In `@schlessera/brain-ui-react`, the conversation
client's state gains `livePersona: LivePersonaStatus | null` and its Start
echoes `livePersona.personaRef`; Settings › Voice gains the Persona group.

## Observed live content map (additive, 0.45.0, #3630)

`ConversationOrientation.knowledge[].topic` gains `content_map`. It carries
source-labeled **OBSERVED partial** directory-index purpose/summary leads as
data, never effective runtime taxonomy, user instruction or authority. All
existing topics and optional opening semantics remain. First-party startup
enumerates/reads a bounded root/top-level sample under the same held root as
provider policy; invalid/restrictive policy, detected root substitution or
authorization loss withholds new repository knowledge. TypeScript config is
never executed and does not disable the observed map. Unsupported anchored
enumeration is an explicit gap. The map precedes supplemental knowledge;
whole selected guidance still wins aggregate pressure. The 3,200-byte
orientation and shared total startup ceilings remain unchanged. Exact source,
count, byte and omission limits are in
[the guidance reference](../live-conversation-guidance.md). Both profiles
[disclose the additional data](wire.md#observed-content-map-disclosure-additive-3630)
before Start; this adds no execution seam or startup host task. This is an
additive minor SDK change, without a model-obedience or acoustic guarantee.


## Live safety admission (additive host input, #3602)

`BackendBridge` accepts an optional internal `admissionSafety` host callback with
synchronous `read()` and invalidation subscription. Its snapshot binds decimal
`evidenceRevision`, `trustRevision`, `authorityEpoch`, the host's turn/session
scope, frozen ordinary `policyHash`, effective restriction, recorder health and
current authority. `PermissionRequest.admissionSnapshot` is host-only metadata;
it is never a wire field, worker initialization input or provider content.
The shared `requestToolPermission` snapshots and rechecks the live input after
approval waits. The host's `requestPermission` boundary also owns its initial
snapshot and final revalidation for direct application, policy, compute and
actor callers; caller metadata cannot opt out. Claimed answers remain under
coordinator ownership through grant storage and may expire during that wait.
On initial session naming, the host waits for its catalog/governance identity
binding before taking the first card snapshot. This wait is bounded and
cancellable; health and authority are checked again afterward. A healthy
first card therefore survives its own binding, while later changes still
withdraw stale authority.
Admission evidence revisions are monotonic within the host's canonical safety
scope, independently of the brain-wide history/review cursor. Unrelated sessions
do not withdraw a pending approval. Own immutable lifecycle appends, canonical
history adoption, locally pending input and shared recorder loss still invalidate
it, including changes that leave the unresolved aggregate or global cursor
unchanged. Projection, membership and latest scoped sequence are read from one
SQLite snapshot; revision exhaustion refuses admission. Pending-input reads and
capacity checks include retained provisional aliases before their SQL reservation
commits. HTTP/WS history cursors and review request revisions remain brain-wide.
First-party backend gates additionally revalidate in their final dispatch
continuations after locks, index barriers and occurrence writes. Every Claude
pre-tool hook fences its own final asynchronous wait, including parallel
rewrites and native file observations.
Host publication also checks qualified recording after its own lock/hold waits.
Application, image-mask, inbox and compute effects share that final host health
predicate; policy publication checks health independently of its own journal
observation, and share completion retains it through its final submission.
Recorder health remains separate from principal lifetime and does not rotate
the authority epoch or reload ordinary policy. Completed per-use approvals
retain their existing scope; pending input or recording loss cannot authorize
a new irreversible publication.
Inference and provider relays wait for their turn proxy's already submitted
egress records before taking a fresh admission snapshot. This cancellable
settlement prevents a completed connection's pending exposure commit from
spuriously refusing the next model request. It excludes no occurrence and
grants no authority: independent pending input, recorder loss and revoked
authority still refuse, with final dispatch checks after later waits.
Absent input retains the existing taint callback fallback and grants no new
capability. The live trust input is revision/notification only; matching and
publication have separate implementations. See the [effective admission
contract](http.md#governance-events-additive-1651) and
[the ruling](../decisions/session-safety-reviews.md).

Pi's internal worker pipe also has an `admission` request for the exact
host-held permission input. The worker sends it after RTK and lock waits,
immediately before spawning bash. It consumes the host's one-use admission
ticket and cannot approve, widen or replay a call. In-process bash uses the
same revalidation at that point. The internal `commitToolAdmission` bridge
callback transports that check; it carries no provider-facing data or new
public tool. Lock and native observation RPCs also recheck current host safety.

## Session safety read DTOs (additive, #3604)

The generated React store declarations retain the named `SafetyState` type
used by the existing store factory and service types.

`@schlessera/brain-ui-sdk/protocol` adds `SafetySessionKey`, `SafetyTarget`,
`SafetyIdentity`, `SafetyHistoryProjection`, `SafetyRecord`, `SafetyPage`,
`SafetyUpdate`, `SafetyUnavailable`, `SafetyCapabilities`, the three client
read/subscribe/unsubscribe frame types and three server read/update/unavailable
frame types. `SESSION_SAFETY_CAPABILITY` names `sessionSafetyHistory`;
`SAFETY_READ_CAPABILITIES` describes only the qualified read transport, with all
mutation flags false. `ServerHello.safetyCapabilities` is optional. Runtime
`safeParse` schemas are exported from `/schemas`: `safetySessionKeySchema`,
`safetyPageSchema`, `safetyUpdateSchema` and `safetyCapabilitiesSchema`. Normal
client/server frame parsers validate the additive frames. They are concrete
wire DTOs, not a new extension seam. Bounds and recovery semantics are in
[the wire contract](wire.md#session-safety-history-additive-3604).

## Individual owner safety review DTOs (additive, #3603)

`@schlessera/brain-ui-sdk/protocol` adds `SafetyReviewBody`,
`SafetyReviewReceipt` and `SafetyReviewResponse`. `/schemas` adds
`safetyProjectionSchema`, `safetyReviewBodySchema`, `safetyReviewReceiptSchema`
and `safetyReviewResponseSchema`. These strict, bounded DTOs describe the
[two-phase HTTP API](../http-api.md#individual-safety-review); they expose no
model tool or publication seam. Historical receipt projections and fresh
`currentProjection` are distinct. `SafetyCapabilities.review` is boolean and
its read-only reason additionally accepts `owner_required` or null; optional
literal review lifetime/body bounds describe a supporting host. Absent or
unsupported capability remains unavailable and grants no mutation authority.

## Chat safety review controls (additive, #3605)

`createBrainApi` adds `safetyPrepare(body, signal)` and
`safetyCommit(requestId, body, signal)` for the existing two-phase owner HTTP
review. Both parse the bounded SDK response, including refusal receipts.
There is no retry queue or persisted mutation authority. A lost commit response
remains unknown until a new read; reconnect and reload never send a verdict.

The React transcript renders host-owned sidecars independently of chat message
objects. Since D59 (#5092) the chat's policy state is a disc at the top-left of
the transcript, and every review happens in the one chat policy panel it opens.
An explicit turn/tool correlation places a 44px safety mark on that entry and
on its collapsed run; tapping it opens the panel at that entry's inputs.
Uncorrelated input is listed in the panel. The panel exposes source,
observation time, provenance, finalization and individual human verdicts. The
default review accepts only that input; an accepted input reads **Accepted by
you**, never objective verification or removal of provider context, and the
wire verdict stays `safe`. Receipt projections never replace newer live
evidence; only complete, zero-unresolved, healthy coverage shows **Normal
policy**. Auth loss, selection changes
and retirement discard pending authority. Any retained detail during a same-chat
refresh is read-only until the new snapshot completes.


Transport loss retains already read evidence as **last read**, with review
capability, pending request authority and normal-policy claims removed. The
disc and the entry marks keep their geometry while the same owner obtains
a fresh snapshot. This display cache is partitioned by the host's opaque
principal key, active session and auth epoch; a missing principal key creates
a new partition at every hello. It grants no authority. New principals, auth
loss, explicit unavailable/retired reads and deletion purge retained details.
Late updates from a disconnected socket cannot loosen the retained facts, and
recovery never resumes a prepared decision.

## Native recovery quarantine status (#3816)

`NativeManagerReady` gains optional `recovery` with `quarantinedIntents`,
`stagingChargedBytes` (null when no safe stage bound is known) and
`diagnosticsPath`. It is present when historical native
intents cannot be read. Those identities remain fenced; staging capacity and
unknown checkpoint dependencies remain charged. The manager serves readiness
and unrelated checkpoint operations. A recovery page containing a quarantined
identity refuses explicitly rather than reporting an incomplete inventory as
complete. Causes remain in the host-private diagnostics directory. Authenticated
`GET /api/status` exposes the boot report as optional `nativeRecovery`, also
added to `SystemStatus`. A null staging charge makes `healthy` false and new
staging returns a recovery refusal, not a retryable capacity error. A confirmed
absent stage directory or invalid UUID charges zero; a surviving stage retains
its independently persisted historical tmpfs cap. Public `/api/health` remains
unchanged.

## Journal cleanup diagnostics (additive, #3815)

The journal host's additive `cleanupStatus()` method (#3815) returns
`{ retained: { pending, failed, retainedBytes }, lastFailure }`, the same
current accounting and historical diagnostic record exposed as
[`journalCleanup` on authenticated status](http.md#checkpoint-cleanup-diagnostics-additive-3815).


### Unresolved recovery summaries (#3826)

`NativeManagerReady.recovery` and `SystemStatus.nativeRecovery` add optional
`stagingRefusal`, a recovery explanation when quarantine prevents admission of
the configured allowance. The manager tests each stage's actual allowance
before classifying its refusal. `JournalRecoveryStatus` and optional
`SystemStatus.journalRecovery` expose the count and first cause of unresolved
reservations after startup or the latest idle-maintenance recovery. Temporary
reservations carry `hash: ""` because they have no content identity. Idle
maintenance refreshes both the summary and its contribution to `healthy`
without a restart. The journal host adds `recoveryStatus()` returning that
latest summary. Fields and recovery semantics are in the
[HTTP contract](http.md#staging-refusal-and-unresolved-journal-recovery-additive-3826).

## GitHub tools system brief (additive, 0.45.0, #3799)

`buildSystemPromptAppend` in `@schlessera/brain-ui-sdk/server` accepts
optional `githubTools`, of the type `GithubToolsBrief`
(`{ read, search, create, comment }`, the visible tool names) that its
signature reaches.
With it, the brief gains one fixed bullet that sends GitHub through those
tools; without it, the output is unchanged. Both first-party backends pass it
for every interactive session, so a new session's retained append contains
the bullet. A session retained earlier keeps its append byte for byte. The
same-commit API report records the additive types. See
[the MCP component](mcp.md#raw-connections-to-githubs-api-0450-3799).


### Historical origin admission evidence (#3609)

Safety occurrence DTOs add optional `admission` with `trusted`, `policyHash`
and `trustRevision`; a true decision also carries `ruleId` and
`collectionRevision`. A trusted admission requires the proxy detector and verified
HTTP-origin or tunnel provenance; both revisions are bounded unsigned 64-bit
decimal strings. Recorder ingestion, projection and history share this schema.
It is host-owned historical evidence, never client
permission or a human verdict. Older payloads without it retain conservative
interpretation. The aggregate excludes trusted admissions from unresolved
counts while keeping unrelated occurrences, coverage gaps and recording failures
restrictive. Pruning preserves these minimal admission facts and their verified provenance. The UI names
historical source trust separately and offers no safe-verdict action for it.
Provider history remains byte-identical as an earlier prefix.


## Turn egress charge and cancellation

Each cleartext HTTP proxy operation uses its own non-pooled upstream connection, matching its `Connection: close` request header. A closed socket from an earlier operation is never reused, and transport failures do not automatically replay the request. Application-byte accounting and the final admission fence run once per send. CONNECT already owns a distinct upstream socket; inference and provider relays retain their separate Fetch transports.

The concrete turn proxy's `charge(bytes)` returns `{ok:true}` or
`{ok:false,reason:"budget"|"safety_changed"|"policy_denied"|"unavailable"|"cancelled"}`. Callers preserve that
classification. Each terminal decision stores its typed reason before notifying
abort listeners; `failure()` reads that immutable decision without charging or
consulting live state. Callers never call `charge(0)` to classify an operation
that already refused. `prepare()` runs preparation observers without publishing a
dispatch fact. After charging, `dispatch(send)` runs the final typed fence and
calls the synchronous transport handoff. Only after the transport constructor or fetch call returns successfully does
it publish dispatched state and the committed/contacted notification, once.
The final fence returns the recipient authority it used (the exact rule instance,
explicit approval or independent allowance). Only that decision feeds the
dispatch receipt; preparation never supplies recipient evidence.
A refused preparation or fence never grants contacted-host access. A started
send still counts if it later fails. Preparation observers may revoke; fact
observers run after send and cannot erase bytes already handed to transport. A zero-byte terminal decision can complete at the exact byte ceiling while
still revalidating safety. `bytes` must be a nonnegative safe integer; invalid counts
throw RangeError before changing either the turn or connection byte counter.
Only budget refusal is byte exhaustion; authority/source or
approval changes are `safety_changed`, denied recipient/destination policy is
`policy_denied`, unverifiable recording/admission is `unavailable`, and turn or
client cancellation is `cancelled`. Their statuses are 403, 403, 503 and 499
respectively; disconnected transports may have no response status. Inference/provider uploads, headers, streams and managed GitHub
wire metering consume this result. `OriginTrust.refresh(signal?)` cancels a
queued trust-projection-lock acquisition on turn abort; it never releases another holder and never waits for the brain lock.
Turn startup rechecks abort before creating egress resources and normal turn
teardown releases its own governed hold and concurrency slot.

The concrete operation lifecycle is pending → admitted → dispatched → finished
or aborted. Admission after a terminal transition is a no-op. A new dispatch
requires remaining byte capacity, including after approval or DNS waits; the
zero-byte ceiling exception applies only to an already-dispatched stream.
Admission effects already started are joined before terminal observation and
cleanup. Proxy `settled()` joins those effects before the host joins its durable
records. Each operation owns and releases all of its per-connection keys once.

Proxy destination admission and server occurrence provenance use the history
record schema itself: host names fit 253 UTF-8 bytes and ports are integers
from 1 through 65535. Invalid destinations are refused before admission effects
or durable occurrence writes. Relay retries use the same stored-failure
classification as initial admission. All upstream requests use operation
cancellation together with their existing request/deadline signal, and check
cancellation again after observer callbacks immediately before dispatch.

Relay failure classification snapshots the failure site before terminal
cleanup aborts the operation signal. Credential or upstream request failures
return 502, actual cancellation returns 499, and a previously decided policy
or safety refusal retains its typed status. Interrupted streams keep their
already-sent HTTP status and terminate with failed or cancelled evidence.
Caller-signal listeners belong to the operation lifecycle and are released
by every terminal transition, including internal admit/charge/dispatch refusals.

Provider relay cancellation preserves `cancelled` in both the refusal observer
and `error.reason`. Preparation observers run before a final typed send fence;
a synchronous authority or recording change refuses the upstream request.
Files cleanup responses charge their headers against the same turn ceiling as
ordinary provider responses, with a budget refusal if those headers exceed it.

Provider receipt `status` is exclusively the observed upstream HTTP status,
including cancellation and cleanup; it stays 0 until a response arrives.
Local refusal status remains in the caller response. Governed buffered Files
answers and streaming scrubber tails revalidate safety at EOF before exposing
held bytes or registering upload URLs and handles.

Inference and provider relays share response accounting: observed headers debit
before redirect/status handling, every observed chunk debits before response
size checks, and EOF revalidates live admission before completion. Incoming
bytes beyond the remaining turn allowance consume the available allowance and
refuse the excess. A Gemini Files lifecycle response whose body exceeds the
relay's 1 MiB Files response bound while still within the turn byte allowance
is refused with HTTP 502, reason `response_too_large`, and a `failed` attempt
receipt (rather than `upstream_unreachable`). Files cleanup drains through the
same metered reader.

`WebModelEgress.remainingBytes()` and the reader on governed relay `egress`
options are optional additive minor-version fields. Existing operation-only
adapters still compile and run. Without a reader, each relay operation uses a
32 MiB compatibility ceiling (the existing per-request limit) across its
accounted request and response bytes, while the route's own charge/admission
checks still apply. This fallback cannot know or saturate an older adapter's
remaining shared turn allowance; adapters should supply the reader for exact
shared accounting. Host web-model routes require it through an internal type,
and Pi forwards it unchanged. Ungoverned relays without an egress route
retain their existing behavior. Received proxy HTTP/CONNECT bytes and both
relay uploads/responses share the same saturating allowance accounting.

Preparation and exposure notifications are separate: proxy `preparing` and
provider relay `preparing` run before the last send fence; `committed` and
provider `observe({outcome:"dispatched",...})` report an actual transport start.
A provider attempt receipt of any outcome follows only such a start (#4370):
an ordinary relay, Files or Files-cleanup attempt refused at preparation, at
the final charge/egress fence, at `dispatch(send)` or by a synchronous request
constructor throw publishes no `dispatched` and no terminal receipt, so the
host books no usage for it. Its caller refusal and `refused` diagnostic are
unchanged. A started attempt still reports `dispatched` and exactly one
terminal outcome under its `attemptId`, including when the dispatch fails after
its request started and when a host `pendingRecording()` wait rejects after its
response headers or during a body read (503 where no response was sent yet,
terminal `cancelled`, never `failed`). A recording wait that rejects at the final fence,
before the request starts, keeps its earlier answer: 502 with
`upstream_unreachable` to `refused`, and no receipt; the Files cleanup DELETE
keeps its `failed`/`upstream_unreachable` proxy record there. Each post-dispatch recording check and
the header, body or end charge after it run in one synchronous segment, with no
await between them, on the headers, Files answer, empty body and stream
fences. Observers that counted those pre-dispatch `cancelled`
receipts now see none.
Relayed operations expose `prepare()` and `dispatch(send)` in place of this
change's provisional `commit()` method. A pending terminal decision during a
synchronous transport handoff joins its final dispatched fact before audit only
if the handoff returns successfully.
Streaming read results carry a delivery closure that revalidates and enqueues
in one synchronous call. No awaited continuation separates that final check
from chunk delivery or scrubber-tail release.

An upstream HTTP request constructor starts a connection attempt. The proxy
constructs it inside `dispatch(send)` after the final fence, even if the
client's body is still pending. That connection attempt is dispatched and
contacted exposure; later cancellation cannot erase it. Subsequent writes and
end still revalidate through the same send fence.

A synchronous transport-handoff throw is classified by the same caller path
as an asynchronous upstream rejection. A synchronous throw publishes no
dispatched fact or contacted-host grant. Dispatch does not abort or store an
admission refusal before the caller classifies
that transport error. Both answer the caller as failed upstream attempts (502
before response headers). Only the asynchronous rejection, whose request
started, publishes provider receipts: `dispatched`, then `failed` with status 0
when no upstream response was seen. A synchronous constructor throw publishes
none (#4370, above).
The final fence and transport invocation remain synchronous. Proxy HTTP and
CONNECT use their ordinary upstream-failure handler for either failure order.

Received HTTP heads are metered by the shared reader before forwarding filters.
The Node proxy supplies the actual HTTP version/status or request line and every
`rawHeaders` pair, including duplicate and Connection-nominated fields. Fetch
relays supply every unfiltered header pair exposed by Fetch, including repeated
Set-Cookie entries in the installed runtime. Counts cover all exposed name/value
bytes and CRLF framing plus the existing runtime allowance. `http_wire_bound`
is conservative application-level accounting: it does not claim exact TLS,
transport wire bytes, or original header formatting discarded by Fetch. This
clarifies the existing bound; forwarding policy never determines received cost.

Relay request accounting charges the unfiltered worker head before any body read,
forwarding filter or credential injection. The logical request head costs at
least the larger of that received head and the constructed upstream head,
including the framing allowance; upstream growth is charged before dispatch.
The local relay hop does not count the same logical head twice. Generated
cleanup requests have no worker head and charge their constructed upstream head.

The native HTTP proxy also meters every informational response head (including
100 Continue and 103 Early Hints) through the same raw-head meter, before the
final response. A 101 upgrade head is also metered; this HTTP route refuses
protocol switching and closes that socket. An interim refusal cannot be overwritten by a final head that
arrives in the same packet.

A proxy input cannot use source trust until its occurrence write confirms a
durable commit. A false result or failed write refuses that operation with
503 egress_unavailable even if permanent-gap coverage reports recording
available. No trusted source fact or terminal exposure is published for a
missing occurrence. Legacy recorder adapters await their write result; an
otherwise unacknowledged trusted write must be present in the safety ledger.

On a turn whose collection began restricted, the occurrence writer tolerates
a lost occurrence or terminal exposure with `{id:0, recorded:false}`: that
permanent gap already records the loss, and it stays visible (#4351). There
an ordinary untrusted proxy input proceeds under the restricted recipient
policy it already passed, without source trust. A tolerated terminal-exposure
loss stops neither its operation nor the turn. A source-trusted input still
needs its durable occurrence, and any other lost write, including a refused
write such as a full recording queue, a lost connection audit or any loss
outside a permanent gap, keeps its containment. Such a turn raises no
approval card and uses none it holds, because a card's marker cannot see the
losses it tolerates (maintainer ruling on #4351, 2026-11-27). A connection
that would need a Network card, an ordinary destination or a managed GitHub
fetch, or an outward card is refused without one as `egress_connection`
`reason: "recording_gap"`, with a 403 whose refusal `cause` is
`recording_gap`. The proxy reads its `recordingGap()` option whenever a card
would be raised, Network or outward, before invoking that approval callback,
so no host callback can raise or answer a card there. It asks the new
synchronous `outwardCovered()` option first: an outward host that a call in
progress already covers needs no card and still connects. Covered traffic binds
to no card's evidence marker; the proxy asks `outwardCovered()` again before
every send, and a connection that lost its cover is refused, as
`recording_gap` on a gapped turn and otherwise as `safety_changed` so a retry
can ask. Both checks run before any card's evidence marker is read. A
destination that comes to need a Network card before dispatch, such as one
whose standing recipient rule was withdrawn, is refused as `recording_gap`.
The extraction classifier (`taint.classifier: heuristics`) reads the same
predicate: an `ask` verdict raises no card and refuses the call, an answer
that arrives after the gap opened is not used, and an `allow` never counts a
new host as contacted. A call such a card approved stays bound to it: the
proxy's new `hostCard()` option names its hosts, compared in the proxy's
canonical form, and the proxy binds a connection to that card when it is
admitted, for the connection's whole life. Its connections, even to an
already-contacted host and after the call ended, are refused as
`recording_gap` before dispatch once a gap opens. A gap the host cannot read,
or a stored `restricted_begin` other than exactly 0 or 1, is unknown, not a
gap: card paths refuse as `egress_unavailable` (503) without new-turn advice.
Only the writer's exact `{id:0, recorded:false}` acknowledges a tolerated
loss. A positive id is a durable replay and keeps its evidence: never a
tolerated loss, on the hosted writer as on a legacy recorder. One strict
parser reads every reply, at the hosted writer, the legacy recorder adapter,
the audit check and the tool-result collector's terminal record (#5038): a non-negative integer `id` with a boolean `recorded`,
`true`, or, from a legacy recorder only, no reply at all. Any other reply,
bare `false`, `{id:0}` without `recorded`, a non-boolean `recorded` or an
explicit `{error}` reply included, is malformed: a 503 for an occurrence, a
stopped turn for a terminal exposure, with or without a gap. A card pending when the gap appeared,
or answered before it, is never used: its connection, of either kind, is
refused as `recording_gap` before dispatch. Allow-listed and already-contacted
destinations need no card and still connect, and a new turn restores
approvals. An unreadable gap raises no card. A managed GitHub acquisition
refused this way tells its caller about the gap and that a new turn restores
approvals.

Network approval markers exclude only the approved operation’s own occurrence
and, when it creates the turn’s first collection, that same collection-start
metadata. Independent inputs, pending writes, failures, bindings and authority
changes still invalidate the decision. An unknown collection does not become
clean through this exclusion.

An operation-specific recorder failure is 503 egress_unavailable. A different
recorder’s loss changes the safety context and refuses with 403 safety_changed.
When an independent evidence reservation is the only recording block, the
proxy, managed references, inference and paid-provider relays, and Claude and
Pi tool admissions wait up to two seconds and check the settled evidence and
current authority before proceeding. The paid-provider host checks recording
both before and after budget admission. Managed acquisition checks it at entry,
after metadata and Git waits, and before publishing the result. A reservation
still pending at the deadline retains the stale-safety refusal. The internal optional
AdmissionSafetySnapshot.operationRecordingAvailable distinguishes the two;
legacy snapshots without that detail retain conservative unavailable behavior.

Once a successfully dispatched explicit Network approval has become the session
contacted-host grant, later independent input does not revoke that recipient
grant or truncate the approved stream. Pre-dispatch approval freshness, source
rule removal, authority, recorder availability, outward permission and byte
ceilings remain independently fenced. Outward callbacks retain their original
{host, port, method} shape; transport metadata is confined to source/recipient
matching and the corresponding Network-card identity.


## Google write engine contracts (additive, #4211)

The real host runs every Gmail write through these contracts over the MCP
write tools: `gmail.modify` and `gmail.draft.save` (#4213), `gmail.draft.send`
and `gmail.trash` (#4214).

`@schlessera/brain-ui-sdk/tool-contracts` exports `GoogleMailApproval`,
`GoogleApprovalMessage`, `GOOGLE_MAIL_APPROVAL_SCHEMA` and
`GOOGLE_APPROVAL_MESSAGE_SCHEMA`. The strict operation-specific cards reuse
parsed Gmail fields and require complete bounded outbound text; see
[Google mail approval](wire.md#google-mail-approval-additive-4211).
`/server` exports `GooglePermissionRequest` and extends `PermissionRequest`
and denial activity with kind `google`; `PermissionDecision` allows
`forSession?: boolean`. `/protocol` adds the same client answer and request
kind, plus `JournalGoogleAction`, the optional journal `googleActions` and
truncation flag, and `google_write` with irreversible metadata in
`JournalOutwardAction`. `/schemas` validates Google card inputs and session
answers. No new extension interface is introduced. The concrete Google state
procedures remain internal to ui-server; standing-grant behavior is #4212.

`GOOGLE_WRITE_SUCCESS_SCHEMA` and `GoogleWriteSuccess` add the strict write
success union to the Google tool contracts. `GoogleToolResult` and each write
entry in `GOOGLE_RESULT_SCHEMAS` accept its matching success receipt as defined
in [write results](wire.md#google-write-results-and-admission-additive-4211).
The prepared-write test factories are not public exports or configuration.
`GOOGLE_APPROVAL_CARD_BYTES` (256,000) is the most UTF-8 bytes a mail
approval card's JSON may take; the host refuses a larger card before showing
it, so replication never shrinks an approval.

## Google standing stores (additive, #4212)

The internal common subpath `@schlessera/brain-common/internal/google-ledger`
exports `openGoogleLedger`, `googleBrainId`, `googleLedgerPath`, `GoogleLedger`, `GoogleApproval` and
`GoogleApprovalScope`. The concrete ledger lists, remembers and revokes
principal/brain/account/operation/entity approvals. It is private host state,
not an extension seam or brain index. Credential account resolution reads the
verified token identity; it never consults an alias or enters model output.

UI-server's internal allowance writer uses migration 111's session-owned
rows; migration 112 adds authority/policy invalidation triggers and migration
113 clears grants on durable normal transitions. Reservations are serialized
through the SQLite writer. Google cards retain their shapes; result receipts
add only the optional standing-choice notice. Standing offers and admission variants now have
runtime behavior described in [the wire contract](wire.md#google-standing-admission-additive-4212).


The Google ledger opener returns a handle that reopens and validates the private
file per operation. Missing-file reads are empty; only a grant creates it.
Schema version 1 is checked before accessing authority. `googleBrainId` hashes
the canonical brain root for consistent host/CLI scope; `googleLedgerPath`
validates an absolute ledger location outside that root. Additive write receipts
may contain `standingChoice: "not_kept"` when the exact approved call ran but
its standing grant failed to persist.


## Reversible Gmail implementation (additive, #4213)

The MCP port will implement `gmail.modify` through one `update_message_labels`
call per message and `gmail.draft.save` through `create_draft` / `update_draft`.
Existing success schemas, inverse storage and draft fingerprints are retained.
Preparation must include Google's appended reply quote and preserve partial
modify inverses. There is no registered production write factory yet.

`GoogleLedger` additively provides `prepareStandalone`,
`recordStandaloneChange`, `settleStandalone` and `settleInterruptedStandalone`
for body-free standalone inverses (a modify records each changed message
before its next call, #5520). The session store also
records snapshots for approved irreversible draft updates in the same
transaction as their outward-action decision; these do not become reversible
journal receipts. Draft provenance is scoped to session, principal, brain and
real account, and missing, expired or unknown records cannot admit an update
without its card. These are internal concrete facilities, not extension seams.


## Irreversible Gmail receipts (#4214)

`GoogleErrorCode` and `GOOGLE_ERROR_CODES` add `already_sent`. The send
result is `{ draft_id, message_id, thread_id }`: the draft stays in Drafts, so
it has no cleanup field. The send approval payload is `draft_id`, `thread_id`
(the `replyThreadId` sent), `message` (exactly the `send_message` fields,
plain addresses, From the connected account, no Reply-To or threading
header), `include_signature: false` and optional display-only
`recipient_matches` (`{ field, address, entry }[]`); it has no `send_as` or
`account_alias`. A trash refusal may add `partial`, as a modify's does.
`GMAIL_DRAFT_ACTIONS` and the draft tool's `action` drop `delete`, and the
catalog and policy operations drop `gmail.draft.delete`, with its card and
receipt variants (see [the wire contract](wire.md#irreversible-gmail-writes-4214)).
`@schlessera/brain-common/internal/google-mcp` adds `prepareGmailSend` and
`prepareGmailTrash`; `@schlessera/brain-common/internal/google-operations`
adds `MCP_NOT_DISPATCHED`, the send-digest cause that releases a reservation
when the MCP transport proves Google ran nothing. Internal ledger methods
reserve and confirm account-scoped send digests.

## Collected search output status (additive, 0.45.0, #4275)

`BackendBridge.inputSafety.result` in `@schlessera/brain-ui-sdk/server`
accepts an optional sixth argument, `outputStatus`, after the existing
`segments` argument. The exported `InputSafetyOutputStatus` type has readonly required `complete: boolean`
and optional `exitCode: number`, `stderr: boolean`, `truncated: boolean`.
`stderr` records presence, never the error bytes. This is host-only evidence,
not a provider-facing tool definition or a permission grant.

Omission grants no success or empty-search exemption: Pi grep without explicit
process status retains unknown evidence. Other observations preserve their
existing behavior or become stricter. `complete: false`, a
failed search exit, stderr or truncation retains an unknown search remainder
alongside every identifiable source. It is independent of the existing
`finalized` exposure argument; incomplete evidence cannot prove a managed
reference read. Pi carries the original tool status through its result hook
and worker RPC. Exit 1 with empty stdout and no stderr is its only empty
sentinel; exit 0 requires matches. The shipped tool records zero stdout bytes
in host-only observation metadata; matching sentinel text is never that proof.
Missing search status or zero-byte proof is restrictive.
Every wrapper forwards the complete typed callback tuple. Extraction also
withholds its relaxation when result evidence is incomplete. Status identity
uses canonical key order, and host frames have an independent byte bound;
clipping that frame retains unknown instead of overflowing collection.
Pi keeps NUL filename framing in host-only result details; provider text retains
the advertised `path:line:content` format, with the existing trim-then-clip
pipeline. Hidden frame separators do not consume the delivered text budget;
an inconsistent frame cannot replace the paths in delivered text. Display-only
result frames cannot establish the verified empty-search exemption.
Neither metadata nor completeness is
encoded by changing result text, and
neither changes prior provider history. The same-commit API report records
the additive argument.

## Causal tool admission view (additive, 0.45.0, #4271)

`BackendBridge.inputSafety` accepts an optional `forAdmission` callback of
exported type `InputSafetyAdmissionView` in `@schlessera/brain-ui-sdk/server`.
It takes the exact tool-use ID, tool name and root admission safety facade,
and returns a host-owned live facade. Backends cache that exact facade through
approval, input collection, rewrite and lock waits, then compare evidence and
trust revisions again in the final dispatch continuation. Under the 2026-11-26
maintainer ruling on #4271, an explicit card may survive the exact independent
sibling occurrences whose recording the host awaited and verified as committed.
The final check still applies settled recording, authority, trust and recipient
policy. Pending evidence at the existing deadline refuses; other independent
revisions invalidate the card. This host-only settlement proof never enters
provider history or grants a standing rule an own-input exemption.

The host excludes only the exact logical call's immutable input occurrences
and the pending reservations for those same input occurrences. This includes
parallel hooks reading the shared view during input collection. Independent
occurrences, reservations, results, decisions, collection/binding changes, lost
evidence, trust revisions and authority changes remain visible. Reused, completed, refused or ambiguous identities cannot acquire an
exclusion. The view derives restriction, pending state and revision after excluding that
exact input; the ordinary chat projection still records and restricts it.
The exclusion is usable at dispatch only to retain an exact owner-approved
per-use outward card. Standing `outward.allow` authority always checks the full
root safety state, including the current call's own tainting input; it cannot
borrow this exclusion. This is neither permission nor an outward-authority exemption.
Without the callback the backend uses the unfiltered root facade, preserving
strict revision checks and granting no exclusion. Provider tool definitions,
prompts and earlier conversation bytes are unchanged. The same-commit API
report records the additive callback type.


The optional `inputSafety.allowed(toolUseId, validate?)` argument uses exported
`InputSafetyAdmissionCheck`, a synchronous host-only refusal check returning a
reason or null. The collector invokes it inside the serialized allowance step,
before marking a call allowed. A refusal leaves a unique never-dispatched call
eligible for discharge instead of inventing a missing result. Omission preserves
the existing allowance behavior. Backends also check before entering that step.
Bash on Pi records allowance at its final execution admission after rewrites and
locks; an earlier permission ticket alone is not evidence that Bash ran.


`inputSafety.prepareDispatch(toolUseId)` is an additive optional asynchronous
preparation method returning exported `InputSafetyDispatchTicket`. Preparation
waits for admission recording but does not record dispatch. The backend checks
all evidence, trust and cancellation state after that await, then invokes the
host-owned ticket's synchronous `commit(validate?)` immediately before exposing
allowance or spawning. No await follows commit on that dispatching path.
Each ticket captures its immutable input generation synchronously when
`prepareDispatch()` is invoked, before serialized preparation runs. Every later `begin()`
invalidates it, even when its input bytes repeat; a queued begin invalidates
the previous preparation before it can commit. Commit is single-use, rechecks
the current operation and turn, and runs the
optional final validator before marking dispatch. A repeat, cancelled, refused
or stale commit refuses. `refused()` invalidates outstanding tickets
synchronously, before its queued durable discharge settles. Host-routed calls may prepare before backend-local input collection because
the host owns that later boundary. Their tickets still bind the captured
operation absence and synchronous refusal state; a begin before commit
invalidates the earlier preparation. A ticket itself grants no authority. `cancel()` closes an unused ticket and settles the
backend refusal; a unique never-dispatched call discharges without a false
missing-result gap. Cancel after successful dispatch does not erase its result
obligation. Tickets stay on the host and never enter worker RPC or provider
history.

Compatibility: `allowed()` retains its existing conservative dispatch meaning
for old backends. Updated backends prefer `prepareDispatch`; a genuinely old
host without it uses `allowed()` plus a final backend check. If that old host
records allowance before a late refusal, it may conservatively retain a gap;
no compatibility fallback permits a stale dispatch or clears possible exposure.

`inputSafety.trackHook(toolUseId)` is an additive optional `@internal` callback
on `BackendBridge` (`packages/ui-sdk/src/server/backend.ts`) that returns a
synchronous release callback. Backends invoke it on admission-hook entry and
release it in `finally`, so turn teardown (`safetyEnd`) synchronizes explicitly
with in-flight admission hooks rather than guessing with an elapsed wall-clock
interval (#4514, #4940). If the teardown synchronization watchdog trips or
tracking capacity overflows, partial-write non-delivery settlement fails closed
and leaves the occurrence unresolved. Omitting `trackHook` preserves existing
conservative behavior. Provider tool definitions, prompts and earlier
conversation bytes are unchanged.

<a id="final-tool-dispatch-admission-helper-additive-0450-4767"></a>

## Final tool-dispatch admission helper (additive, 0.45.0, #4767)

`@schlessera/brain-ui-sdk/server` exports `admitToolDispatch(admission)` and
`ToolDispatchAdmission`, `@experimental` backend toolkit until 1.0. It performs
the sequence above for one call: wait for the call site's pending safety
recordings, run its synchronous validator, take a `prepareDispatch` ticket (on
a host without it, `allowed(toolUseId, validate)`), wait again, validate again,
`commit(validate)`, then run the optional synchronous `expose` callback with no
await after the commit. `dispatchesNow: false` skips the ticket and `allowed`
for a call that dispatches at a later admission step (Pi `bash`). A refusal
reason is thrown as an `Error`; any throw before `expose` cancels the ticket
and propagates, and recording the refusal stays with the caller. A throw from
`expose` propagates and leaves the committed ticket alone. The helper is the
first supported consumer of the `@internal` `inputSafety` members
`prepareDispatch` and `allowed`; their tags and the bridge contract are
unchanged. Both first-party backends call it at every final admission; the Pi
in-process gate and the Claude `canUseTool` callback now also wait for pending
recordings before the first validation. Provider requests are unchanged.

<a id="content-text-helpers-additive-0450-4720"></a>

## Content text helpers (additive, 0.45.0, #4720)

`@schlessera/brain-ui-sdk/server` exports `textParts(content): string[]` and
`textOfParts(content, separator): string`, `@experimental` backend toolkit
until 1.0. A part counts when its `type` is `"text"` and its `text` is a
string; anything else, including a non-array `content`, yields no parts.
Both first-party backends read content arrays through them, each site passing
the separator it used before. The one visible change: the Claude backend's
session history joins a replayed tool result's text blocks with `"\n"`, as
its live stream always did, where it joined them with `""`. Stored
transcripts are not rewritten, no wire type changes, and the sites that compare
text with the prompt as sent keep their separator, so provider requests are
unchanged.

<a id="turn-rule-helpers-additive-0450-4721"></a>

## Turn rule helpers (additive, 0.45.0, #4721)

`@schlessera/brain-ui-sdk/server` exports, `@experimental` backend toolkit
until 1.0:

- `isSessionUuid(id): boolean`, the anchored, case-insensitive UUID test both
  backends apply to a session id. The Claude `isSessionId` and Pi
  `isPiSessionId` names remain as aliases of it, and Pi's `savePiSession` and
  `appendPiSession` now refuse an id it rejects (they accepted any 36
  characters of `[a-f0-9-]`; their callers pass server-minted UUIDs).
- `autonomousYieldLatch({ onYield, aborted, emit, abort })`, returning the
  `onYield` wrapper both
  backends hand their runtimes: the first yield of a live turn calls
  `onYield`, emits an `AUTONOMOUS_YIELD_FAILED` error frame when it throws,
  then calls the runtime's own `abort`; later yields and a yield after
  `aborted()` do nothing.
- `usageTokenCount(value): number | null`, the token check of the
  `first_request_cache` activity event: a non-negative safe integer, or `null`.

Wire frames, activity events and provider requests are unchanged.

<a id="catalog-submitted-writes-additive-0450-3763"></a>

## Catalog submitted writes (additive, 0.45.0, #3763)

`SessionCatalog` gains optional `submitted(): Promise<void>`. It settles once
every catalog write submitted before the call has settled, whatever order they
settle in. That includes the governance events and bindings the catalog
records, a chat retirement from the moment it is requested, and the failure
write a synchronously refused governance event starts (#5115). It never
follows a write submitted after the call, while `settled()` keeps following
later writes until the catalog is quiet. Settled means committed, failed or not
recorded: a rejected insert or a governance recorder that answers
`{ id: 0, recorded: false }` settles with no row to read, so a reader still
checks what it reads.

The host captures `submitted()` when a turn announces its session. That turn's
binding wait (its approvals, host relays and the worker's own proxied
connections) therefore does not wait for catalog writes submitted after the
announcement. Two cases still delay it, up to the admission bound, after which
the connection is refused:
- An earlier write that stalls on the shared writer.
- A taint event submitted before the announcement. It writes in two steps, a
  reservation and then a commit, and the commit is queued only when the
  reservation returns, so a write queued after the announcement can run
  between the two steps.

A catalog without `submitted()` falls back to `settled()`, which waits for
every write, later ones included. A catalog with neither gives the host
nothing to wait on. On a host that records safety, a connection is then
admitted only once its turn's binding has committed, and refused as
`session_binding_unavailable` until then. No route, wire frame or other export
changes; `api-report/` records the added member.

<a id="chat-policy-disc-and-panel-additive-0450-5094"></a>

## Chat policy disc and panel (additive, 0.45.0, #5094)

`@schlessera/brain-ui-kit` exports the presentational pieces of the chat
policy indicator ([D59](../decisions/design-kit/components-and-interactions.md#2026-11-29--d59-the-chat-policy-disc-and-panel-5092)):

- `ChatPolicyState` (`normal`, `review`, `recording`, `restricted`,
  `unknown`), `CHAT_POLICY_GLYPH`, and `chatPolicyTitle(state, { count?,
  strict? })` and `chatPolicyName(...)`, the state words and the disc's
  accessible name ("Chat policy: restricted for this chat, 2 inputs to
  review").
- `PolicyDisc` (`PolicyDiscProps`: `state`, `count?`, `strict?`, `expanded`,
  `controls?`, `onClick`, `style?`), forwarding its button ref.
- `ChatPolicyPanel` (`ChatPolicyPanelProps`): `open`, `phone` (a bottom sheet
  below 480px, otherwise a popover anchored to `anchor`), `state`, `count?`,
  `strict?`, `title?`, `reason?`, the slots `effects?`, `review?`,
  `accepted?`, `chat?` and `footer?`, `headingRef?`, `initialFocus?`,
  `returnFocus?` (read on close; `null` leaves focus to the consumer) and
  `onClose(reason)`. Escape and an outside press request close. Focus that
  was in the panel, or on nothing, returns to `anchor` unless `returnFocus`
  says otherwise; focus the user moved to another control stays there.
- `ChatProfileGroup` (`ChatProfileGroupProps`: `chat`) and
  `ChatProfileFacts`, the This chat radio group and Limits disclosure that
  `ModelPicker` draws for `chat`. `ModelPickerProps.chat?` is now typed as
  `ChatProfileFacts`, the same shape, and its DOM is unchanged.

`DiscButtonProps` gains optional `tone: "amber"`, `anchor: "start"`, `badge?`,
`pip?`, `ring?` (`pending` or `dashed`), `expanded?`, `controls?` and
`buttonRef?` (the button element). `DiscButton` stays a function component. Omitting them draws the existing discs
unchanged. `IconName` gains `policy-recording` and `policy-restricted`.
