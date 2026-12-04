# Decision — Google Workspace through governed host tools

**Decided 2026-11-17 by the maintainer on [#4201](https://github.com/schlessera/brain-kit/issues/4201)**,
after three review rounds of the plan in
[`docs/plans/google-workspace.md`](../plans/google-workspace.md). Binds the
Gmail epic (#4201), the Calendar epic (#4220) and later Contacts and Tasks work.
This is the record the build is held to. The maintainer amended it on
2026-11-28 (the transport, ruling 2), 2026-11-30 (Google data, ruling 7) and
2026-12-02 (Google's read approvals, ruling 8, and the same day its session
grant and the card's choice labels).

## The shape

Gmail and Google Calendar reach a hosted turn only through a fixed set of host
tools, modelled on the [host GitHub tools](governed-writable-workers.md#outward-actions-g5)
(#3791) and the [Apify front doors](apify-capability.md#front-doors-and-memberships-3162).
Operations, schemas, the effect classifier and the decision function live once
in `@schlessera/brain-common`; the UI server owns the credential, the principal
check, the approval exchange and durable recording, and calls Google's Gmail and
Calendar MCP servers itself (ruling 2). The worker never holds a Google
credential, the token file or its key.

Every call carries an **effect class**, computed by the host per call from the
validated input and facts it reads itself, escalating only:

- `read`: changes nothing at Google;
- `reversible`: changes only the owner's own account, is invisible to anyone
  else, and has a recorded inverse brain-kit can execute;
- `irreversible`: visible to someone else, destroys what brain-kit cannot
  restore, or anything the classifier does not recognise.

Policy acts on the class, per operation and per entity, from a top-level
`google` block in `context/policies/governance.md`. Reversibility decides what
may be admitted without a card and what the journal can undo; it never grants
authority by itself ([voice-permission.md](voice-permission.md)).

## Rulings

1. **Taint.** A read whose result is composed only of host-validated structured
   values does not taint: Google-minted Gmail ids, label ids and names,
   host-minted handles for calendar objects and page cursors, RFC 3339
   timestamps, non-negative integers, size buckets, booleans, closed enums and
   free/busy intervals. A value that fails its validator is dropped. Email
   addresses, calendar ids and event ids are never structured: an address's
   local part is attacker-chosen, a calendar id is an address, and an inviter can
   choose an event id. Every other result taints the session as `google_result`
   before it returns. A structured read records no safety occurrence; its
   collector obligation is discharged with nothing to record. In a tainted
   session every Google write asks, and policy `allow` and remembered approvals
   do not apply, unless the owner grants a **session allowance** on a reversible
   card: "allow this operation on this entity for the rest of this session".
   An allowance lasts at most 24 hours and never past the host process that
   granted it, admits at most 100 items in all, is void on a policy-hash change,
   on loss of the principal's authority or when the session returns to normal
   policy, and never transfers on handoff, fork or import.

   This amends **G5**: an own-account reversible Google write with a recorded
   inverse is not an outward action, and may run without a card under policy
   `allow` or a remembered approval in an untainted session, or under a session
   allowance in a tainted one. Every other Google write stays outward, asks every
   time and is journaled as irreversible. It amends **G6**: a structured Google
   read is not untrusted input. Both amendments are recorded at their sections in
   [governed-writable-workers.md](governed-writable-workers.md).

2. **Transport.** gog (gogcli, MIT) drives every v1 operation, behind an
   unexported operation-level boundary so single operations can move to direct
   REST without touching the governance layer. The host accepts only listed gog
   versions, each with the sha256 of its release binary, starting with 0.48.1.
   The comparison and the triggers for moving an operation are in the plan's §8.
   gog's measured cost was about 2 s per invocation on a development machine.

   > **2026-11-28 — Superseded decision (ruling 2 above).** The maintainer's
   > [transport decision](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7237568741)
   > replaces gog with Google's Workspace MCP servers. The paragraph above, its
   > pin and its measurement describe the 2026-11-17 choice only. The plan's §8
   > it cites is [preserved at a `main` commit](https://github.com/schlessera/brain-kit/blob/a3395c4b264453c8765108082284da486e0119e1/docs/plans/google-workspace.md#8-transport-gog-and-when-to-leave-it);
   > the current §8 describes the replacement, which binds as follows.

   **Ruling 2 as of 2026-11-28:**

   - **Google's Workspace MCP servers.** The UI server calls the Gmail and
     Calendar MCP endpoints itself, `https://gmailmcp.googleapis.com/mcp/v1` and
     `https://calendarmcp.googleapis.com/mcp/v1`, over Streamable HTTP. The
     owner's OAuth client is flagged "Use this client for an AI-powered agent".
     The host owns the OAuth flow and custody of the refresh token. It calls
     only the MCP tools the catalog lists.
   - **Unchanged.** The operation-level transport boundary stays as it is. So do
     effect classes, policy, ruling 1 (taint), the cards, the ledger and the
     journal.
   - **Send.** The Gmail MCP server cannot send raw bytes, and sending a draft
     by id sends whatever the draft holds at send time, not what the card
     showed. So the send card binds the exact explicit input of `send_message`:
     To, Cc, Bcc, Subject, the thread it replies to, and the full text body.
     From is always the account itself, because the tool has no send-as field,
     and Gmail's signature is off. After an unedited allow, the host sends
     exactly that input, never a `draftId`. The digest ledger keeps refusing a
     second send of the same approved input.
   - **Calendar.** The Calendar MCP server has no ACL read, so the host cannot
     verify that a calendar is private. Every calendar write shows a card.
   - **Landing.** The switch lands on the integration branches before the G1a
     landing PR to `main`. Nothing gog-backed lands on `main`.

   Why: Google's [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools)
   says an access tool "must use a Google MCP where the GWS Access Tool is or is
   driven by an AI Agent, an AI Harness or an AI model", with technical
   enforcement from 2027-02-01. gog calls the REST APIs directly, and the host
   drives it from model tool calls. The protocol facts the read-only spike
   (#5122) settled, and their design consequences, are in the plan's §8.

3. **Integration branches.** Each landing increment of these epics is built on
   its own integration branch and lands on `main` as one ordinary PR, as an
   exception to the stack rules ([github.md](../process/github.md#integration-branches)).

4. **Standalone.** The `brain google` CLI offers reads and reversible writes.
   Reversible writes run only under `google.standalone.reversible: allow` where
   the operation's effective mode is also `allow`; a terminal never shows a card,
   so `ask` refuses. Irreversible operations never run standalone. A local agent
   with shell access is inside the standalone boundary, and the CLI says so.

5. **Label names.** Every label name in the account's label list counts as
   structured, capped at 225 characters, with control, bidirectional and
   zero-width characters escaped.

6. **Voice.** Voice never grants. A call that needs a card refuses in voice
   posture before the card is shown, as GitHub writes do. A call that standing
   admission already admits runs in voice, including under a session allowance
   the owner granted on screen.

7. **Google data.** Decided 2026-11-30
   ([rulings](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7271015119)
   on the [data-rules plan](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7270407547)).
   The codes below are that plan's, written "Nov 30 Q12" and so on, because
   the plan's own §14 uses Q codes for different questions.

   **Readings adopted as binding (Nov 30 R0).**

   - **U1. Mail and calendar data are user data:** content, headers, addresses
     and ids. They carry no fixed retention clock. brain-kit processes them only
     for active tasks the owner authorised, stores them only as the API policies
     allow, deletes them on disconnect or revocation, never uses them for
     training, and passes them on only to provide a feature, with the owner's
     consent. Gmail ids and label names are user data, so a Google result of
     either view puts user data into a chat.
   - **U2. Google Technical Information** is what a tool learns about Google's
     service (the tool catalog and its descriptions, behaviour, error, quota and
     failure patterns), plus artefacts it builds automatically from access
     (embeddings, memory indexes, profiles, organisational graphs, findings).
     brain-kit keeps it at most 30 days, uses it only for active tasks, and
     deletes it on disconnect.
   - **U3. The L1–L3 line.**
     - **L1, Google content:** tool results, and verbatim copies of a whole
       message or most of its body, wherever they are stored. Deleted on
       disconnect.
     - **L2, automatically derived:** anything built automatically from mailbox
       access. brain-kit builds none, so nothing is extracted from mail
       automatically.
     - **L3, owner content:** a note for a task the owner directed, holding
       facts, implications, a summary in its own words, short quotes, or a
       source line naming the mail. Kept, with Limited Use applying.
   - **U4. Limited Use reaches derived data.** It limits use: prominent
     user-facing features only, no ads, no training beyond the owner's personal
     model, no transfer except to provide a feature with consent, and no human
     reading without agreement. It does not limit how long data is kept.
   - **U5. The training ban covers every recipient of user data,** including
     the chat model providers and both voice providers.

   **Rulings on the plan's questions.**

   - **Chats (Nov 30 Q6, Q13).** No clock expiry for a chat that holds Google data. On
     disconnect, `brain google disconnect` lists every marked chat after one
     confirmation, and deletes it through the chat-deletion lifecycle unless the
     owner picks it to keep. The default is delete. A kept chat retains its
     Google data and is never rewritten. This is an owner-chosen exception to U1
     and Addendum §2(d); the disconnect output and the hosting disclosure say
     that a kept chat still holds Google data.
   - **Model backends and voice (Nov 30 Q7): warn and confirm.** The first time a
     Google tool result of either view would reach a model backend or voice
     provider with no recorded "does not train on my data" confirmation, the
     owner sees a warning naming the recipient and can proceed. Proceeding
     records the confirmation for that combination of recipient and Google
     account, so later requests of that combination proceed without a warning.
     Confirmations are dated, listed and revocable, and revoking applies to the
     next call. Where no owner is present to see the warning (voice, which
     never grants, or any unattended path), the result is withheld until a
     confirmation exists.
   - **Revocation (Nov 30 Q8).** On a definite revocation reported by Google, the
     account is restricted at once (no Google calls) and keeps its state, which
     is purged only after the owner confirms. The cause shows in `brain google
     status`, and reconnecting clears it.
   - **A whole mail body in a note (Nov 30 Q12).** By default, a brain write that
     overlaps a Google content result beyond the threshold is not written
     silently. The host asks the owner on a card that says the full text will
     be committed and pushed and that disconnect cannot remove it. Allowing it
     writes the body. Voice never grants it, and the agent cannot do it without
     the owner's request.
   - **A note's source line (Nov 30 Q15)** may carry the sender's display name, the
     date, the subject, `threadId`, the message `id` and `viewUrl`.
   - **A privacy and Limited Use statement template (Nov 30 Q11)** ships in
     brain-hosting-template (schlessera/brain-hosting-template#47).
   - **Design knowledge (Nov 30 Q16).** What brain-kit's code and docs know about
     Google's servers is not Google Technical Information, provided it is
     limited to what the public reference states plus its design consequences,
     and the spike's (#5122) raw artefacts are deleted before access is
     revoked, and within 30 days in any case.

   **Instructions in Google content.** The protection against a prompt
   injection in mail or calendar text is ruling 1's taint and the exact-payload
   cards, which the transport decision left unchanged. Google's servers mark
   nothing as untrusted (#5122, SQ12), so brain-kit's taint is the only marking.

8. **Google's read approvals.** Decided 2026-12-02
   ([ruling](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7344179609)).
   Google's Gmail and Calendar MCP servers ask for approval before every
   search, and before every read of a thread, a message, the calendar list, an
   event list or an event. Without an answer, they return no data (#5122, SQ8).

   - **A card with the persistent choices.** The host shows the owner a card for
     each request and passes the choice to Google unchanged: Allow once and
     Deny, and the Always choices Google offers, for the tool, the resource or
     the owner. An Always choice is saved on the owner's Google account and
     stops Google asking for that tool, resource or owner. The card shows every
     choice Google offers, in Google's order, and hides none (amended
     2026-12-02). A choice brain-kit knows takes brain-kit's label from a map;
     any other takes Google's own label for it, or its value when Google sent
     none.
   - **A session grant** (amended 2026-12-02,
     [ruling](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7349504738)).
     The card also offers "Allow for this session", which brain-kit keeps for
     one chat session, principal, brain, account identity and read operation.
     While it holds, the host answers that operation's requests with Allow
     once, without a card. It keeps a write's session allowance lifetime: at
     most 24 hours and never past the host process, at most 100 answered
     requests, void on a policy-hash change, on disconnect or revocation and on
     loss of the principal's authority, and never transferred on handoff, fork
     or import. It is granted only on screen, answers voice reads once granted,
     and survives taint. It is brain-kit's only read grant.
   - **A search's own thread reads belong to the search.** Once a search has
     run, the host answers its hits' thread reads with Allow once. A hit whose
     search listing holds the whole thread is not read at all.
   - **Every request is shown.** Google's
     [elicitation guide](https://developers.google.com/workspace/guides/mcp-elicitation)
     says the host must render the server's dialog whenever it asks. So each
     request answered without a card appears in the chat as an answered line,
     with Google's dialog in its details. The
     [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools)
     says nothing about how a request is answered (checked 2026-12-02).
   - **In G1b.** The `google` permission kind for reads, the host relay and the
     grant store ship with #4207, the card with #5208, and the answered line
     and the session's grant list with #5215. Calendar reads (#4222) reuse
     them all.
   - **Writes are unchanged.** #4211 answers Google's request for a write only
     after the owner has approved that call's own brain-kit card, unedited.

   Not yet verified live: whether an Always choice stops later prompts.

## Adopted defaults

The epics assume these until the maintainer rules otherwise on #4201:

- No remembered approval for an irreversible operation; every irreversible call
  shows a card.
- A card-less write that sends model-written text to Google is routed under G2
  as recipient `google`; a write whose exact payload is on a card is gated by the
  card, as GitHub writes are (#4029).
- The Google tools serve the brain's owner only.
- A hosted account is connected by its operator from a shell
  (`brain google connect --remote`); an in-app OAuth flow is later work.
- `google.gmail.hidden_labels` keeps chosen threads out of every result and
  every write target. Mail the model reads otherwise reaches its provider.
- Inverses are recorded from the first write increment; undo from the journal
  ships after writes and never blocks them.
- No outbound attachments and no HTML drafts in v1; incoming attachments are
  metadata only.
- The policy block is top-level `google`, beside `apify`, because it governs
  reads and reversible writes as well as outward ones.

## Accepted residual risk

- Timestamps, counts, flags and whether a query matched are channels a sender
  can influence. They carry no instruction a model would follow.

  > **2026-12-02 — Amended (the second sentence above).** It is no guarantee of
  > how a model reacts. These values pass a validator, but they remain
  > sender-influenced, low-bandwidth channels.
- Label names created by another app, an IMAP client or a filter can carry text;
  ruling 5 accepts that.
- A draft can be edited by another mail client between the send card and the
  send. The host sends the exact bytes it showed, so an edit made after the card
  is not sent, but neither is it shown.
- On a standalone machine, a local agent can run gog or read its keyring itself.
  Read-only scopes by default are the only enforcement there.

  > **2026-11-28 — Superseded (the two risks above).** Both belonged to gog and
  > go with it ([transport decision](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7237568741)).
  > The send now binds fields rather than bytes, and a token file replaces the
  > keyring; both risks follow.
- **Send binds fields, not bytes.** The send card shows the exact input of
  `send_message` (ruling 2), and Google composes the message from it, so the
  headers and encoding Google adds are not on the card. From is always the
  connected account.
- **The token file.** The refresh token lives in a file in the host-only Google
  home, encrypted with a host-only key. A same-user process with the encrypted
  token file and access to its key can act within the granted scopes. On a
  standalone machine, a local agent running as the same user is such a process.
  Read-only scopes by default are the only enforcement there.
- **Kept chats retain Google data after disconnect.** The owner chooses this per
  chat (ruling 7, Nov 30 Q13), as an exception to U1 and Addendum §2(d).
- **An owner-approved whole body in a note lands in git history.** The owner
  allows it on a card (ruling 7, Nov 30 Q12). It is L1 content, committed and pushed,
  and disconnect cannot remove it.

## Stores, chat-history deletion and disconnect

Session-keyed Google state lives in the UI server's database and is deleted with
its session under [chat-history-deletion.md](chat-history-deletion.md): session
allowances, inverses and their snapshots, send locks and calendar handles. The
common ledger holds only remembered approvals, sent-message digests and
standalone inverses, which hold no message bodies.

Disconnect (`brain google disconnect`) revokes the token at Google and purges the
account's local data from every host store (U1), the stored token included, even
when the revocation at Google fails. It deletes every chat that received a
Google result of either view through the chat-deletion lifecycle, except the
chats the owner chooses to keep, which retain their Google data (ruling 7). After
a definite revocation reported by Google, the same purge runs only once the owner
confirms it (ruling 7). Notes normally hold owner content (L3) and stay. A whole
mail body enters a note only on the owner's explicit request and card approval,
and it stays in git history (ruling 7). Copies outside brain-kit's stores, such
as provider copies, backups, exports and the git history of notes, are out of
its reach.

## Rejected

- **A relayed gog in the worker.** It would put the credential where the model
  runs, the alternative the GitHub ruling already rejected for `gh`.
- **gog, and Google's `gwscli` as a wrapped binary** (2026-11-28,
  [decision](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7237568741)).
  gog calls the REST APIs directly. `gwscli` publishes no checksums, promises no
  stable output contract and documents no exit codes.
- **Applying G6 as written with no exception.** Every Google read taints and a
  model needs a read to obtain any id, so policy `allow` and per-entity
  approvals would almost never apply.
- **A configuration-gated, session-stored roster.** The tool list never depends
  on configuration; the Google tools join every interactive roster, always
  loaded, and decide availability at call time.
- **Direct REST from day one.** Most of the work before the first read; kept as
  the per-operation migration path.

  > **2026-11-28 — Superseded decision (the migration path above).** Direct REST
  > is rejected outright, not kept as a migration path. The
  > [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools) §1
  > requires an access tool that is or is driven by an AI agent to use a Google
  > MCP, and from 2027-02-01 agents that call the REST APIs directly are held to
  > Standard Tier quotas
  > ([decision](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7237568741)).

## Account-resolution dispatch window (#4212)

The real host currently refuses all five Gmail write operations at availability
with `transport_incompatible/writes_unavailable`, before a card, decision,
inverse, digest, journal effect or request. The transport-neutral engine and
its stub-backed tests retain the following contracts for the MCP port in
#4213 and #4214; they do not enable production writes on this branch.

Account identity now comes from the verified sealed OAuth token, not an alias
lookup. The retained engine checks the identity before preparation and again
as its last await before execution; grants and inverses use the lowercased
address. A changed or unavailable identity refuses just that call. The future
MCP write client must bind every pre-read and dispatch to this same account.
Google provides no compare-and-swap protection against another mail client
changing a draft or labels during preparation.

## Standing approval storage and continuity (#4212)

Remembered approvals use the host-only `BRAIN_GOOGLE_LEDGER`, defaulting on the
server to `DB_PATH.google-ledger.sqlite`. Standalone management requires that
same path explicitly, as Apify does. The ledger lives outside every brain and
is masked from workers, including its WAL/SHM files. It does not live in the
Google credential home. Server and CLI use one shared hash of the canonical
brain root. Reopening on each operation prevents stale authority after deletion
or replacement; missing-file reads are empty and only a grant creates a file.

A standing grant is written only after the post-card account read agrees.
Session grants await a transaction and then recheck identity again; mismatch
withdraws that new grant. Failure to store the standing part preserves the
owner's exact once-only approval and returns `standingChoice: "not_kept"`.
Reservation failure still refuses because the finite budget could not be charged.

Normal-state invalidation is enforced on the safety projection's underlying
tables, not only on selected event producers. Recorder recovery, pending-write
release, review, coverage repair and canonical-history changes all clear grants
when they produce normal durable state. In-process-only restriction cannot
establish a durable allowance episode and therefore retains once-only approval.
The database check is conservative about an intermediate normal state within a
transaction. No grant can revive after a recorded normal interval.

A null policy hash is uncertainty about its own chat and invalidates only that
chat's allowance. A non-null changed full hash still voids allowances brain-wide.
An unobserved A→B→A file edit, with no intervening turn or Google operation, is
not detectable from the stored policy hashes.

Governance events can be read by authenticated non-owners. Standing-store
diagnostics therefore contain only a fixed message and error class; detailed
credential-redacted causes stay in host logs. Listing allowances never writes.

Continuity checks run only on changes that can restore normal state, scoped
to the changed collection's session and canonical owner/generation group.
Collection, record and pending lookups use persistent indexes. Old-epoch
allowances are cleared at host startup, even when concrete writes are disabled.

Continuity and the safety projection share one rule for a record payload or a
detector acknowledgement: a value that SQLite's single-argument `json_valid`
rejects is unreadable. That covers malformed text, and also JSON5, JSONB and
nesting past SQLite's depth limit, which SQLite's extractors or `JSON.parse`
could still read (#4631). The check never throws on such a value: it runs
inside the write it observes, so a throw would refuse that write, brain-wide
recorder recovery at boot or by the owner included. Its safety scope, every
chat that shares that canonical history, is never normal to the check, reviewed
or not, and keeps its allowances. The projection throws for that scope instead
of reading trust from the value. While the value remains, the scope never reads
as normal, so no normal interval can pass unseen, and an allowance kept there
cannot admit a call. Valid JSON that is not an array acknowledges no detector
in either reader. Nothing here needs SQLite newer than single-argument
`json_valid`: Bun on macOS uses the system SQLite.

A session restricted only by a pending reservation loses its allowance when
that reservation commits: `safetyCommit` releases the reservation before
inserting the occurrence, so the database briefly becomes normal inside the
transaction. This fail-closed case deliberately preserves safety-store ordering.

The ledger directory may be 0755: it must be host-owned and not writable by
group or others, matching Apify; the ledger itself remains private (0600).
An ephemeral UI database needs an explicit absolute `BRAIN_GOOGLE_LEDGER`;
without it remembered approvals are unavailable.

A lost session-grant reply or failed account-change withdrawal schedules
idempotent cleanup by card ID. Pending-withdrawal cards are immediately excluded
from admission until cleanup succeeds; they cannot authorize voice calls while
the writer recovers.
