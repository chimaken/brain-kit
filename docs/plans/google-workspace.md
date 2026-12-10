# Google Workspace: Gmail, Calendar, Contacts and Tasks

Design for giving a brain governed access to Gmail and Google Calendar first,
then Google Contacts and Google Tasks. The open work is in two epics:
[Gmail (#4201)](https://github.com/schlessera/brain-kit/issues/4201),
which also builds the shared foundation, and
[Calendar (#4220)](https://github.com/schlessera/brain-kit/issues/4220), which
depends on it. Contacts and Tasks reuse the same foundation and are
sketched in [later services](#13-later-services-contacts-and-tasks) so the
foundation does not exclude them.

The plan exists because the work spans `brain-common`, `brain-ui-sdk`,
`brain-ui-server`, both backends, `brain-ui-kit`, `brain-ui-react` and the core
CLI. The units have a required order, and an approval layer built on the wrong
effect model would have to be rebuilt for every later service.

The [Google write contract](../integration-contract/wire.md#google-write-results-and-admission-additive-4211)
describes current availability and result schemas. This plan specifies the
MCP write-port design for #4213 and #4214.

## 1. Outcome

The target is a hosted chat turn that can search and read your mail, triage it,
prepare drafts, and send a message after you approve it. It can read your calendars, find free
time, create events, and invite people after you approve it. The credential
stays with the host. The worker never holds it, cannot read it and cannot
reach Google as you except through a host tool.

Every operation carries one of three **effect classes**. The governance policy
decides per class, per operation and per entity whether a call is refused,
asked for or admitted:

| Effect class | Meaning | Gmail example | Calendar example |
| --- | --- | --- | --- |
| `read` | Changes nothing at Google. | Search, read a thread | List events, free/busy |
| `reversible` | Changes only your own account, is invisible to anyone else, and brain-kit records an inverse it can execute to restore the prior state. | Create or edit a brain-made draft, archive, label, mark read, star | None: no calendar can be verified private, so every calendar write shows a card (§4) |
| `irreversible` | Visible to someone else, destroys data brain-kit cannot restore, or anything the classifier does not recognise. | Send, trash (until its inverse is proven) | Invite guests, RSVP, change or cancel an event with guests |

The class belongs to **a call**, not a tool: the same tool can be reversible
for one input and irreversible for another (an update to a draft brain-kit
made, and to a draft edited outside brain-kit since).
The host computes it from the validated input and from facts it reads itself,
and it can only escalate, never relax.

Reads come in two **views**, and the difference decides taint (§6):

| View | Carries | Taints |
| --- | --- | --- |
| `structured` | Only host-validated typed values: Google-minted Gmail ids, label ids and the owner's label names, host-minted handles for calendar objects and page cursors, timestamps, counts, size buckets, flags, enums, free/busy intervals. No text a third party wrote. | No |
| `content` | Anything else: subjects, names, addresses, snippets, bodies, event titles, descriptions, locations, attendees. | Yes (`google_result`) |

So a turn can find mail by a query it wrote, get the matching ids, and archive
them, without ever reading text an attacker could have written, and without
the session becoming tainted.

Reversibility decides what *can* be admitted without a card and what the
journal can undo. It never grants authority on its own
([voice-permission.md](../decisions/voice-permission.md): reversibility neither
grants authority nor guarantees every effect can be undone).

## 2. What binds this design

- **Google's Workspace MCP servers.** The maintainer's [2026-11-28
  decision](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7237568741)
  replaced the transport: the host calls Google's hosted Gmail and Calendar MCP
  servers itself (§8). The [Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools)
  requires a Google MCP for an access tool that is or is driven by an AI agent,
  with technical enforcement from 2027-02-01, so direct REST is closed too.
- **Google's data rules.** The maintainer's [2026-11-30
  rulings](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7271015119)
  (ruling 7 in the decision record) bind every store that holds Google data:
  mail and calendar data are user data, deleted on disconnect except in the
  chats the owner keeps, and never used for training; what brain-kit learns
  about Google's service is kept at most 30 days; a note normally holds owner
  content, and a whole mail body only on the owner's explicit request and card
  approval, after which it stays in git history. How each store meets them is
  in §10.
- **Host tools, not a relayed CLI.** The [host GitHub tools
  ruling](../decisions/governed-writable-workers.md) (2026-11-09, #3791) is the
  model: a fixed set of host MCP tools, a dedicated host-only credential with no
  fallback, reads tainting the session before the model sees them, writes
  behind a policy allow-list and one exact-payload card per use, voice never
  approving, autonomous turns with no write surface.
- **G5 and G6.** Mail and calendar effects are outward
  (`MCP tools whose descriptors declare an external effect`, `governed-writable-workers.md`);
  an outward action raises a card unless a rule lists it
  (`An outward action raises the existing approval card`, `governed-writable-workers.md`)
  and is journaled as irreversible
  (`Each outward action is recorded with its attribution`, `governed-writable-workers.md`);
  and a tainted session asks for every outward action even when a rule allows it
  (`every outward action asks, even if`, `governed-writable-workers.md`).
  This plan amends both, narrowly, by the maintainer's 2026-11-17 ruling (§14):
  structured reads do not taint, and own-account reversible Google writes are a
  separate class with their own rules. Everything else applies as written.
- **Operations live once, in common.** The [Apify front-door
  ruling](../decisions/apify-capability.md#front-doors-and-memberships-3162)
  puts operations, codecs and validated shapes in
  `@schlessera/brain-apify/internal`, because the UI server reaches core
  only as an optional peer. CLI and hosted bridge validate the same schemas and
  call the same functions. No new package, module, registry, plugin framework
  or daemon.
- **Per-entity approval.** The [Actor-approval
  ruling](../decisions/apify-actor-approval.md) is the precedent for "approve
  once / approve always / deny" scoped to (principal, brain, account, entity),
  kept in trusted host storage, listable and revocable.
- **The roster never depends on configuration.** Host tools are in every
  interactive roster and decide availability at call time
  (`tool list never depends on configuration (provider-history.md)`, `packages/ui-backend-claude/src/sdk-options.ts`;
  `Never in an autonomous roster`, `sdk-options.ts`); provider
  history is append-only ([provider-history.md](../decisions/provider-history.md)).
- **Every bridge tool is always loaded** ([D44](../decisions/design-kit/tool-loading.md)):
  deferral was measured to cost more than it saves.
- **Session-safety coverage** ([session-safety-reviews.md](../decisions/session-safety-reviews.md)):
  coverage is per-epoch detector acknowledgement, and every safety occurrence
  without a verdict restricts (`const aggregate = one`, `packages/ui-server/src/governance/safety-store.ts`).
  So a structured read records no occurrence: the collector's obligation for
  the call is discharged with nothing to record, as for any result with nothing
  to record. A content read records `google_result` taint (§6).
- **Proportionate containment** ([proportionate-containment.md](../decisions/proportionate-containment.md)).
  An unsafe credential home, a missing or unreadable token file, or a revoked
  account disables the Google tools and says why; a catalog mismatch disables
  only the operations it touches. Neither stops the host.
- **No new seams.** The transport boundary in §8 is internal and unexported. It
  keeps MCP messages out of the governance layer and lets tests inject a fake
  server. It is not an extension interface.
- **No agent writes policy** ([policy-write-boundary.md](../decisions/policy-write-boundary.md)).
- **Skills orchestrate, the CLI executes.** In a hosted turn skills use the host
  tools; a worker's `brain google` has no credential. Standalone skills use
  `brain google … --json`.
- **Odysseus is the only fixture world** ([example-corpus.md](../decisions/example-corpus.md)):
  the established cast on `example.com`, the pinned `2026-07-12` date, no real
  data. Test fixtures are written by hand from Google's public reference, never
  recorded from a live call, and a live check (§11) prints key paths, never
  values.

## 3. Architecture

```
                   hosted turn (sandboxed worker)
  ┌───────────────────────────────────────────────────────────┐
  │ model ── brain_google_* (mcp__brain-ui__… / bare on pi)   │
  │          no Google credential, no token file, no key      │
  └───────────────┬───────────────────────────────────────────┘
                  │ worker bridge: { tool, input } only
  ┌───────────────▼───────────────────────────────────────────┐
  │ ui-server  google/host.ts                                 │
  │  1 availability: owner, policy, account, catalog check    │
  │  2 strict input (common schemas)                          │
  │  3 host pre-reads (draft, event, labels), each after the  │
  │    owner, posture, fact-free policy and routing checks    │
  │  4 classify effect (common, pure)                         │
  │  5 decide (common, pure): mode → entities → limits →      │
  │    hidden labels → standing admission → card need →       │
  │    posture → G2 routing                                   │
  │  6 card with the exact payload; re-check after it         │
  │  7 record decision + inverse before execution             │
  │  8 execute through the transport, once, under locks       │
  │  9 provenance: structured (no taint) / google_result      │
  │ 10 project, validate, bound, mark untrusted               │
  │    Google's approval request: the owner's card for a      │
  │    read, the call's own approved card for a write         │
  └───────────────┬───────────────────────────────────────────┘
                  │ operation + validated input
  ┌───────────────▼───────────────────────────────────────────┐
  │ common  google transport (stateless MCP client)           │
  │  allow-list of catalog tools, checked against tools/list  │
  │  2026-07-28 request layer: per-request _meta with the     │
  │    elicitation capability, mirrored MCP-* headers         │
  │  bearer access token from the host credential             │
  │  approval retry; HTTP 401 invalid_token → credential      │
  │  strict codecs over structuredContent                     │
  └───────────────┬───────────────────────────────────────────┘
                  │ Streamable HTTP from the host process
                  ▼
     gmailmcp.googleapis.com/mcp/v1, calendarmcp.googleapis.com/mcp/v1
```

The standalone front door (`brain google … --json`, §10) calls the same
operations and decision function. A terminal has no card, so `ask` refuses
there. #4208 proposes asking Google's own approval of a read on the controlling
terminal and declining without one (§14).

### Where the code lives

| Piece | Location | Notes |
| --- | --- | --- |
| Catalog, input schemas, limits, error codes, effect classifier, address parsing, structured projections | `packages/common/src/google/` → `@schlessera/brain-common/internal/google-operations` | Pure, like the Apify catalog (`packages/apify/src/catalog.ts`). No raw-message parser: no MCP read returns raw MIME (§8). |
| Policy block and decision function | `google` key in `packages/common/src/governance-policy.ts`; `packages/common/src/google/decision.ts` | Pure: policy + call + host facts → decision. |
| Transport (MCP client) | Under `packages/common/src/google/`, as an internal subpath (#4205) | Request layer, tool allow-list, approval retry, codecs. |
| Credential: home, token file, access-token refresh | `packages/ui-server/src/google/` | Host only (§10). |
| Common ledger: remembered approvals, sent digests, standalone inverses | `packages/common/src/google/ledger.ts` | SQLite outside worker mounts and the index, shared by host and standalone processes like the Apify ledger. |
| Session state: allowances, inverses and snapshots, send locks, calendar handles | `packages/ui-server/src/google/` (UI-server database tables) | Scrubbed with the session by chat-history deletion. |
| Result and card payload schemas | `packages/ui-sdk/src/tool-contracts/google.ts` | Content-view strings marked `untrusted`, as in `github.ts`. |
| Host tools | `packages/ui-server/src/google/host.ts` | Mirrors `github/host.ts`. |
| Bridge member and handler | `BackendBridge.google`; `packages/ui-sdk/src/server/bridge-tools/google.ts` | Shared by both backends. |
| Claude / pi registration | `packages/ui-backend-claude/src/google-tools.ts`; `packages/ui-backend-pi/src/bridge-tools.ts` | Every interactive roster; call-time availability. |
| System brief line | `googleToolsLine` in `packages/ui-sdk/src/server/system-prompt.ts` | Fixed text in the retained append. |
| CLI | `packages/core/src/cli/commands/google.ts`, `packages/core/src/lib/google/` | Standalone glue only. |
| Chat components and cards | `packages/ui-kit` (presentational), `packages/ui-react` (integration) | Split as the GitHub components were (#3800 / #3795). |

## 4. Operation catalog

Each operation has an id (`<service>.<verb>`), a tool, a base class, the
escalations that raise it, and the entity an approval attaches to.
"Per-tool approval" in policy and in the ledger is per operation id. Tools
group operations so the roster stays small (nine tools for Gmail and
Calendar); every tool is named `brain_google_<service>_<verb>`, visible as
`mcp__brain-ui__brain_google_*` on Claude and bare on pi. v1 serves exactly one
account.

### Gmail

| Operation | Tool | Base | Escalates to irreversible when | Approval entity |
| --- | --- | --- | --- | --- |
| `gmail.search` | `brain_google_gmail_search` | read | — | — |
| `gmail.thread.get`, `gmail.message.get`, `gmail.draft.get`, `gmail.labels.list` | `brain_google_gmail_read` | read | — | — |
| `gmail.modify` (archive/unarchive, read/unread, star/unstar, add/remove user labels) | `brain_google_gmail_modify` | reversible | a system label other than INBOX, UNREAD, STARRED | the action (`archive`, `label:<id>`, …) |
| `gmail.trash` | `brain_google_gmail_trash` | irreversible | — (reversible only once its inverse is proven, §7) | — |
| `gmail.draft.save` (create, reply, update) | `brain_google_gmail_draft` | reversible | updating a draft brain-kit did not create, or whose current fingerprint differs from brain-kit's last recorded post-write fingerprint | `drafts` |
| `gmail.draft.send` | `brain_google_gmail_send` | irreversible | — | never remembered (§14 Q2) |

- **Search and read take a view.** `structured` returns thread and message ids
  (Google-minted), label ids and names, internal dates, a size bucket (under
  10 KB, 100 KB, 1 MB, or larger, because the exact size is sender-controlled),
  message counts, unread, starred and has-attachment flags, and an opaque host
  cursor for the next page. `content` adds from, to, cc, subject, snippet and,
  for a read, the text body. The default is `content`; the brief tells the
  model to use `structured` when it only needs to act on what a query matched.
  `gmail.labels.list` is structured: label names count as the owner's
  configuration (ruling 5), capped at Gmail's 225 characters, with control,
  bidirectional and zero-width characters escaped. A thread's message count is
  a hint, not the number of messages a read returns (§8).
- **Modify works on message ids.** The host resolves a thread target to its
  message ids, pre-reads each message's labels under the account's write lock,
  and writes the label change on exactly those messages. That gives an exact
  inverse and excludes mail that arrives after the pre-read. At most 25 ids per
  call.
- **v1 drafts are plain text, without attachments.** `draft.save` takes a text
  body. Replies and reply drafts go through the Gmail MCP server's reply and
  draft tools, because no MCP read carries the Message-ID, In-Reply-To or
  References header a client would need to thread a reply itself (§8). A
  forward is a new text draft quoting the original text. Incoming attachments
  are metadata only. Every write returns a structured result only (ids,
  fingerprint, counts), never host-quoted text.

**Send is bound to the exact approved input** (ruling 2, as amended on
2026-11-28). The Gmail MCP server cannot send raw bytes, and sending a draft by
id sends whatever the draft holds at send time. The model can only send a
draft, by id. The host reads the draft through the MCP draft read, which returns
its fields and both bodies, and the card shows the exact explicit input of
`send_message`: To, Cc, Bcc, Subject, the thread it replies to, and the full
text body. From is always the account itself, because the tool has no send-as
field, and Gmail's signature is off. The host refuses (`draft_not_displayable`)
a draft with an HTML part, an attachment, or a body over the card's
full-display bound. Recipients are checked from the draft read, never from model
input. After an unedited allow, the host reserves the digest of exactly the
input the card showed, then calls `send_message` with that input, never a
`draftId`. The draft stays where it is: the server has no draft-delete tool, so
draft deletion is not in the v1 catalog (#4214), and the ledger refuses a second
send of a reserved digest, the draft left in place included. If the send may
have reached Google, as after a timeout or a lost response, the digest stays
pending and a second send of the same input is refused (#4657).
`send_message` stays out of the model-facing catalog; only this host path calls
it.

A draft carries a **send lock** while its card is open: `draft.save` and a
second send of it refuse (`draft_locked`). The lock belongs to the card,
ends when the card is answered, withdrawn or expires, and is cleared at host
start, when every pending card is withdrawn.

**Never in the catalog:** permanent delete, batch delete, settings (filters,
forwarding, delegates, send-as, vacation and autoreply, IMAP/POP), watch, track,
import, a model-facing `send_message`, and every MCP tool the catalog does not list.
Forwarding rules and delegates are exfiltration channels and stay out of reach
whatever the policy says, and the write grant excludes their scopes (§10). The
transport calls only the tools on its allow-list (§8), so a bug in a front door
cannot reach another tool.

### Calendar

| Operation | Tool | Base | Escalates to irreversible when | Approval entity |
| --- | --- | --- | --- | --- |
| `calendar.calendars.list`, `calendar.events.list`, `.search`, `.get`, `calendar.freebusy` | `brain_google_calendar_read` | read | — | — |
| `calendar.event.create`, `calendar.event.update` | `brain_google_calendar_event` | reversible | the resulting event has any attendee other than the account; the calendar is not verified private; `visibility: public`; a conference link; an attachment; an event type other than `default`; the edit reaches beyond one instance of a recurring series; for an update, the event changed since brain-kit last recorded it | the calendar |
| `calendar.event.delete` | `brain_google_calendar_event` | irreversible | — | — |
| `calendar.event.respond` | `brain_google_calendar_respond` | irreversible | — | — |

- **Views and handles.** `structured` event results carry an opaque host
  handle per event and per calendar (`primary` stays `primary`), start, end,
  all-day and recurrence flags, status, transparency, the account's own
  response status, whether the account organises it, and the attendee count.
  `content` adds title, description, location, organiser and attendees.
  Calendar ids are email addresses, and whoever creates an event, an inviter
  included, can choose its id, so raw ids never appear in a structured result:
  every calendar tool takes and returns handles, which the host maps to real
  ids in a session-keyed table. `calendar.freebusy` is always structured, so
  finding free time never taints. Neither Calendar endpoint has a free/busy
  tool, so free/busy is derived from `suggest_time` or the event list, and the
  structured view exposes only validated intervals.
- **An update is classified on the event it would produce**, with the full
  create list, and always passes an explicit recurrence scope.
- **Every calendar write shows a card** (ruling 2, as amended on 2026-11-28).
  Private would have to be verified, not declared, and the Calendar MCP server
  has no ACL read. So no calendar is verified private, the escalation "the
  calendar is not verified private" always applies, and every calendar write
  escalates to irreversible and shows a card.
- **Attendees are bare addresses** validated by the address parser; the host
  builds the attendee list itself and never passes an attendee's optional,
  resource or comment fields through.
- **Guests escalate whatever the notification choice**, because an event with
  guests appears on their calendars whether or not they are emailed. The card
  shows the notification choice; the default is `none`.
- **After the card**, the host re-reads the event under the account's write lock
  and refuses if its etag changed, for update, delete and respond alike.

## 5. Policy

A new top-level `google` block in `context/policies/governance.md`, beside
`apify`, validated by the same strict schema as the rest of the policy. Absent,
Google is disabled. A malformed block invalidates the policy like any other key,
which keeps the last valid policy in force.

```yaml
google:
  enabled: true
  account: odysseus@example.com  # the connected account's address
  services: [gmail, calendar]  # calendar: later, with the Calendar epic
  modes:                       # per effect class
    read: allow                # deny | allow
    reversible: ask            # deny | ask | allow
    irreversible: ask          # deny | ask (allow is invalid)
  operations:                  # optional, per operation id
    gmail.draft.send: deny
    gmail.modify: allow        # applies only while the computed class is reversible
  gmail:
    send_to:                   # every recipient of a send must match one
      - self                   # the account's own addresses, resolved by the host
      - "*@example.com"        # exactly this domain; no subdomains
      - penelope@example.com
    max_recipients: 10
    hidden_labels: []          # label ids whose threads no tool may see or touch
  calendar:                    # later, with the Calendar epic
    invite:                    # attendees an invitation may name
      - "*@example.com"
  standalone:
    reversible: deny           # deny | allow: what `brain google` may do without a card
  limits:
    items_per_call: 25         # ids per modify call
    reversible_per_turn: 25    # card-less reversible items per turn before admission becomes ask
```

The example shows the whole design. The `calendar` service and the `calendar`
block arrive with the Calendar operations
([#4220](https://github.com/schlessera/brain-kit/issues/4220)); until then the
strict schema takes `gmail` as the only service and refuses a `calendar` key
(`GOOGLE_SERVICES`, `packages/common/src/google/catalog.ts`; `GooglePolicySchema`,
`packages/common/src/google/policy.ts`), so until then a policy lists
`services: [gmail]` and has no `calendar` block.

- **An operation override replaces the class mode for that operation, capped
  by the call's computed class.** With `reversible: ask`, `gmail.modify: allow`
  admits a reversible modify without a card; a modify that escalated to
  irreversible uses `modes.irreversible`, or the override if that is `deny`.
  `irreversible: allow`, and `allow` on an operation whose base class is
  irreversible, are schema errors.
- **An empty allow-list opens nothing.** No `send_to`, no sends; no `invite`, no
  invitations, as with `outward.github.repositories`.
- **Addresses are matched by one strict parser** over parsed headers: an
  RFC 5322 addr-spec per mailbox, display names ignored for matching, group
  syntax, comments and quoted local parts refused, domains compared in
  lower-case ASCII (punycode) with no subdomain match. Anything it cannot parse
  refuses.
- **`self`** resolves to the connected account's address, the only address a
  send goes from (#4214), so personal addresses stay out of the file.
- **An address, not an alias.** `account` names the connected account by one
  plain address, read through the address parser; `auto` is refused. The
  account's identity comes from connect (§10), and the host compares the two.
- **`hidden_labels` is enforced on results, not on queries.** A thread with any
  message carrying a hidden label is absent from every search and refused by
  every get (`not_found`); modify, trash, reply and quote refuse a hidden message
  or thread as a target. Appending an exclusion to a query is only an
  optimisation: a model query such as `a OR b` would defeat it. This is how an
  owner keeps, say, security mail out of the model provider's reach (§14 Q11).
- **`standalone.reversible`** is separate because a terminal has no session, so
  no taint and no card: an owner who allows card-less archives in hosted turns
  has not thereby allowed a local agent to do them. Default `deny`. The MCP
  port target admits only where the operation's effective mode is also `allow`,
  because `ask` refuses in a terminal. `brain google status` must report the
  resolved setting; a policy admission never substitutes for transport availability.
- **Search results are filtered on per-thread labels.** A search hit lists at
  most five of its thread's messages, each with its label ids, and the thread's
  `messageCount`, but no thread-level labels (Google's `search_threads`
  reference). A hit that lists its whole thread establishes the thread's labels
  itself. The transport reads every other hit's thread and filters on the union
  of its messages' label ids; a read returning fewer messages than the thread
  reports leaves the labels unknown (§8, SQ4). `hidden_labels` costs at most one
  thread read per hit, at most 25 a page, and a page with more hits than it
  asked for is refused before any read. Each of those reads may ask for
  Google's approval, which the host answers under the search (§6). While a label is hidden, a hit is omitted after a target-dependent
  failure of its thread read, a denied approval included. An unavailable account
  or rate limiting fails the page (#4553).

## 6. Deciding a call

One deterministic procedure per call. The decision function is pure and lives
in common; the host supplies what only it knows.

1. **Availability.** The caller is the brain's owner (§14 Q9); Google is enabled;
   the account is connected for the service and not restricted by a revocation
   (§10); the operation's tool passed the transport's catalog check (§8).
   Otherwise `unavailable` or `policy_denied` with a reason, and nothing is
   sent.
2. **Input.** Strict schema; ids validated by shape (Gmail message, thread,
   draft and label ids, calendar and event ids); addresses parsed; dates parsed;
   the search query a bounded single line; sizes bounded. Otherwise
   `invalid_input`.
3. **Host pre-reads.** What classification needs and the model must not
   supply: the draft for a send or update, the event for an update or delete,
   every modified message's labels under the write lock. Each is one MCP call
   (§8). Before each Google request a preparation makes, every pre-read and
   every approval answer that completes one included, in the re-preparation
   after a card too, the host enforces what no pre-read's facts can change:
   its live authority and policy, the owner check (step 1), posture, the
   policy denials that do not depend on the pre-read's facts (a `deny` mode or
   override that applies at every class the input still allows: a modify
   adding `SPAM` is irreversible before anything is read), the parts of steps
   6 and 7 no fact can pass (an empty `send_to`, a `max_recipients` of 0, ids
   already above `items_per_call`) and G2 routing (step 10). The first of
   these refusals sends Google nothing; one that only becomes true during a
   preparation stops its remaining reads, and its message never says Google
   was sent nothing. The account's write scope is read again before the
   re-preparation after a card (#5518). The checks that depend on those facts
   run after the authorised pre-reads. A pre-read Google asks approval for
   is answered as any read is (§6): on the owner's read card, or under a session
   grant for its operation. The call's own later reads are answered for the
   write with Allow once and no card (#5517): in the re-preparation after its
   card, a read that repeats one the first preparation had answered (the same
   tool and target ids, under the same account), and the post-write read-back
   of a draft the call just created or updated, under the credential it wrote
   the draft with, whose content its card or admission covered. Each is shown as an answered line, as a search's own
   thread reads are.
4. **Effect.** Base class, then escalations.
5. **Mode.** The operation override if there is one, else the class mode,
   capped by the computed class (§5). `deny` refuses before any card and is
   recorded as `refused`.
6. **Entities.** Every send recipient against `gmail.send_to` and
   `max_recipients`; every invitee against `calendar.invite`; every target
   against `hidden_labels`. A miss refuses before any card.
7. **Limits.** Above `items_per_call`, refuse. Above `reversible_per_turn`
   card-less items in the turn, standing admission stops and the call asks.
8. **Standing admission** (reversible only; irreversible calls always ask):
   - in an **untainted** session, policy `allow` or a live remembered approval
     for (principal, brain, account, operation, entity) admits without a card;
   - in a **tainted** session, policy `allow` and remembered approvals do not
     apply (G6). Only a **session allowance** admits: one the owner granted on a
     card in this tainted session ("Allow archive for the rest of this
     session"), for that operation and entity, within the limits and lifetime
     in §7.
   - Either way, a card-less call re-reads the session's effective safety and
     policy under the account's write lock immediately before dispatch, as the
     live-admission rule requires at every last dispatch point (#3602).
9. **Card need and posture.** A call that is not admitted needs a card. An
   interactive turn shows it. Voice cannot grant, so a needed card refuses
   before it is shown, as GitHub writes do (`if (ctx.posture !== "interactive")`, `packages/ui-server/src/github/host.ts`);
   a call standing admission already admitted, a session allowance included,
   runs in voice too (ruling 6). Autonomous turns refuse (§10).
10. **Routing (G2).** A read or search sends model-chosen text to Google, and a
    card-less write sends model-written text, so both are routed as recipient
    `google`: a conversation that has shown a folder the policy keeps from
    `google`, or whose exposure cannot be judged, sends Google nothing. A write
    whose exact payload is on a card is gated by the card, as GitHub writes are
    (#4029). Routing also runs before each pre-read, card or not (step 3).
11. **Card.** One per call, a new `PermissionRequest` kind `google`: the exact
    payload, the effect class in words, and the taint banner when tainted. Only
    an unedited allow admits, once. A reversible card offers "Allow always for
    <entity>" in an untainted session and "Allow for the rest of this session"
    in a tainted one; an irreversible card offers neither. The `google` kind
    never enters `toolAutoAllow` (`const remembers =`, `packages/ui-server/src/ws/handlers/tool-permission.ts`
    excludes only `actor`, `command` and `policy` today, so the exclusion is new
    and tested); its standing choices go to the Google ledger, as `actor` goes to
    the Apify ledger. After the card, the host re-checks the turn's authority and
    the session's current effective policy.
12. **Record, then execute.** The decision, and for a reversible call its
    inverse, commit before the transport runs; a recording failure refuses
    (`recording_unavailable`). Writes run under the account's write lock and are
    never retried; a send's digest is reserved before dispatch (§4). A
    timed-out write answers that it may have happened.
13. **Provenance, then return.** A `content` result records `google_result`
    taint through the host's `untrusted` callback before it returns, as the
    GitHub read tools do (`const githubTools = createGithubToolsHost`, `packages/ui-server/src/app.ts`):
    a new member of the `taint` source enum (`taint: kind(`, `packages/ui-server/src/governance/events.ts`),
    with the read tools listed in the ingestion detector manifest
    (`hostRemotePages`, [ingestion-taint.ts at 868834929f](https://github.com/schlessera/brain-kit/blob/868834929ff0ca938e4a6cc4a87f6994e3e48a6b/packages/ui-server/src/activity/ingestion-taint.ts#L138),
    a list #4976 later removed).
    A failure to record it withholds the result. A `structured` result records
    no safety occurrence; the call's collector obligation is discharged with
    nothing to record. An audit line for every Google call goes to a separate
    governance event that the safety projection never reads.

**Google's approval requests.** Google's servers answer a call that needs
approval with a request of their own, and run it only once it is answered (§8).
The host relays approval when Google asks; §8 lists which calls asked in the
spike. The owner answers a read's request on a card that also offers Google's persistent
choices, and the host passes the choice to Google unchanged (ruling 8). The
card also offers a session grant that brain-kit keeps (§7). While it holds, the
host answers that operation's requests with Allow once. Once a search has run,
the host answers that search's own thread reads the same way. Google's guide
asks the host to render every request, so each one answered without a card is
shown in the chat as an answered line (§9). A turn that cannot show the card
and has no grant, voice included, answers nothing and the read returns
`approval_denied`. For a write, the host answers allow-once only when
the call's own card was approved unedited, and denies every other request,
including one for a call admitted without a card (#4211). Google's approval on
writes is not yet checked, so whether such a card-less write should escalate to
a card instead is open (§14). The model never sees a request.

**What "structured" means, exactly.** A result is structured when the host
built it by projection from the codec output and every value in it passed a
validator from a closed set: a Gmail message, thread, draft or label id
(Google-minted, matching its shape); a host-minted handle (calendar objects,
page cursors); an RFC 3339 timestamp; a non-negative integer; a size bucket; a
boolean; a value from a closed enum (system labels, event status, response
status, transparency); a free/busy interval; or a label name from the account's
label list, length-capped with control, bidirectional and zero-width characters
escaped (ruling 5). A value that fails is dropped, never passed through as text.
Nothing else is structured. An email address is not, because its local part is
attacker-chosen text; nor is a calendar or event id, because a calendar id is an
address and an inviter can choose an event id. Timestamps, counts and whether a
query matched are validated values, but they remain sender-influenced,
low-bandwidth channels, and the decision record names them, and app-created
label names, as accepted residual risk.

**What the model gains.** A triage turn can search with a query it wrote
(`category:promotions older_than:30d`), take the structured ids, and archive
them card-lessly under policy `allow`, without tainting. When it must read the
mail to decide, the session becomes tainted, and from then on each reversible
write asks until the owner grants a session allowance on one of those cards.
Irreversible calls ask every time, in every session.

## 7. Approvals, inverses and undo

Four layers; the most restrictive wins.

1. **Policy** (owner-authored Markdown): modes, allow-lists, limits. Settings
   edits it through the existing policy-proposal path, as Apify settings do.
2. **Remembered approvals** (common ledger, untainted sessions only): "Allow
   always" on a reversible card, keyed by (principal, brain, the account's
   identity from connect, operation, entity), listed and revoked in Settings and
   with `brain google approvals` / `revoke`. A remembered approval never exceeds
   policy: a later `deny` wins. Reconnecting to another account inherits
   nothing.
3. **Session allowances** (UI-server database, tainted sessions only): "Allow
   for the rest of this session" on a reversible card shown with the taint
   banner, keyed by (session, principal, brain, account identity, operation,
   entity), listed on the session and revocable there. One lasts at most 24
   hours and never past the host process that granted it, admits at most 100
   items in all on top of the per-turn limit, and is void as soon as the policy
   hash changes, the principal loses authority, or the session returns to
   normal policy. It never transfers on handoff, fork or import
   ([session-handoff.md](../decisions/session-handoff.md): remembered grants
   stay on the source). It is never offered for an irreversible operation and
   never granted by voice; once granted on screen it also admits voice turns in
   that session (ruling 6).
4. **Per-use card**: exact payload, one use, unedited allow only.

**Read grants** sit outside these layers, which govern writes. Google asks
before every read (§8), and the read card's "Allow for this session"
([amendment](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7349504738))
records a grant in the UI-server database, keyed by (session, principal,
brain, account identity, read operation). While it holds, the host answers that
operation's requests with Allow once. It keeps a session allowance's lifetime:
at most 24 hours and never past the host process, at most 100 answered
requests, void on a policy-hash change, on disconnect or revocation and on loss
of the principal's authority, never transferred on handoff, fork or import, and
listed on the session and revocable there. Unlike a write allowance it may be
granted in any session, and it survives taint. It is granted only on screen and
answers voice reads once granted.

**Inverses** make `reversible` honest. Every reversible call records its inverse
and a precondition before it runs:

| Operation | Inverse | Precondition | Ships |
| --- | --- | --- | --- |
| Draft create or reply | delete that draft (`prepareCreate`, `packages/common/src/google/mcp/writes.ts`, records it). It waits for a delete path: Google's Gmail MCP server has no draft-delete tool, so until one exists undo refuses and says why (#4217) | fingerprint unchanged | recorded with writes; runs once a delete path exists |
| Modify | the opposite label delta on exactly the messages that changed | each still carries the post-change labels | with writes |
| Event create | delete that event | etag unchanged | only once a calendar can be verified private; until then every calendar write is irreversible (§4) |
| Draft update | restore the previous snapshot | fingerprint equals the post-write fingerprint | with undo |
| Event update | patch back the snapshot fields | etag unchanged | as for event create, then with undo |
| Trash | `untrash_message`, then re-add the labels the pre-read saw, if proven (`update_message_labels` cannot remove TRASH) | still in trash | only after a live proof on a disposable account; until then trash is irreversible |

The journal lists every Google call with its effect class; irreversible calls
are receipts, as GitHub writes are. **Undo** is a separate, last delivery: an
owner action from the journal that runs the recorded inverse through the same
transport, checks its precondition, explains what changed when it fails, and is
recorded itself. Writes do not wait for it.

Snapshots hold mail bodies and event details. Everything keyed by a session
(inverses and their snapshots, session allowances, send locks, calendar
handles) therefore lives in the UI-server database, which
[chat-history deletion](../decisions/chat-history-deletion.md) already scrubs
with the session; the decision record names these stores, and disconnect
deletes them for the account (§10). The common ledger
holds only remembered approvals, sent digests and standalone inverses, and a
standalone inverse holds no body, because standalone writes are limited to
modify and draft create (§10). An inverse, a trash inverse included, expires
after seven days, pruned hourly (§14 default), and is deleted once used. The
host prunes expired inverses at start and every hour while it runs
(`initializeGoogleWrites`, `packages/ui-server/src/google/startup.ts`, #5128);
the common ledger prunes its standalone inverses as each standalone write
prepares its own (`prepareStandalone`, `packages/common/src/google/ledger.ts`). An
`unknown` inverse is never pruned: past its expiry it no longer executes, but it
stays as the record of what may have changed until its chat is deleted or
disconnect purges it (#5577). Nor is the row of a write or an undo still in
flight on a running host (`prepared`, `undoing`): it keeps its snapshot until
that write or undo settles it (#5128). A write is never stored as resolved while its
outcome is not: a modify stopped at a call that may have run, a write a stopped
process left (a draft save included), and a write Google confirmed whose
inverse could not be confirmed are each kept `unknown`.

## 8. Transport: Google's Workspace MCP servers

The maintainer's [2026-11-28
decision](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7237568741)
supersedes ruling 2: the UI server calls Google's hosted Gmail and Calendar MCP
servers itself. Google's [Workspace AI Tools
Addendum](https://workspace.google.com/terms/ai-tools) requires an access tool
that is or is driven by an AI agent to use a Google MCP, and from 2027-02-01
agents that call the REST APIs directly are held to Standard Tier quotas. The
switch lands on the integration branches before the G1a landing PR, so nothing
gog-backed lands on `main`.

The facts below come from Google's public pages, the [configuration
guide](https://developers.google.com/workspace/guides/configure-mcp-servers) and
the [Gmail MCP reference](https://developers.google.com/workspace/gmail/api/reference/mcp),
and from the read-only spike's
[findings](https://github.com/schlessera/brain-kit/issues/5122#issuecomment-7343660400)
(#5122, cited as SQn). The spike checked reads only.

### The boundary

The governance layer never sees an MCP message. It calls
`transport.execute(operation, input)` and receives a validated result or a coded
error. Effect classes, policy, taint, the cards, the ledger and the journal sit
above that line and did not change with the transport.

### Endpoints and the request layer

- **`/mcp/v1` for both servers**, `https://gmailmcp.googleapis.com/mcp/v1` and
  `https://calendarmcp.googleapis.com/mcp/v1`, over Streamable HTTP (SQ1). The
  fallback `/mcp/v1self` is for hosts that cannot answer approval prompts, and
  lacks Gmail's send, reply and forward tools and Calendar's `delete_event`.
  brain-kit answers approval prompts itself, so it never uses the fallback.
- **No session** (SQ2). There is no `Mcp-Session-Id` to keep or renew, so the
  client has no session handling.
- **brain-kit implements the `2026-07-28` stateless request layer itself**
  (SQ2). Google's approval flow needs that mode, and the pinned
  `@modelcontextprotocol/sdk` release and the latest one on 2026-12-02 lacked
  it. Every `tools/list` and `tools/call` carries:
  - `params._meta` with the protocol version, the client info and the client
    capabilities;
  - the declared request headers, mirroring the body: `MCP-Protocol-Version`,
    `Mcp-Method`, `Mcp-Name`, and an `Mcp-Param-*` header for each
    `x-mcp-header` property a schema declares.

  Tests prove that a malformed request is refused.
- **The elicitation capability is mandatory on every request** (SQ8). Leaving it
  out silently drops data instead of failing, so the transport's tests assert it
  on every request.
- **A bearer access token** from the host credential (§10) goes on each request.

### Tools and the catalog

- **An allow-list.** The transport calls only the tools the catalog uses, with
  input schemas written from the public reference. No other tool is ever
  called.
- **Checked at start.** When the client starts, the live `tools/list` is
  checked against the allow-list. A missing tool, or an input schema that no
  longer accepts the transport's arguments, is `transport_incompatible` for the
  operations that tool serves; the other operations keep working.
- **Memory only.** The live catalog and its descriptions are Google Technical
  Information (ruling 7, U2). They are held in memory only, discarded or
  refreshed within 30 days, cleared on disconnect, and never persisted or
  logged.

### Google's approval requests

- **Which calls ask** (SQ8). Every `search_threads` (later pages too),
  `get_thread`, `get_message`, `list_calendars`, `list_events` and `get_event`.
  Labels, drafts, and `suggest_time` with the owner as the only attendee asked
  for none. Whether writes ask is not yet checked.
- **How.** The call answers with an `InputRequiredResult` holding one
  `approval_choice` form and an opaque `requestState`. The transport hands the
  form to an approval callback, with Google's message, question and choice
  labels so that a host can render the dialog, and retries once, with the same
  arguments, the `requestState` and the answer. A search's own thread reads
  carry the search's operation. For a write, answering that request is the
  call's only continuation, and it comes before the write executes. The server
  never sends `elicitation/create` itself. With no callback, the request is declined, nothing is retried, and the
  operation fails with `approval_denied`.
- **The choices.** Every request offers Allow once, Always allow the tool, and
  Deny. Thread and message reads add Always allow the resource, and event reads
  add Always allow the owner. This matches the public elicitation guide.
- **Who answers** is in §6: for reads, the owner, or the host under a session
  grant or for a search that has run (ruling 8); for writes, the host, from the
  call's own approved card.

### Results and codecs

- **`structuredContent` is decoded and validated strictly** (SQ3). An unexpected
  type or a missing required field is `transport_incompatible`. The codecs
  ignore unknown fields and do not require `omittedAttendees`.
- **No raw MIME** (SQ4, SQ7). No tested read returned raw MIME: `get_thread`
  offers no raw format and `get_message` refused it for the tested message. So
  brain-kit has no raw-message parser. No tested read carried the Message-ID,
  In-Reply-To or References header, so reply threading comes from the server's
  reply and draft tools (§4). The draft read returns a draft's fields and both
  bodies.
- **A thread's `messageCount` is a hint** (SQ4), not the number of messages a
  read returns. The codec does not check one against the other.
- **Bodies** (SQ5). The tested bodies included quoted history and showed no
  truncation. A response size cap is the transport's only body limit; what reaches the model
  is capped in §9.
- **`viewUrl`** (SQ4). A thread message's `viewUrl` does not contain the message
  id, and a thread's does not contain the thread id, so brain-kit cannot map one
  back to its message. A draft's `viewUrl` contains its message id and an
  address. Whether a stored `viewUrl` still opens its message was not checked.
- **Search labels** (SQ6). A hit lists at most five messages (Google's
  reference), so only a hit that lists its whole thread, each message with its
  label ids, skips the thread read (§5).
- **No untrusted markings** (SQ12). Google's servers mark nothing as untrusted,
  so brain-kit's own taint (§6) is the only marking.

### Identity, tokens and revocation

- **The client** (SQ9). A Desktop OAuth client in personal mode, flagged for an
  AI-powered agent, works with PKCE `S256` and a loopback redirect.
  `access_type=offline` with consent issues a refresh token.
- **Tokens.** An access token lasts about an hour, and a refresh returns no new
  refresh token, so the stored one is kept. How long the refresh token lives is
  not yet measured.
- **Identity.** With the four read scopes, the token named no account (SQ9).
  #4208 proposes the `openid` and `email` scopes and a validated ID token for
  identity (§14).
- **Revocation** (SQ10). After access is revoked, a call gets HTTP 401 with a
  bearer challenge naming `invalid_token`. The 401's body is a JSON-RPC result,
  not an error. The same challenge also answers an expired token (RFC 6750,
  §3.1), so the transport hands it to the credential and never decodes a 401's
  body as a tool result. The credential refreshes: a refused refresh is revoked
  access, and a granted one lets a read retry once.

### Containment

- **Bounded concurrency** per account: reads 4, writes 1.
- **Timeouts and a response size cap** on every request.
- **Retries.** A read may retry once after a transient failure. A write is never
  retried. Its only continuation is answering Google's approval request for that
  same call, before it executes. A send that may have reached Google keeps its
  reserved digest pending and is never sent again (§4, #4657).
- **Cancellation.** `execute` takes the turn's abort signal. An aborted signal
  sends nothing, and an abort during a call cancels the request.

### Rejected

- **gog**, the 2026-11-17 choice: it calls the REST APIs directly.
- **Google's `gwscli` as a wrapped binary**: it publishes no checksums, promises
  no stable output contract and documents no exit codes.
- **Direct REST**: closed by the Addendum for a tool an agent drives.
- **`/mcp/v1self`**: it lacks the send and reply tools, and brain-kit can answer
  approval prompts.

## 9. What the model and the user see

**Tools.** Nine tools, in every interactive roster on both backends, as the GitHub
tools are: always present, always loaded, deciding availability at call time.
G1b registers the six Gmail tools, reserving their write slots for the MCP
implementations in #4213 and #4214. Implementing writes must preserve those
schemas and roster entries. C1 registers the three Calendar tools. So the roster changes twice, not at every
landing. Sessions retained from before a change see the new tools on their next
turn, as happened when the GitHub tools shipped; their retained append keeps its
earlier bytes. Every interactive session pays the schemas and the brief line from
G1b on, whether or not its brain enables Google, so descriptions stay short and
G1b's landing records the measured schema token cost. The fixed system brief
gains one line naming the tools, saying that `curl`, WebFetch and shell commands
cannot act as the user on Google, that notes take facts, a summary and short
quotes from mail, and a whole mail only when the owner asks for it and approves
its card, that the `structured` view keeps a
session untainted, that a read may wait for the owner's approval, and that
`unavailable`, `policy_denied` or `approval_denied` is to be reported, not worked
around.

**Results.** Structured payloads in `tool-contracts/google.ts`. Content-view
strings are marked `untrusted`. Messages carry from, to, cc, date, subject,
snippet, a text body (HTML converted to text; at most 32 KiB per message and
128 KiB per thread, with `body_truncated` and lengths), label ids and names, and
attachment metadata. The tested bodies showed no truncation by Google and
included quoted history (§8), so these caps are brain-kit's own. Search returns at most 25
threads per page with a page token. Full bodies beyond the model's cap are available to the owner through a
display-only detail route that never enters the provider history, as the GitHub
detail route does.

**Cards.** The `google` card is an email or event preview, not JSON: the
connected account, which is always the sender, every recipient with its
allow-list match, subject, the full text body, the thread it replies to, the
effect in words ("Sends email. It cannot be unsent."), the taint banner, and the
standing choice §6 allows. Bidirectional and zero-width characters in any shown
value are made visible. Its design is its own `needs: design` task.

**The read-approval card** (ruling 8, #5208) answers Google's approval of a
read: the operation in brain-kit's words, its arguments rendered inert, every
choice Google offers in Google's order (brain-kit's label for a choice it knows,
otherwise Google's own label rendered inert, or the value when Google sent
none), and a line
saying that an Always choice is saved on the owner's Google account and stops
Google asking for that tool, resource or owner. It also offers brain-kit's own
"Allow for this session" where Google offers Allow once (§7). The host passes the
owner's selected value unchanged, and Allow once for the session choice. Each
request answered without a card appears as an answered line, with Google's
dialog rendered inert in its details and a control that ends the grant (#5215).
It ships in G1b.

**Data prompts** (ruling 7). The first time a Google result would reach a model
backend or voice provider with no recorded "does not train on my data"
confirmation for that recipient and account, an interactive owner sees a
warning naming the recipient, and can confirm and proceed on that first call.
An unattended result, voice included, is withheld until a confirmation exists
(#5127). A brain write that overlaps a Google content result beyond the
threshold (40 normalised words in a row, §10) asks on a card that says the
full text will be committed and pushed and that disconnect cannot remove it
(#5126). Voice never grants it, and a turn no owner can see is refused rather
than asked.

**Journal.** Every Google call with its effect class. Irreversible calls sit with
the outward receipts; reversible calls show Undo while the inverse is live, and
so does an escalated draft update's receipt (#4217). Session allowances and read grants are listed on the session.

**Settings.** A Google panel: the connected account and any revocation, granted
scopes against what the policy needs, the catalog check, remembered approvals
and training confirmations with revoke, disconnect, and policy edits through
policy proposals.

## 10. Postures, front doors and the credential boundary

The write columns below specify the MCP port's admission targets. Policy
`allow` and standing grants apply only after transport availability is established.

| Surface | Read | Reversible | Irreversible |
| --- | --- | --- | --- |
| Interactive hosted turn, owner, untainted | policy | policy `allow` or remembered approval; else card | allow-list, card every time |
| Interactive hosted turn, owner, tainted | policy | session allowance; else card | allow-list, card every time |
| Voice posture | policy | only what standing admission already admits | refused |
| Autonomous turn | refused in v1 | refused in v1 | refused |
| Any other principal | refused (§14 Q9) | refused | refused |
| `brain google … --json` (standalone) | policy | modify and draft create, only where `standalone.reversible: allow` and the operation's mode is `allow` | refused |
| Core MCP inside a hosted worker | disallowed | disallowed | disallowed |

Autonomous Google work (scheduled triage that prepares drafts) is a later issue.
Schedule envelopes already bind exact tools, bounds and targets
([scheduled-tasks.md](../decisions/scheduled-tasks.md)), and reversible
operations fit them; irreversible operations stay interactive.

The standalone CLI never shows a brain-kit card on a terminal, matching the
Apify standalone rule. It has no session, so no taint and no remembered
approvals: a local `brain approve` would be one command the local agent could
run itself. Google's own approval of a search or read is different: Google asks
for it, and #4208 proposes showing the request with Google's choices on the
controlling terminal and declining without one (§14). Core MCP
`brain_google_*` tools are not part of v1; when they come, every hosted session
disallows the in-worker copies, as it does for compute and Apify
(`IN_WORKER_COMPUTE_TOOLS`, `sdk-options.ts`).

### Connecting an account

`brain google connect [--remote] [--write]` runs the OAuth authorization-code
flow itself (#4208):

- **PKCE** (`S256`) through a loopback redirect on `127.0.0.1`, with `state`
  checked and `access_type=offline`, because Google issues a refresh token only
  on the first offline grant. `--remote` prints the authorization URL and takes
  the redirected URL pasted back, for a host whose loopback the browser cannot
  reach.
- **Scopes.** Read-only by default: `gmail.readonly`, plus the Calendar read
  scopes when the policy enables Calendar. `--write` adds only what the
  catalogued write tools' reference pages require; which of `gmail.modify` and
  `gmail.compose` that means is settled with the write tools. Neither set asks
  for `gmail.settings.basic`, which only filter creation needs, so the grant
  never reaches filters, forwarding or delegates. #4208 proposes adding
  `openid` and `email` to both sets, because the four read scopes gave no
  identity (§8, §14). Connect verifies the granted scopes and fails if they are
  broader.
- **Identity.** Proposed (§14): the identity in a validated ID token names the
  connected account, and is stored with the token. One account per home.
- **Storage.** The token goes into the token file (below): in the host's Google
  home, or in the standalone home.

The hosted host is connected by its operator from a shell with `brain google
connect --remote`.

The instance owner brings their own Google Cloud project and OAuth client: a
**Desktop** client created in personal mode and flagged "Use this client for an
AI-powered agent". Google's configuration guide says a personal-mode client works
only for the owner's own Google Account and needs no app verification or
separate consent-screen setup. Without the agent flag, Google refuses the
client's requests. An in-app connect flow is a later issue (§14 Q10).

### Hosted: an enforced boundary

- `BRAIN_UI_GOOGLE_HOME`: the Google home, which holds the token file. Absolute,
  mode 0700, owned by the host user, outside the brain root, the database
  directory, every worker mount and every temp area. A violation disables the
  Google tools with a status reason; it never fails the boot. Worker views cover
  it from boot wherever a worker could reach it. Maintenance running as the
  server gets exact masks for this home and the standalone default under the
  server's `HOME`, even behind an ancestor the separate worker identity cannot
  search. This includes synchronous readers and asynchronous maintenance that
  does not use a separate identity, regardless of credentials. Launches under
  the separate identity keep omitting those unreachable masks and see `EACCES`
  behind the unsearchable ancestor. The home must exist before the server
  starts: a home created, replaced or moved later is refused until a restart.
- **The token file** holds the refresh token, the client id, the client secret
  where the client type has one, and the account identity. It is encrypted at
  rest with a key from a new host-only secret, `BRAIN_UI_GOOGLE_TOKEN_KEY`, mode
  0600 and written atomically (#4206). The access token stays in memory and is
  refreshed before it expires.
- The key secret, the home and `BRAIN_GOOGLE_LEDGER` are on the host-only list
  (`HOST_ONLY_SECRET_ENV`, `packages/ui-sdk/src/server/subprocess-env.ts`),
  so no audience or operator extra can admit them. Every `BRAIN_UI_GOOGLE_*` and
  `BRAIN_GOOGLE_*` name is stripped from every subprocess audience.
- The native proof covers the reachable configured home (empty tmpfs) and the
  standalone default (absent path); a separate identity behind a `0700` ancestor
  instead sees `EACCES`. The worker cannot stat or read the token file; holds no
  `BRAIN_UI_GOOGLE_*` or `BRAIN_GOOGLE_*` variable and not the key secret;
  cannot read the host's memory or environment (workers already run with their
  own PID namespace and `/proc`); and cannot make an authenticated call to
  Google's MCP hosts or OAuth endpoint.
- A worker that reaches Google directly holds no token, so it reaches Google
  unauthenticated, and only if a Network card allows the connection. A worker's
  `brain google` finds no credential and answers `unavailable`.

### Standalone: an advisory boundary

When a local coding agent runs as the same OS user as the brain CLI, it can
reach the encrypted standalone token file and its key. A same-user process with
both can act within the granted scopes, and nothing brain-kit does can stop it. The standalone CLI therefore uses its own home (`BRAIN_GOOGLE_HOME`,
default under `$XDG_DATA_HOME/brain/google/`, never inside a brain repository;
`brain doctor` fails if it is), and connects read-only by default. Write
connection scopes must be selected as part of #4213/#4214. The port target
admits only modify and draft create under `standalone.reversible: allow`
and an effective mode of `allow`; draft update needs a snapshot store the
standalone CLI does not have, so it escalates. Irreversible operations still
need a hosted owner card. The docs and `brain google status` say that a local
agent with shell access is inside the boundary.

### Disconnect, revocation and where Google data lives

The rules are ruling 7 in the decision record. **Disconnect** (`brain google
disconnect` and its server action, #5124) revokes the token at Google and
purges the account's local data from every host store, the token file
included, even when the revocation at Google fails; the command then says what
to do by hand. It lists every marked chat after one confirmation and deletes
each through the chat-deletion lifecycle unless the owner keeps it; the output
says which chats were kept and that they still hold Google data. Notes normally
hold L3 material and stay. A whole mail body enters a note only on the owner's
explicit request and card approval, and it stays in git history.

**Revocation.** When a refresh is refused because access was revoked, including
the refresh a call's HTTP 401 with `invalid_token` sets off (§8), the account is
restricted at once: no Google calls, and its state is kept. The purge runs only
after the owner confirms it. The cause shows in `brain google status`, survives
a restart, and clears on reconnect.

What each store keeps. The rows marked *ruled* restate ruling 7; the rest are
the 2026-11-30 plan's defaults, open in §14.

| Store | Rule | Task |
| --- | --- | --- |
| Chats | Marked at the first Google tool result of either view. No clock expiry (*ruled*). On disconnect, deleted through the chat-deletion lifecycle unless the owner keeps it; a kept chat is never rewritten and still holds Google data (*ruled*). | #5124 |
| Activity | Google tool inputs and outputs are not stored, only a byte count and a marker. Google tool spans are kept at most 30 days, whatever the retention setting says. | #5125 |
| Governance events | Kept when their chat is deleted, as every governance record is. A disconnect deletes the Google call lines; the Gmail write receipts outlive it for now (#5793). | #5124 |
| Notes | Owner content (*ruled*, L3): facts, a summary in the owner's words, short quotes, and an optional source line with the sender's display name, the date, the subject, `threadId`, the message `id` and `viewUrl` (*ruled*). A whole body only on the owner's explicit request and card approval, and it then stays in git history (*ruled*). Committed and pushed, so disconnect leaves them alone. The note rule's per-chat record of the results it checks against holds hashes only, and goes with the chat and on disconnect ("The note rule" below). | #5126 |
| Inverses and snapshots | Expire after 7 days, pruned hourly, except an `unknown` inverse, which stays, never executable, as the record of what may have changed (#5577), and the row of a write or undo still in flight, until it settles. Deleted on disconnect. | #5128 |
| Allowances, locks, handles, label and cursor caches | Deleted on disconnect. | #5124, #5128, #4568 |
| Common ledger | No expiry. Deleted per account on disconnect. | #5128 |
| Token file | Deleted on disconnect, even when the revocation at Google fails. | #5124 |
| MCP tool catalog | Held in memory only; discarded or refreshed within 30 days, and cleared on disconnect (§8). | #4205 |
| Model backends and voice | With no recorded confirmation for that recipient and account, an interactive owner sees a warning naming the recipient and can confirm and proceed on the first warned call; an unattended result is withheld until a confirmation exists (*ruled*). | #5127 |
| Provider copies, backups, exports, note history | Out of brain-kit's reach. Disclosed, and listed by disconnect. | #5124, #4219 |
| Test fixtures | Hand-written from the public reference with Odysseus data, never recorded from a live call. | #4205 |
| Spike artefacts | Deleted before access is revoked, and within 30 days in any case (*ruled*). | #5122 |

### The note rule

The note rule (#5126; `createGoogleNoteGuard`,
`packages/ui-server/src/google/note-guard.ts`) holds a note to owner content.
Each Gmail result keeps, for its chat in `ui.db`, the hashes of the Gmail ids
it returned and, for a `content` result, a content mark and the hash of every
run of 40 consecutive normalised words of each message body. No text is kept.
In a chat with a content mark, every write that would put text into the brain
is checked on both backends: a native write, edit or notebook edit, a brain
write tool, a server application, a tool a module contributes to the brain's
MCP server (every string in its input, #5612) and a shell command, each on
every text it persists (the path, the body, and every frontmatter field) and
on the input that will actually run. A chat with no Google data writes as
before. A chat's record holds at most 1,000 ids and 1,000 bodies, as many as
its read-item record names Gmail items; a full one evicts nothing and marks
the chat full (#5612).

- **The threshold is 40 normalised words in a row** shared with one result's
  body (`GOOGLE_NOTE_RUN_WORDS`). An English sentence runs 15 to 20 words, so
  a quote of a sentence or two stays under it, and a copied paragraph, let
  alone a whole mail, does not. Bodies carry their quoted history (up to 195
  quoted lines in one message the spike read), and quote markers and line
  breaks normalise away, so a paragraph copied from the quoted history counts
  as a copy of that mail too. A mail shorter than 40 words can be copied
  whole: it is no longer than a short quote.
- **Over it**, the owner's card asks on an interactive turn while one of the
  owner's screens is connected, and shows the exact write as plain text.
  Allowing writes that one call with the input the card showed: asked again
  for the same input it goes on, any other input is asked about on its own,
  and a later write asks again. Declined or unanswered, voice, a turn no
  owner can see and a shell command (which a card cannot show) refuse with
  the guidance: facts, a summary, quotes under 40 words, and the source line.
- **Only a delivered result counts.** A chat is covered by its record before
  it is first marked as holding Google data, and a result's hashes are
  committed once nothing can withhold it: a result withheld for its taint,
  the training release or a disconnect keeps nothing, and earlier results'
  hashes stay.
- **Unknown coverage is never "no mail".** A marked chat whose record is
  missing, a record with a damaged row, a chat that held Google results
  before the record began (migration 110 marks these) and a chat whose record
  is full (#5612) cannot be checked. The cause is recorded on the chat and
  logged once, and there every write of 40 or more words asks the owner, with
  the card saying Brain cannot check it and, for a full record, why; voice, an
  unseen turn and a shell command refuse.
- **Never in a note, even on request:** raw message headers, Gmail's metadata
  fields (`labelIds`, `historyId`, `internalDate`, `attachmentIds`) where they
  appear as a field (a `key: value` line, a JSON or YAML key; prose that names
  one is the owner's), user label ids, and a Gmail id from the chat's results
  anywhere but the source line. These refuse with no card.
- **The source line**, at the end of the note:
  `Source: Gmail, <sender's display name>, <YYYY-MM-DD>, "<subject>", thread <threadId>, message <message id>`,
  each field but the thread optional, and Gmail's web link after it. A web
  link that holds an address (a draft's does, §8) is left out, as is an
  address in place of the display name. Each message of a thread, message or
  draft read carries Gmail's web link as `view_url` only when it holds no
  address (#5612); the live shape check of 2026-12-10 saw thread and message
  links that hold one, so for such an account the field is absent.
- **Normalisation** decodes JSON escapes, every HTML character reference
  (named, decimal and hex, closed or not, doubly encoded) and tags and
  percent-encoding, folds compatibility forms, drops invisible characters,
  list syntax (numbered, lettered and roman markers, nested or bracketed,
  task boxes) and case, and splits words on everything else, so the obvious
  re-encodings of a copy still match.
- **Residual risks.** The check sees one write at a time, its fields in
  order (paths, then frontmatter with the title and summary last, then the
  body), so a copy split across them still counts unless another field is
  put between two of its parts. It misses a copy split over several writes
  or edits, each under 40 words in a row; a copy with a word slipped in every
  39 words or fewer; a paraphrase or a translation; base64, hex, rot13,
  quoted-printable or look-alike letters; a Gmail id shorter than eight hex
  digits or split apart; a shell command that assembles the text at run time
  (a script it wrote earlier, a file outside the brain); and, on Claude, an
  auto-allowed call whose input a hook from the brain's own project settings
  rewrites, which the backend's hooks never see. List syntax falls away on
  both sides, so a lone letter or number before a full stop does too, and a
  copy that changes such a full stop to a comma breaks its run there. Each
  needs the model to work around a rule it was told, and each still leaves
  the note in the owner's brain, where they can see it.

## 11. Testing

Keyless, offline and deterministic.

- **Fake MCP server.** A local Streamable HTTP server, injected by a transport
  factory parameter in tests (never an environment variable, so production
  cannot be pointed at it). It is driven by a scenario file and records the
  tools called and their arguments. It enforces the same request layer as
  Google's servers (§8): a missing or mismatched header answers HTTP 400, a
  request without the elicitation capability has its data withheld, and any
  tool can be scripted to ask for approval. Fixtures are written by hand from
  the public reference, with Odysseus mail and calendars on `example.com` and the
  pinned `2026-07-12` date, and are never recorded from a live call.
- **No live Google in tests.** The test preload already refuses non-loopback
  network (`globalThis.fetch = Object.assign`, `scripts/test-network-guard.ts`),
  and the guard names Google's MCP hosts and OAuth token endpoint explicitly, so
  removing that refusal fails a named test.
- **Request-layer tables.** Every request carries `_meta` with the elicitation
  capability and the three mirrored headers, and dropping any one fails a named
  test; only allow-listed tools are called; a catalog mismatch disables only its
  operations; the live catalog never reaches disk or a log; an approval request
  is retried once with its `requestState` unchanged, and with no callback is
  declined with nothing retried; a 401 with `invalid_token` goes to the
  credential, which reports revoked access only when its refresh is refused,
  and its body never reaches a codec; an aborted signal sends nothing.
- **Structured projection.** Every structured field validator, with mutation
  proof that a subject, name, address, snippet, raw calendar id or raw event id
  leaking into a structured result fails a test; a structured read records no
  safety occurrence, the projection stays `normal` and the collector obligation
  is discharged; a content read records `google_result` before its text returns.
- **Standing admission.** Remembered approvals inert in a tainted session; a
  session allowance admitting the next tainted reversible call for its
  operation and entity only; its 24-hour and process-lifetime expiry, its
  100-item ceiling, its voiding on a policy-hash change, principal loss and a
  return to normal policy; no transfer on handoff, fork or import; use in voice;
  a reconnect to another account inheriting nothing;
  `standalone.reversible`; the card-less dispatch re-read under the write lock.
- **Address tables.** Display-name spoofing, group syntax, comments, quoted
  local parts, IDN and punycode, subdomains, `self`, empty lists. A draft with
  an HTML part or an attachment refuses a send.
- **Classifier and decision tables.** Every escalation, mode and override
  (including an `allow` override meeting an escalated call), allow-list, hidden
  label (search, get, modify, reply, quote), limit, posture (including standing
  admission in voice), principal, taint and standing-admission combination, each
  proven by a mutation.
- **Send binding.** Edited approval refused; the `send_message` input equals the
  fields shown, and never names a `draftId`; the digest reserved before
  dispatch; a send whose outcome is unknown leaving it pending and a second
  send refused; `draft.save` on a locked draft
  refused; locks cleared at start; a race between a pending send card and a model
  `draft.save`.
- **Calendar.** Update classified on the resulting event; explicit recurrence
  scope; every calendar write asking; etag change after the card refusing;
  handles resolving only within their session.
- **Hidden labels.** Search, get, modify, trash, reply and quote on a hidden
  thread or message, each refused.
- **Credential isolation.** `filterSubprocessEnv` admits no `BRAIN_UI_GOOGLE_*`
  or `BRAIN_GOOGLE_*` name, and not the key secret, for any audience or operator
  extra; the token file is never written unencrypted; the native hosted-app
  proof in §10.
- **Read approvals.** A read Google asks about raises one card; it offers every
  choice in Google's order, an unknown one under Google's label or its value; the selected
  value reaches the fake server unchanged; Deny, and a voice turn without a
  grant, return `approval_denied`; the model never sees the request; a `google` request never
  lands in `toolAutoAllow`. A grant answers only its operation and lapses on each
  of its limits; a search's own thread reads are answered and a model's thread
  read is not; every request answered without a card is shown once.
- **Disconnect and revocation.** Every seeded host store is listed for what
  survives disconnect; a marked chat is deleted unless kept, a kept chat
  survives byte-identical, an unmarked chat is untouched; a revocation restricts
  only its account and survives a restart.
- **End to end.** Through the real WebSocket handlers for both backends, as
  `ws-github.test.ts` does: one card with the exact payload; decline and stop;
  record before execute; one invocation; taint before text; routing refusals
  and fact-independent policy denials sending Google nothing, pre-reads
  included; voice refusing a needed card; a non-owner refused; a session
  allowance admitting the next tainted reversible call and nothing else.
- **Provider history.** The Claude and pi guards cover sessions with the Google
  tools: roster and append byte-identical across turns.
- **Live shape check (maintainer-run, read-only).** A read-only check runs each
  read operation against a real account with read-only scopes and compares the
  answers with the fixtures and the codecs. Its report stays local and is
  deleted before access is revoked, and within 30 days in any case. A PR or an
  issue publishes only matches with the public reference and design
  consequences. It gates every landing. Live writes are proven on a disposable account
  only, as a `needs: human` step.

## 12. Delivery

Two epics. Each is built on integration branches and lands on `main` in
increments, so every landing is a reviewable PR and nothing waits for a whole
epic. Until a brain's policy has a `google` block the features are off, but from
G1b every interactive session carries the tools and the brief line.

### Gmail

These are delivery targets. G2 combines the engine, cards and allowance
management with the hosted and standalone MCP write implementations in #4213/#4214.

| Landing | Contents |
| --- | --- |
| G0 (docs, straight to `main`) | This plan; the decision record of the 2026-11-17 rulings and of the remaining questions once ruled; the integration-branch rule in `docs/process/github.md`; the epics' track mapping in `scripts/github/sync-project.ts`. |
| G1a: foundation, no roster change | A read-only spike against Google's MCP servers (#5122); this plan and the decision record amended for the transport and the data rules (#5123); catalog, classifier, address parsing, structured projections; policy block, decision function and `brain policy check`; the MCP transport with its request layer, allow-list, approval retry, Gmail read codecs, fake MCP server and the test-guard refusal; the token file, credential isolation and the native proof. |
| G1b: Gmail reads | The six Gmail tools on both backends (write slots reserved for #4213/#4214); provenance (`google_result` taint, structured discharge), routing and the brief line; the `google` permission kind for Google's read approvals, its host relay and its card (#5208), the read session grant and the answered line (#5215); `brain google status`, `connect` through OAuth PKCE (with the scope proof on a disposable account) and `gmail` read commands; the Gmail result components; the chat marker and `brain google disconnect` (#5124); Activity without Google values (#5125); the note rule (#5126); the training warning (#5127). |
| G2: writes | The write engine (the `google` card kind's mail payload, ledgers, recording, locks, session allowances, remembered approvals, journal effect class); Google's approval requests on writes (#4211); listing and revoking remembered approvals (`brain google approvals` and `revoke`, a minimal Settings list) and session allowances (on the session); reversible Gmail writes with inverses; the send path and trash; the card's design and components; the trash-inverse proof; standalone reversible writes; the hourly inverse prune and the disconnect purge across G2's stores (#5128). |
| G3: undo and settings | Undo from the journal; the full Settings panel, with disconnect and the training confirmations; hosting and security docs, with the data disclosure. A privacy and Limited Use statement template ships in brain-hosting-template. |

### Calendar

C1 (calendar operations and codecs over the Calendar MCP server, the three
Calendar tools, calendar reads with both views and handles, the calendar result
components, `brain google calendar` read commands and an optional calendar
section in `brain briefing`) needs only G1: its common work can start from
`main` once G1a has landed, and its tools follow G1b. Calendar reads relay
Google's approval when it asks, and reuse G1b's read card. C2 (calendar writes, each behind a
card, and the event card) needs G2's write engine and lands after it.

### Branch mechanics

The maintainer chose integration branches on 2026-11-17. The repo's merge helper
(`scripts/merge/integrate.ts`) admits only `main`-based candidates (`An open ordinary exact-main candidate is required`,
`scripts/merge/merge-gates.ts`), while CI's candidate proof and the review receipt
accept any base. G0 records this as a ruled exception to the stack rules in
`docs/process/github.md`:

- **Task PRs** target the increment's integration branch (`feat/<epic>-gmail-g1a`,
  and so on). Each runs `bun run check:pr --base origin/<integration branch>`,
  carries its own failing-first and mutation receipts, gets hosted CI on its own
  base, and, when it touches a core package, a recorded independent review. It is
  squash-merged by hand after reading back its checks and says `Refs #N`: closing
  keywords only fire on the default branch.
- **Syncing `main`** into an integration branch goes through a PR, so CI runs on
  the merge (push CI runs only for `main`); a conflicted sync gets a fresh review.
  The hot files are `sdk-options.ts`, `ws/bridge.ts`, `protocol.ts`,
  `governance-policy.ts` and `subprocess-env.ts`.
- **A landing** is an ordinary `main` PR from the integration branch, through
  `integrate.ts confirm` and `merge`: complete selected hosted proof, the native
  credential proof, the provider-history guards, a fresh live shape check
  published only as public-reference matches and design consequences,
  a recorded independent review of the whole landing diff, the `CONTRACT:`
  prefix, changesets, `Closes` for every task it completes, and release
  milestones on the PR and each issue.
- After a landing, the next increment's integration branch starts from `main`.

## 13. Later services: Contacts and Tasks

Not filed yet; the foundation must not exclude them.

| Operation | Base | Escalates when |
| --- | --- | --- |
| `contacts.search`, `.list`, `.get`, `contacts.other.search` | read | — |
| `contacts.create` | reversible (inverse: delete) | — |
| `contacts.update` | reversible (inverse: restore snapshot, etag) | the contact is shared or from the directory; it changed since brain-kit recorded it |
| `contacts.delete` | irreversible | — |
| `tasks.lists.list`, `tasks.list`, `tasks.get` | read | — |
| `tasks.add`, `.update`, `.done`, `.undo`, `.move` | reversible | the list is shared |
| `tasks.delete`, `tasks.clear` | irreversible | — |

Contacts are other people's personal data, so contact reads have no structured
view beyond ids and counts, and taint like mail reads. Task titles are the
owner's own text unless the list is shared. Each service needs a Google MCP
server, because the Addendum rules out direct REST for a tool an agent drives
(§8).

## 14. Rulings and open questions

### Rulings (maintainer, 2026-11-17)

1. **Taint.** A read whose result is composed only of host-validated structured
   values (§6) does not taint. Everything else stays strict: content reads taint,
   and in a tainted session every write asks unless the owner grants a session
   allowance on a reversible card. Own-account reversible Google writes are not
   outward actions under G5: they may run without a card under policy `allow`
   or a remembered approval in an untainted session, or under a session
   allowance in a tainted one. Irreversible Google calls remain outward and
   always ask. G0's decision record states this amendment to G5 and G6 in so
   many words.
2. **Transport.** *Superseded on 2026-11-28 (below).* It chose gog for every v1
   operation behind an operation-level boundary.
3. **Branches.** Integration branches per landing increment, recorded in G0 as an
   exception to the stack rules.
4. **Standalone.** Reads and reversible writes; reversible only under
   `standalone.reversible: allow`; irreversible never.
5. **Label names.** Every label name in the account's label list counts as
   structured, length-capped with control, bidirectional and zero-width
   characters escaped; app-created names are accepted residual risk.
6. **Voice.** Voice never grants: a needed card refuses in voice posture, as
   GitHub writes do. A call standing admission already admits runs in voice,
   including under a session allowance the owner granted on screen.

### Transport (maintainer, 2026-11-28)

The [decision](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7237568741)
replaces ruling 2: the UI server calls Google's Gmail and Calendar MCP servers
itself, with an OAuth client flagged for an AI-powered agent and a host-owned
refresh token, behind the same operation-level boundary (§8). The send card
binds the exact input of `send_message` (§4). Every calendar write shows a card
(§4). gog and `gwscli` are rejected, and nothing gog-backed lands on `main`.

### Google data (maintainer, 2026-11-30)

The [rulings](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7271015119)
on the [data-rules plan](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7270407547)
are ruling 7 in the decision record: readings U1–U5 and the L1–L3 line are
binding; chats have no clock expiry and the owner may keep chosen chats on
disconnect; a Google result reaches a model backend or voice provider after a
warning the owner confirms per recipient and account; a definite revocation
restricts the account and purges after the owner confirms; a whole mail body
enters a note only on the owner's explicit request; a note's source line fields;
a privacy and Limited Use statement template; and design knowledge from the
public reference is not Google Technical Information. Those are that comment's
Nov 30 R0, Q6–Q8, Q11–Q13, Q15 and Q16, whose codes are its own, not this
section's.

### Read approvals (maintainer, 2026-12-02)

The [ruling](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7344179609)
is ruling 8 in the decision record: the owner answers Google's approval of each
read on a card that also offers Google's persistent choices, and this ships in
G1b. Writes are unchanged.

The [amendment](https://github.com/schlessera/brain-kit/issues/4201#issuecomment-7349504738) of the
same day adds brain-kit's session grant (§7), answers a search's own thread
reads under the search, skips the read for a hit that lists its whole thread
(§5), and shows each request answered without a card (§9).

### Open, with the default the epics assume

- **Q2. Remembered irreversible approvals** ("always allow sending to
  penelope@example.com"). *Default: none in v1;* every irreversible call shows a
  card.
- **Q5. Card-less writes under G2.** *Default: route them as recipient `google`.*
- **Q9. Principals.** *Default: owner only in v1.*
- **Q10. Connecting.** *Default: operator shell connect (`--remote`) in v1,* an
  in-app OAuth flow later.
- **Q11. Read scoping.** *Default: ship `hidden_labels` and document that read
  mail reaches the model provider.*
- **Q12. Undo.** *Default: record inverses from G2, ship undo in G3.*
- **Q14. Attachments.** *Default: none outbound in v1, metadata only inbound.*
- **Q16. Policy placement.** *Default: a top-level `google` block beside `apify`,*
  since it governs reads and reversible writes as well as outward ones.
- **Store mechanics no ruling names.** *Default: the 2026-11-30 plan's store
  table (§10).* Activity keeps only a byte count and a marker, and Google spans
  at most 30 days (#5125); inverses and snapshots are pruned hourly after 7 days
  (#5128), a trash inverse included, an `unknown` inverse (#5577) and a write or
  undo still in flight excepted; the
  common ledger has no expiry and is deleted per account on disconnect (#5128);
  the live tool catalog is held in
  memory only, discarded or refreshed within 30 days and cleared on disconnect
  (#4205); test fixtures are hand-written (#4205); provider copies, backups,
  exports and note history are disclosed and listed by disconnect (#5124,
  #4219). Ruling 7 binds what these must achieve: user data deleted on
  disconnect, except the chats the owner keeps and a note body the owner
  approved; Google Technical Information kept at most 30 days.
- **A `viewUrl` that holds an address on a note's source line.** A draft's
  `viewUrl` contains an address (§8). *Default, applied by #5126: an
  address-bearing `viewUrl` is left out; `threadId` and the message `id` stay.*
- **Google's approval on a terminal.** *Default (#4208): the standalone CLI
  shows Google's choices on the controlling terminal and declines without one.*
- **Account identity.** *Default (#4208): the `openid` and `email` scopes and a
  validated ID token name the account.* The identity-scope connect awaits live
  proof.
- **A card-less write that Google asks about.** *Default: the host denies the
  request and the call reports that Google required a confirmation brain-kit did
  not show (#4211).* Whether it should escalate to a card instead waits until
  Google's approval on writes is checked on a disposable account.

### Not yet checked

What the spike left open, with where it is settled:

- whether an Always choice stops later prompts (the first real use, #5208);
- whether Google asks approval for writes, and the write tools' input limits (a
  disposable account, #4211, #4920);
- which of `gmail.modify` and `gmail.compose` the write tools need (#4208, the
  write issues);
- whether the default search view carries `messageCount`, without which every
  hit is read, and in which order it lists a thread's messages (#4553);
- how a reply draft carries the quoted original (#4213, #4214);
- where a draft's attachment flag comes from (#4203);
- whether a stored `viewUrl` still opens its message (#5126);
- how long a refresh token lives;
- `suggest_time` with attendees other than the owner (the Calendar issues).
