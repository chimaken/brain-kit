# Integration contract — CLI

Authoritative component of the [integration contract](../integration-contract.md).
Its [shared scope and versioning policy](../integration-contract.md) apply to every section below.

## Google commands (additive, 0.46.0, #4208)

`brain google status`, `connect [address] [--credentials FILE]
[--remote [--auth-url URL]] [--write]`, `disconnect [--yes]` and
`gmail search|read|labels` return
`{ ok: true, operation, data }` or
`{ ok: false, operation, error: { code, reason, message } }` with `--json`, and
exit `0` or `1`; `disconnect` exits `1` unless its `data.status` is `complete`. A Gmail write's refusal may add `partial` (a modify that
stopped part way) or `draft_id` (a draft write whose outcome is unknown, or
whose undo record could not be kept)
([below](#gmail-write-command-availability-4213-4214)). Without `--json`,
successes print the data and refusals print the message on stderr. OAuth URLs go to stderr; automatic answered-approval
lines go only to the controlling terminal and print nothing without one.
Human and JSON output escape C1 controls, Unicode formatting characters and
U+2028/U+2029 as JSON-compatible Unicode escapes, preserving parsed values.

`gmail modify` and `gmail draft create` run over the MCP write tools under
`google.standalone.reversible: allow` (#4213, [below](#gmail-write-command-availability-4213-4214)).
Send and trash are irreversible and refuse with
`policy_denied/standalone_irreversible` before credential access or storage
(#4214); `gmail draft delete` is no command.

`status` is local and reports `{ state: "available" | "unavailable", reason,
boundary, statement, home, token, account, scopes, connectedAt, revocation,
disconnect, policy }`:

- `home`: `{ path, source, exists, ok, reason, hostCheck }`. Existence is
  independent of validity. `hostCheck` is `"not_checked"` for a host home,
  otherwise `null`; only the server checks worker masks, mounts and boot-time
  home identity. `ok` reports the CLI placement and permission check only.
- `token`: `{ path, present, opens, reason }`. A failed home check stops token
  inspection (`present: false`, `opens: false`, reason names the home failure).
- `account`: `{ email, subject? }` from the sealed record, or `null`.
- `scopes`: `{ granted, required, missing, broader, write, warning }`; `granted` is
  `null` when the record could not be opened. `email` and Google's
  `https://www.googleapis.com/auth/userinfo.email` compare as the same scope.
  `missing` compares `granted` with the reads' `required` set and makes reads
  unavailable. `broader` compares it with what `connect --write` asks for, so
  the Gmail write scope is never broader, and produces a warning. `write`
  (#5518) is `true` when `granted` holds
  `https://www.googleapis.com/auth/gmail.modify`, `false` when it does not,
  and `null` when `granted` is `null`.
- `connectedAt`: the record's connection timestamp, or `null`.
- `revocation`: `{ cause, at, kept }` when the account is restricted after a
  definite revocation (since 0.46.0, #5124), else `null`. `cause` is
  `refresh_refused` (Google refused the stored grant's refresh as revoked,
  including the refresh a call's HTTP 401 with `invalid_token` sets off) or
  `record_unreadable` (a kept record is present but cannot be read, which
  restricts too). `at` is when the refusal was kept, or `null`; `kept` says
  whether it outlives the process. The record lives beside the token file
  (`revocation.json`, holding a digest of the grant, never a token), so the
  host and the CLI read the same one. A restricted account reports reason
  `revoked`, and reads refuse `unavailable` / `revoked` before any request.
  Connect removes the record; a record for another grant restricts nothing.
- `disconnect`: `{ phase, cause, at }` while a disconnect is kept in the home
  (since 0.46.0, #5571), else `null`. Disconnect, the CLI's or the server's,
  writes it before it revokes anything (`disconnect.json`, content-free); the
  purge never removes it, and only a completed connect does. While it is
  there, readable or not, the reason is `disconnected` and reads refuse
  `unavailable` / `disconnected` before any request, whatever the home still
  holds. `phase` is `started` (the disconnect did not reach its end) or
  `ended`; `cause` names a step that did not finish (`revocation_failed`,
  `token_not_removed`) or is `null`. A record that cannot be read is `{ phase:
  null, cause: "record_unreadable", at: null }`.
- `policy`: `{ status, enabled, account, services, read, standalone_reversible }`.

An identity different from `policy.account` reports `account_mismatch` and
refuses reads before any request. `statement` explains the standalone shell
boundary, or the unchecked host rules. Status never contacts Google or
evaluates repository configuration.

`connect` runs Google's Desktop OAuth flow with PKCE (`S256`) and stores the
token sealed with the selected key in the selected home (`connectGoogleOAuth`,
`packages/core/src/lib/google/oauth.ts`).
It succeeds with `{ account, scopes, home, connectedAt }`, where
`account` is the verified address and `scopes` is the granted set. It requests
Gmail read-only, `openid` and `email`, and only the planned Calendar read scopes
when that service is enabled. Since #5518, `--write` requests the same scopes
plus `https://www.googleapis.com/auth/gmail.modify`, the one scope every v1
Gmail write tool accepts. Scopes missing from the requested set
(`scopes_missing`, whose message names them) or beyond it (`scopes_broader`),
invalid ID-token claims or another address refuse without storing a token. A
kept revocation and a kept disconnect stay in force until the new connection
is published (since #5571): connect stores the token, checks the home again
and publishes the new connection marker, and only then removes the revocation
and, last, the disconnect. A connect that fails at any of those steps leaves
Google closed, and the next connect completes it. That holds whatever records
the home keeps (since #5594): from the moment connect starts replacing the
token until it publishes the new marker, Google is closed for whichever grant
the token file holds, so `status` reports `connect_incomplete` unless another
reason already makes Google unavailable, and reads and writes refuse
`unavailable` / `connect_incomplete` before any request. A record it cannot
remove refuses `revocation_record` or `disconnect_record`, and a home that
fails its check again once the token is stored refuses with that check's
reason; in each the new token was stored, and the message says so. A
`--remote` attempt is finished with the same `--write` choice; a finish that
requests another set refuses `pending_changed`. A missing client answers
`credentials_required`; `--credentials` accepts only Desktop `installed` JSON.
A reconnect may reuse the client in a record that opens. An invalid connect
address answers `invalid_input` / `account_invalid`. An account mismatch
names the returned and expected addresses. Failed exchanges report only an
RFC 6749 §5.2 error code when present, never the description or other fields.

Google `approvals` and `revoke` use `BRAIN_GOOGLE_LEDGER`, an explicit absolute
path of the server's shared private ledger outside the brain. An unset value
refuses with `unavailable/ledger_unset`; an invalid or unreadable ledger with
`unavailable/ledger_unavailable`. These commands do not resolve a Google home.
Their `brain_id` is the shared opaque digest of the canonical root.

`connect --remote` succeeds with `{ state: "pending", account, home, expiresAt }`.
`--remote --auth-url URL` consumes the sealed attempt and exchanges the pasted
redirect's code after validating its state. Pending attempts expire after ten
minutes and are single-use on success or refusal (`pending_missing`,
`pending_expired`, `pending_invalid`, `state_mismatch`). No code, token,
verifier or client secret is returned.

Read operations are `gmail.search`, `gmail.thread.get`, `gmail.message.get`,
`gmail.draft.get` and `gmail.labels.list`. They go through Google's hosted
Gmail MCP server, as the host's reads do (`createStandaloneGoogle`,
`packages/core/src/lib/google/standalone.ts`). Their data uses the host's read
projections, with `kind: "search" | "thread" | "message" | "draft" | "labels"`
and `view: "content" | "structured"` (default content; labels always
structured). Policy and hidden-label decisions are shared with the host.
While any label is hidden, a target-dependent failure of a search hit's thread
read omits only that hit, as described in the
[host's hidden-label rules](mcp.md#host-gmail-tools-additive-0460-4207).
Account unavailability, rate limiting and local input or catalog refusal
still fail the page; with no hidden labels, search behaviour is unchanged.
When a successful search omits unreadable hits while labels are hidden, one
owner-facing line on stderr reports their count and host-owned codes/reasons,
without target ids or mail text. This diagnostic is absent when nothing was
omitted or no labels are hidden; `--json` stdout stays identical to the empty
or visible-only page.
Search returns one page, `next_cursor: null`; supplied cursors refuse with
`invalid_input` / `cursor` because host cursors require a server conversation.
Google approvals use the controlling terminal; without one a request ends as
`approval_denied`, without retry. A search's own thread requests are answered
Allow once and reported only on the controlling terminal. Prompts preserve
message lines, escape untrusted controls, run one at a time and decline after
five minutes without an answer. Policy refusals use `policy_denied`;
missing credentials use `unavailable`; unreadable MCP shapes use
`transport_incompatible`. Standalone has no session taint.

`disconnect` (since 0.46.0, #5124) revokes the stored grant at Google's OAuth
revocation endpoint, then removes the token file and every other Google file
connect and the session leave in the home: the connection generation, a pending
remote attempt, a kept revocation and interrupted writes' temporary files
(`purgeGoogleHome`, `packages/common/src/google/token/purge.ts`). It removes
them even when the revocation fails. Before it revokes, it keeps the
disconnect in the home (since #5571; `disconnect` above), so every later
command refuses until a connect completes, even when the token file could not
be removed; the purge leaves that record. Without `--yes` it shows the account, the
files and what it cannot reach on the controlling terminal and runs only when
the owner types `yes`; without a terminal it refuses `invalid_input` /
`confirmation_required`, and a declined prompt refuses `approval_declined` /
`declined`, both changing nothing. A host home (`BRAIN_UI_GOOGLE_HOME` set)
refuses `unavailable` / `host_home` and is left untouched: the server's chats
and stores are out of the CLI's reach, and the server's
[disconnect action](http.md#google-disconnect) purges them. It succeeds with
`{ status, account, home, revocation, token, intent, removed, failed, stores, unreachable }`:

- `status`: `complete`, `revocation_failed` (the home is empty, but the grant
  may still stand at Google) or `partial` (a file could not be removed, a
  store could not be emptied, or the disconnect could not be kept in the home:
  `intent` is `failed`).
- `revocation`: `{ state, reason, manualStep }`. `state` is `revoked`,
  `already_invalid` (Google answered 400 `invalid_token`), `already_revoked`
  (Google refused this grant's refresh, as a readable kept record or this
  process saw it, so nothing is sent), `no_token` or `failed`. A kept record
  that cannot be read still restricts reads, but it proves nothing about the
  grant at Google, so disconnect revokes the grant as any other. A failure's `reason` is `revoke_unavailable` (network, timeout, 429
  or 5xx), `revoke_refused` (any other answer) or the reason the token could
  not be opened; `manualStep` then names Google's account connections page,
  where the owner removes the access by hand. Otherwise both are `null`.
- `token`: `removed`, `absent` or `failed`. `removed` lists the names removed,
  `failed` each `{ name, code }` that could not be, with an error code only.
- `intent` (since #5571): `kept` when the disconnect is kept in the home,
  `failed` when it could not be written (then `status` is `partial`, and only
  the token file's removal keeps later commands from Google), or `null` when
  there is no home to keep it in.
- `stores` (since #5128): `[{ store, outcome: "purged" | "failed" }]`, the
  ledger stores it empties for the account after the home's files. With
  `BRAIN_GOOGLE_LEDGER` set it is `google_standalone_inverses`: every inverse
  the standalone writes recorded for the address the token named, lower-cased,
  whatever its state or expiry, an `unknown` one included (every one when the
  token did not open). It takes the writes' lock before it looks for the
  ledger, so a write that holds it, the ledger's first write included,
  finishes first, and one that takes it later refuses
  ([below](#gmail-write-command-availability-4213-4214)). Another account's
  stay, and so do the host's remembered approvals and sent digests, which the
  server's disconnect purges. A ledger still missing under the lock holds
  none; the lock's file beside it, and their directory, are created if
  missing. Without `BRAIN_GOOGLE_LEDGER` it is
  empty: a ledger it does not name is out of its reach. The confirmation lists
  the same stores.
- `account`: the address the removed token named, or `null` when it did not
  open. `home` is the home's resolved path.
- `unreachable`: `provider_copies`, `backups`, `exports`, `note_history` and
  `command_output` (what `brain google` printed or the owner saved).

The selected home is `BRAIN_UI_GOOGLE_HOME` when set, otherwise
`BRAIN_GOOGLE_HOME`, otherwise `$XDG_DATA_HOME/brain/google` (absolute XDG
paths only), otherwise `~/.local/share/brain/google`. The host key is
`BRAIN_UI_GOOGLE_TOKEN_KEY`; the standalone key is `BRAIN_GOOGLE_TOKEN_KEY`.
Both require at least 32 characters. Host-home connect requires the same key
as the server and an already existing home (`home_missing` otherwise);
only standalone connect creates a missing home. The server fixes its worker
masks and the home's identity at boot and checks the home's placement on every
use, so its status is authoritative for a host home. `brain doctor` retains the `google-home`
placement check: the standalone home must be private and outside every brain
repository. `BRAIN_GOOGLE_ROOT_UID` can declare the uid root's ancestors show
as inside a user namespace.

## External compute (additive, 0.45.0, #3107)

`brain compute` exposes the [external compute](../decisions/external-compute.md)
operation set. The CLI and the [`brain_compute_*` MCP tools](mcp.md#external-compute-tools-additive-0450-3107)
call one core implementation (`createComputeOps`,
`packages/core/src/lib/ops/compute.ts`) and print the same envelopes.

```
brain compute health [--provider ID]
brain compute plan --provider ID [run options] -- COMMAND [ARGS...]
brain compute run --provider ID [run options] [--detach] -- COMMAND [ARGS...]
brain compute status JOB
brain compute cancel JOB
brain compute collect JOB
brain compute abandon JOB --confirm
brain compute reconcile
```

Run options: `--provider ID` (required; no instance is a default), `--cwd
PATH`, `--env NAME=VALUE` (repeatable; non-secret values only),
`--source PATH` (repeatable, repository-relative), `--artifact
PATH[:MAX_BYTES]` (repeatable; default cap 1 MiB), `--lease SECONDS` and
`--retain`. `--retain` (MCP `retain: true`) is refused with `policy_denied`
unless the instance sets `retainOnRelease`; a job may only narrow retention,
so `retain: false` is always allowed. A retained job holds one of its
instance's `maxConcurrent` slots until its `retainedUntil` has passed. The
command and its arguments follow a bare `--`. A flag a verb
does not take is a usage error, and no flag names a caller: the caller is
`{ kind: "cli", principal: <operating-system user> }`. A job is addressable
only by the caller kind and principal that started it, so a job started
through MCP is `job_unknown` here and the reverse.

`abandon` and `reconcile` are CLI-only operator verbs. `abandon` accepts an
unresolved `uncertain` outcome and needs `--confirm`; `reconcile` visits every
unfinished job of this brain that no live process holds.

**Envelopes.** Every verb prints one JSON document in machine mode.

| Verb | Success |
| --- | --- |
| `health` | `{ ok: true, enabled, instances: [{ id, provider, status, reason, capabilities }] }`. `status` is `ready`, `provider_unknown` or `provider_unavailable`; `provider` and `capabilities` are `null` when the instance does not resolve. Without a `compute` key: `{ ok: true, enabled: false, instances: [] }`. Allocates nothing. |
| `plan` | `{ ok: true, plan: { instance, provider, lease: { seconds, releaseAllowanceSeconds }, source: { files: [{ path, sha256, bytes }], hash }, artifacts: [{ path, maxBytes }], estimate: { usd, basis }, retain, slots: { used, max } } }`. No effect. |
| `run`, `status`, `cancel`, `abandon` | `{ ok: true, job: Job }` |
| `collect` | `{ ok: true, job: Job, output: { stdout, stderr, truncated }, artifacts: [{ path, status, bytes, sha256, file }] }`. `stdout` and `stderr` are at most 64 KiB each, `null` when nothing was stored; `file` is the artifact's path in the host compute state directory, `null` unless collected. |
| `reconcile` | `{ ok: true, visited: [{ id, state, cleanup }], skipped: [{ id, reason }] }` |

`Job` is `{ id, instance, provider, state, createdAt, updatedAt, lease: {
seconds, deadline }, source: { hash, files }, exit, artifacts, cleanup: {
state, retainedUntil, lastError }, cost, cancelRequested, uncertain,
terminal, blocked, settled }`. Times are ISO 8601 UTC. `id` is an opaque `cj_` handle,
never a vendor id. `state` is one of `admitted`, `allocating`, `staging`,
`running`, `collecting`, `releasing`, `uncertain`, `succeeded`, `failed`,
`cancelled`, `expired` or `abandoned`. `exit` is `null` or `{ code, signal,
reason }` with `reason` `exited`, `signal`, `oom`, `provider_error`, `killed`
or `unknown`. `artifacts` is `[{ path, status, bytes, sha256 }]` with `status`
`pending`, `collected`, `missing`, `too_large` or `not_collected`.
`cleanup.state` is `none`, `pending`, `released`, `release_failed`, `retained`
or `unknown`, kept apart from `state` so a failed release never reads as
success. `cost` is `{ estimate: { usd, basis: "ceiling" | "none" }, actual: {
usd, coverage: "complete" | "partial" | "unknown", source: "provider" | "none"
} }`; an unknown amount is `null`, never `0`. `uncertain` is `null` or `{
step, reason }`, `terminal` is `null` or `{ state, at, reason }`, and
`blocked` says why this visit could not advance a job no live process holds
(its instance is unavailable or was reconfigured), else `null`. `settled`
(additive, #3108) is `true` once no visit will change the job: it is terminal,
its cleanup is final and its cost has settled against the caller's budget; a
job that ended with its reservation still open is not settled. No sandbox or
command id, environment value or credential appears in any envelope.

**Refusals** print `{ ok: false, error: { code, message } }` and allocate
nothing. `code` is one of `compute_disabled`, `provider_unknown`,
`provider_unavailable`, `capability_unsupported`, `lease_required`,
`policy_denied`, `approval_required`, `source_refused`, `budget_exceeded`,
`concurrency_exhausted`, `accounting_unavailable` or `job_unknown`; `message`
is prose. `plan` and `run` read the brain's
[governance policy](../supported-inputs.md#governance-policy) and apply its
`providers` rules with the instance id as recipient; an invalid policy file
refuses them with `policy_denied`.

**`run`.** Attached by default: after the command starts, the CLI advances
the job through `status` with backoff (250 ms rising to 5 s) until it has
ended and its cleanup is no longer `pending` or `release_failed`, giving up
three visits after the job ended, and prints only the final envelope.
SIGINT and SIGTERM are handled from before admission: the first one cancels
the job, as soon as it has started when it arrives during allocation, staging
or start, and prints the `cancel` envelope, whose `cleanup.state` says
whether release was confirmed. A second one leaves at once with exit `130`
(SIGINT) or `143` (SIGTERM), naming the job on stderr, or pointing at
`brain compute reconcile` when no job was recorded yet. In human mode the job
id is printed on stderr as soon as its record exists; machine mode still
prints one final envelope on stdout. `--detach` prints the `run` envelope
once the command has started.

**Exit codes.** `0` success; `1` a usage error or a refusal; `2` an internal
failure, an attached run that could not advance its job (`blocked`), or a
`run` whose job ended with its cleanup not confirmed (`pending`,
`release_failed` or `unknown`: a sandbox may still be running; stderr points
at `brain compute reconcile`); `3` an attached or detached `run` whose job
ended in a state other than `succeeded` with its cleanup confirmed; `130` or
`143` a second SIGINT or SIGTERM during `run`. `status`, `cancel` and
`collect` exit `0` whatever state they report.

## Apify operations (additive, 0.45.0, #3162)

`brain apify` runs the ten fixed Apify operations the core MCP server's
`brain_apify_*` tools and both chat backends also call
([index](../integration-contract.md#apify-operations-through-the-cli-mcp-and-both-chat-backends-additive-0450-3162),
[the contract](../decisions/apify-capability.md#selected-stable-machine-operations)).
Like `brain policy`, it reads the governance policy as data and never loads
brain configuration or executes repository code.

| Command | Operation input |
|---|---|
| `brain apify discover <words…> [--limit N]` | `{ query, limit? }`: the words joined by single spaces, at most 6 words and 80 characters, no addresses, links or long numbers; `limit` 1–10, default 5 |
| `brain apify inspect <candidate>` | `{ candidate }` |
| `brain apify prepare <candidate> --input <json> --max-charge-usd <usd>` | `{ candidate, input, max_charge_usd }`: `input` a JSON object, the cap positive and at most 1,000,000 |
| `brain apify run <proposal>` | `{ proposal }` |
| `brain apify status <run>` | `{ run }` |
| `brain apify results <run> [--cursor C] [--limit N]` | `{ run, cursor?, limit? }`: `limit` 1–100, default 25 |
| `brain apify abort <run>` | `{ run }` |
| `brain apify availability [actor-id]` | `{ actor_id? }`: immutable Actor id, 1–64 alphanumeric characters |
| `brain apify approvals` | `{}` |
| `brain apify revoke <actor-id>` | `{ actor_id }`: immutable Actor id |

References are 1–64 characters and opaque. Every operation prints one
envelope and a newline, and exits `0` when `ok` is true and `1` when it is not:

```ts
type ApifyOperation = "discover" | "inspect" | "prepare" | "run" | "status" | "results" | "abort" | "availability" | "approvals" | "revoke";
type ApifyEnvelope =
  | { ok: true; operation: ApifyOperation; data: unknown }
  | { ok: false; operation: ApifyOperation; error: { code: ApifyErrorCode; reason: string | null; message: string } };
type ApifyErrorCode =
  | "provider_disabled" | "authentication_required" | "policy_denied" | "approval_required" | "proposal_stale"
  | "actor_unsupported" | "budget_exceeded" | "accounting_unavailable" | "result_expired"
  | "remote_outcome_unknown" | "upstream_incompatible"
  | "provider_unavailable" | "invalid_input";
```

`data` per operation:

- `availability`: `{ state: "unavailable" | "approval_required" | "ready", reason: string | null }`. Advisory only: checks provider, posture, limits, budgets and the optional Actor approval; starts no run and consumes no approval. Provider-only readiness does not imply approval of an unspecified Actor.
- `approvals`: `[{ actor_id, actor, approved_at, candidate }]`, scoped to this brain, principal and bound account. `approved_at` is Unix milliseconds. Additive in #3624, `candidate` is an opaque current-session reference accepted by `inspect`, so an approved Actor can be inspected and prepared without `discover`. It is `null` while the provider is unavailable; when more than 200 approvals exist, only the most recent 200 receive references. Older approvals remain listed with `candidate: null`. Listing starts no Actor and grants no execution permission; inspection retains discovery policy, routing and request checks, and execution rechecks the live approval and budgets. Like discovered references, later operations may evict the oldest beyond the session's 200-reference bound.
- `revoke`: `{ revoked: true }`, idempotently removes that Actor's remembered approval.
- `discover`: `{ candidates: [{ candidate, actor, title, description, developer, pricing_model, deprecated }], untrusted: true }`.
- `inspect`: `{ candidate, actor_id, actor, title, description, build_id, build_number, build_tag, memory_mbytes?, schema_sha256, pricing_sha256, permission_level, pricing, input_fields, input_types, input_shape, secret_fields, required_fields, profile_id, eligibility: { executable, reasons }, readme, untrusted: true }`.
  `input_types` maps each top-level property to its declared JSON types, or null for a missing or unsupported declaration. A null map means the build supplied no property map. The list describes types only. The optional `input_shape` carries nested property types, required children, array items and the declared `oneOf`, `anyOf` and `allOf` branches. Its `limited` flag reports a size or depth cutoff or an omitted schema construct such as a reference. Actors may impose further constraints.
- `prepare`: `{ proposal, review, admission: "grant" | "ask", expires_at }`; `review` is what an approval shows.
- `run` and `status`: `{ run, state, results: { available, partial, expires_at, bounded_cursor? }, abort, remote_outcome_unknown, warnings }`.
- `results`: `{ run, items, next_cursor, truncated, partial, warnings, untrusted: true }`.
  A read without a cursor, or with an ordinary result cursor, returns whole items up to the run policy limits. Pass the optional `results.bounded_cursor` from this run or its status to opt into pages that bound the compact item array to 24,000 UTF-8 bytes. Continue with the returned cursor. A single large item within the transport limit is returned as `item_fragment: {offset, start_byte, total_bytes, json_text}`. Join that item’s JSON text in order. The signed cursor binds each continuation to its run and item contents. A multi-item response above the transport limit returns `dataset_response_too_large`. In bounded mode at limit 1, an oversized dataset response returns no content, an omission warning, `truncated: true` and a cursor past that offset if the policy permits it.
- `abort`: the run view plus `outcome`: `requested`, `confirmed`, `unresolved` or `not_needed`. No outcome means nothing was charged.

The last two codes are additive to the contract's list. `provider_unavailable`
means the Apify API could not be reached or verified, so nothing was admitted.
`invalid_input` means the operation's own checks refused the input before
anything was sent. `reason` is a short machine string (`not_enabled`,
`discovery_denied`, `no_grant_surface`, `day_usd` and the like) that may grow;
`message` is fixed prose that never carries a token or upstream text.

The process is a standalone operator: it uses its own `APIFY_TOKEN`, and the
shared ledger at `BRAIN_APIFY_LEDGER` (an absolute path; the server opens the
same file, by default `DB_PATH.apify-ledger.sqlite`). Without the ledger every
operation refuses as `accounting_unavailable` before anything is sent. The
principal is `local`. `--session <name>` (1–64 letters, digits, `.`, `-`, `_`;
default `default`) names the conversation the references belong to, and its
UTC day is the turn that turn-scoped limits count. Candidates and proposals
live in the ledger, so a later invocation of the same session can use them;
another session cannot. Nothing is ever asked on stdin: a run is admitted only
by a remembered Actor approval for the `local` principal, else it refuses as
`approval_required`. `brain apify account [confirm <account-id>]` prints the
bound account's status and lets the operator confirm a changed account; it
never prints a token. A usage error exits `1` with a message on stderr and
nothing on stdout. Inside a chat worker neither variable is present, so a
shell-issued `brain apify` refuses.

## Maintenance worker output allowance (additive, 0.45.0, #3357)

A maintenance worker's launcher may set `BRAIN_WORKER_OUTPUT_ALLOWANCE` to
JSON `{"bytes":N,"setting":"NAME"}`: the size of the worker's private writable
output stage and the host setting that controls it. A malformed value is
ignored. When `brain maintain`'s git packing runs out of space, its `git` step
`result` begins `FAILED — no space:` and names the starting headroom of the
filesystem holding `.git`; with the variable it names the output stage, the
allowance in bytes and the setting instead. `brain storage pack --json` now
reports `reason: "no_space"` for git's own `Out of diskspace` wording too. No
JSON shape changes; the exit code stays `2`. It is a launcher input, not an
operator setting.

## Agent runner unavailable in a maintenance worker (additive, 0.45.0, #3243)

A credential-free maintenance worker, such as the one hosted `brain sync`
runs in, can log no agent in. Its launcher sets
`BRAIN_AGENT_RUNNER_UNAVAILABLE=1`, and the CLI then treats the configured
agent runner as absent, whatever the brain configures. Bare `brain sync`
whose run needs an agent launches nothing: machine mode reports
`agent: { invoked: false, reason: "no-runner" }`, the exit code is `run`'s
(`3` for a conflict left in progress, nothing pushed), and in both modes
stderr carries one line that begins `brain sync: agent judgment is
unavailable in hosted maintenance` and names the manual resolution
(`brain sync conflicts`, write and `git add` each file, `brain sync
conclude`, then `brain sync`). Without an agent runner outside such a worker,
the same line begins `brain sync: no agent runner is available`. Without the
variable, behaviour is unchanged. It is a launcher input, not an operator
setting.

A failed `claude` runner's error (`agent.error`, and the message on stderr)
now carries everything the CLI said about the failure, each part once: its
result text, the errors its result listed, and the end of its stderr, joined
with ` — `. Previously stderr was dropped whenever a result text was present.

## Withheld provider keys (additive, 0.44.0, #1666)

A governed or strict agent worker may lack provider keys the server holds. Its
launcher names them, never their values, in `BRAIN_WITHHELD_KEYS`
(comma-separated environment names). A key counts as withheld only while it is
named there and unset, or holds only the inference relay's placeholder
`brain-inference-relay-placeholder` (additive in 0.44.0, #1673: a relayed
Claude API-key turn keeps that placeholder under `ANTHROPIC_API_KEY`, and the
CLI never sends it to a provider). Without the variable, or for a key it does
not name, the CLI keeps its ordinary keyless behaviour and messages.

A command that needs a withheld key says so in a sentence that ends in one
token:

```text
[provider_unavailable provider=<name> capability=<capability> key=<VARIABLE> degraded_to=<fallback>]
```

- `provider` is the configured provider name (`gemini`, `gemini-flash`,
  `anthropic-haiku`, `jev`, `openai`), `[A-Za-z0-9][A-Za-z0-9._:-]*`.
- `capability` is `embeddings`, `completions`, `reranking`, `image` or `video`
  (`video` additive in 0.44.0, #1673: a relayed Gemini completion refused a
  video part, because the relay did not carry the Files upload lifecycle).
  Since 0.45.0 (#2738) the relay carries that lifecycle, so a relayed worker no
  longer reports `capability=video`; the value stays in the grammar.
- `key` is the withheld variable.
- `degraded_to` is the fallback used: `keyword_search`, `keyword_index`,
  `lifecycle_order`, or `none` when the command refused or had nothing to fall
  back to.

Where it appears: a `brain search` (and the `brain mcp` server's search)
`warnings` entry, a `brain index --embeddings` stderr warning, the
`brain process` usage error, the `brain image` error, and the missing-key
error of a built-in provider a command calls directly (`brain video watch`). `brain search` still
returns its keyword results and exits `0`; the refusals keep their existing
exit codes. The server records each distinct token in a tool result as a
`provider_unavailable` governance event ([HTTP](../http-api.md#governance-event-kinds)).
The wording before the token is prose and may change; the token's grammar and
values are the contract. New capabilities or fallbacks are additive.

## Provider relay (additive, 0.44.0, #1673)

`BRAIN_PROVIDER_RELAY_SOCKET` is the absolute path of a Unix socket the server
gives a governed or strict turn worker, and a credentialed maintenance worker,
on hosts it relays. The worker launcher sets it and drops any value the host
environment carries. A built-in provider whose key is withheld from the process
(see above) sends its native request to that socket instead of the network:

| Provider | Family | Requests relayed |
| --- | --- | --- |
| Gemini embeddings | `gemini` | `POST /v1beta/models/<model>:embedContent`, `:batchEmbedContents` |
| Gemini completions | `gemini` | `POST /v1beta/models/<model>:generateContent` |
| Gemini video files (additive, 0.45.0, #2738) | `gemini` | `POST /upload/v1beta/files` (resumable start, then the bytes to the upload URL the relay returned), `GET` and `DELETE /v1beta/files/<id>` |
| Anthropic completions | `anthropic` | `POST /v1/messages` |
| OpenAI images | `openai` | `POST /v1/images/generations`, `/v1/images/edits` (multipart) |
| Gemini images | `gemini` | `POST /v1beta/interactions` |
| `jev` reranker (additive, 0.45.0, #3792) | `typesafe` | `POST /v1/systemone` |

The request keeps its method, path, body and content headers. The CLI drops
every credential header and adds three headers that are names, never values:
`x-brain-provider` (the family), `x-brain-provider-key` (the key variable the
provider reads) and `x-brain-provider-origin` (the origin it would have
called, from its built-in default or its existing endpoint override). The
server decides whether that key may go to that origin, adds the key and
forwards the request; the response comes back unchanged except that any copy
of the key in it is replaced by `[redacted]`. A streamed request (`"stream":
true`) is refused. A blocked budget returns HTTP 403 with `error.type`
`budget_exceeded`. Policy and authority refusals also return 403, with
`error.type` `brain_provider_refused`. Built-in providers treat 403 as final.
Since #3431, `error.reason` gives the specific cause and `error.message`
explains it. Egress causes include `denied_host`, `not_allowlisted`, `byte_cap`,
`taint_allowlist` and `outward_not_approved`. The relay can also report its
own reason, such as `budget_exceeded` or `route_not_allowed`. The OpenAI image
provider shows the message without its account hint.

The host checks recording before and after budget admission. When only a
sibling’s pending evidence write blocks recording, the host waits up to two
seconds and rereads. A changed authority or expired wait returns 403 with
`error.reason` `safety_changed`. Loss of the turn’s recording returns 503
with `error.reason` `egress_unavailable`. Both use `error.type`
`brain_provider_refused`. A busy relay also returns 503. Built-in providers
apply their existing transient-error retry policy to 503 responses.

A seam that is only available through the relay counts as configured: hybrid
`brain search` embeds its query, `brain process` completes, `brain image` lists
the provider's models, `brain video watch` uploads a local video (additive,
0.45.0, #2738), and an enabled `jev` reranker reranks `brain search` and
`brain_search` (additive, 0.45.0, #3792). Without the variable, or for a key
that is set or never withheld, a provider behaves as before: on a host without
the relay, the `jev` reranker keeps the `provider_unavailable` notice and
lifecycle order. Existing JSON envelopes are unchanged.

The `jev` reranker's family (additive, 0.45.0, #3792). `typesafe` relays only
`POST /v1/systemone` without a query string; any other method, path or query
under it is refused before contact. Its key, `TYPESAFE_API_KEY` by default,
goes only to `https://api.typesafe.ai`, as `Authorization: Bearer`, unless the
operator lists that key and an exact origin in `BRAIN_UI_CLI_PROVIDER_ORIGINS`;
a custom `apiKeyEnv` needs its own listing. Each request is one metered
attempt with operation `reranking`, carrying the usage the response reports.
No rate is held for it, so its cost is unknown, never zero. The relay carries
it for governed and strict turn workers; a credentialed maintenance worker
keeps `TYPESAFE_API_KEY` and calls the provider directly, as before.

The video files lifecycle (additive, 0.45.0, #2738). The relay answers a
resumable upload start with an `x-goog-upload-url` of its own,
`<origin>/upload/v1beta/files?brain_upload=<token>`, and keeps the provider's
upload URL on the host; it accepts a provider URL only on the same origin under
`/upload/`. The bytes go to that relay URL, and only a token this relay issued
for the same key and origin is accepted. A `GET` or `DELETE` of
`/v1beta/files/<id>`, and a `generateContent` whose `fileData.fileUri` names a
Files handle, are relayed only for a handle that this relay's own uploads
created; there is no other `GET` or `DELETE` route. Each of these refusals
happens before contact, with `brain_provider_refused`. A blocked budget refuses
the upload start and the bytes; a poll or delete never waits on a budget. Files
a turn leaves behind are deleted with the host's key when its relay stops.

## Storage packing (additive, 0.44.0, #2011)

`brain storage pack --json` runs only the existing non-destructive Git
loose-object, incremental-repack and pack-refs tasks, including the second
loose-object pass. It preserves history, refs and reflogs. Unlike metadata
inventory, packing loads the normal CLI context and obeys its write/read-only
guards; a governed host invokes it only inside its credential-free maintenance
boundary. There are no arbitrary roots, commands or expiry options.

The JSON result is `{schema_version: 1, action: "pack", state, packed, reason,
headroom, garbage}`. `state` is `complete`, `refused` or `partial`; exit code is 0 for
complete and 2 otherwise. `packed` counts loose objects packed by the owner or
is null when no complete count is known. It is not reclaimed bytes. `reason`
is null, `no_space`, `not_a_git_worktree` or `git_maintenance_unavailable`;
these existing values remain unchanged.
`headroom` is null before capacity inspection, or `{availableBytes, requiredBytes:
null, reason}`. Availability is a nullable live statfs observation of the Git
objects filesystem (resolved by `git rev-parse --git-path objects`, which may
differ from the common directory when objects are relocated). Additive in #4287/#4288: `headroom.packingRequiredBytes`
is the conservative preflight need: page-rounded three times the sum of raw Git
object sizes plus 128 bytes per object, and ref text plus 128 bytes per ref,
plus 16 MiB. `requiredBytes` retains its
historical null value. Old/new packs coexist; the standalone CLI reserves no
space. Unknown availability or availability below the conservative need refuses
before maintenance and adds optional `skipReason: "packing_headroom"`.
The existing `reason` remains `no_space` for known insufficient space, or
`git_maintenance_unavailable` for unknown capacity. Known zero retains `no_space`.
Optional additive `garbage` is null before Git accounting, otherwise `{count, bytes}` from
`git count-objects -v`'s `garbage` and `size-garbage` (KiB converted to bytes).
It reports existing garbage; no existing garbage is deleted. Optional
`brain storage pack --dry-run --json` returns this inspection without running
Git maintenance (`state: complete`, `packed: null`, exit 0 when inspection
succeeds); failure keeps the ordinary refused envelope and exit 2. A failure after maintenance started is partial and
requires remeasurement; it is never reported as a rollback or success.

## Storage inventory (additive, #2009)

`BRAIN_ROOT=/absolute/brain brain storage inventory --json` emits one bounded
metadata observation as JSON plus a newline. It never evaluates brain config,
loads providers, opens SQLite, reads attachment contents or runs maintenance.
`BRAIN_ROOT` is required explicitly. Trusted host configuration may set
`BRAIN_STORAGE_GIT_ROOTS` to a JSON array of at most 16 absolute external Git
roots (each at most 4096 characters); absent means no external stores. There is
no request/command-line root override. Git administrative paths and ordinary
unquoted alternate paths are resolved before approved stores are walked.
Unapproved external stores and unsupported alternate encodings make coverage
partial; they do not expand the allowlist. Configured root aliases are resolved
once. Descendant symlinks are metadata entries, never traversed.

The version-1 envelope is:

```ts
{
  schema_version: 1,
  scanId: string, revision: string,
  startedAt: string, finishedAt: string, expiresAt: string, // ISO timestamps
  status: "complete" | "partial" | "unsupported",
  consistency: "live-observation",
  allocationBasis: "512 * st_blocks; shared extents may be charged more than once",
  roots: Array<{ id: string; kind: "brain" | "git"; path: string }>,
  entries: StorageEntry[], capacities: StorageCapacity[],
  pages: Array<{
    cursor: string; parentId: string | null;
    entryIds: string[]; nextCursor: string | null;
  }>,
  totals: {
    entryLogicalBytes: number | null; objectLogicalBytes: number | null;
    objectAllocatedBytes: number | null; objects: number; entries: number;
    lowerBound: boolean;
  },
  errors: Array<{ path: string; reason: string }>, omittedErrors: number,
  limits: {
    entries: number; depth: number; milliseconds: number; errors: number;
    page: number; freshness: number; gitBytes: number;
  }
}
```

`StorageEntry` contains `id`, nullable `parentId`, `rootId`, root-relative `path`,
`name`, `kind` (`file`, `directory`, `symlink`, `special`), `objectId`,
`capacityId`, nullable `logicalBytes`, nullable `allocatedBytes`, nullable
`measurementReason`, `version`, `links`, boolean `pdfOver5MB`, and nullable
`aliasOf`. Logical bytes apply only to regular files. Allocation includes
filesystem-reported directory/link metadata. Hard-link names count independently
in entry logical totals, once in object totals. Repeated directory objects point
to the first observed entry through `aliasOf` instead of recursively duplicating
its descendants. No measurement promises exclusive physical extent ownership or
reclaimable bytes. Integers outside the safe JSON integer range are null, with
an error; totals are accumulated without floating-point rounding.

`pdfOver5MB` means a regular file whose filename ends in `.pdf`, case-insensitive,
and whose logical length is **strictly greater than 5,000,000 bytes**. It is not
MIME detection, a reference count, Git tracking status or removal eligibility.

`StorageCapacity` contains `id`, `device`, `mountId`, `filesystemType`, nullable
`totalBytes`, `usedBytes`, `freeBytes`, `availableBytes`, nullable `reason`,
`provenance: "statfs"`, `quota: null`, and `quotaReason: "unsupported"`.
Values are respectively `blocks*bsize`, `(blocks-bfree)*bsize`, `bfree*bsize`,
and `bavail*bsize`. Available means available to the caller, not quota headroom.
Overlay capacity is null with `overlay-capacity-not-attributable`. Bind mounts
may expose the same capacity under distinct mount observations: **never sum
capacity rows**. Quotas and exclusive/shared extent measurements are unsupported.

IDs are opaque and scoped to a scan. `revision` is a SHA-256 digest of ordered
entry metadata and coverage errors; it is not a content hash or filesystem
snapshot. Capacity observations can change independently. Writes continue during
collection; detectable replacements/changes make coverage partial. The observed
interval is explicit. A regular-file version includes device/inode, mode, size,
mtime/ctime nanoseconds and link count; it is inspection evidence, not deletion
authority or a guarantee against later edits.

The snapshot includes all its hierarchy pages. Each has at most 200 entry IDs,
ordered by code-unit entry ID; root entries have a null parent. Follow
`nextCursor` only within this envelope. Cursors are not filesystem paths or
continuation capabilities. Consumers must reject absent/foreign cursors and must
not reuse any cursor after `expiresAt` (60 seconds after completion). Refresh
means a new invocation and scan ID, not resuming a partial scan. An owner server
can cache this finite envelope and serve its pages without rescanning per page.

Collection uses one metadata walker, at most 100,000 visited entries, depth 64,
a 30-second cooperative deadline, 100 retained errors (plus an omitted count),
and 65,536 bytes per Git-resolution response/alternate file. Git-root discovery
is bounded to 64 candidates. The CLI isolates collection in a process group,
requests cancellation at 30 seconds, and kills remaining work after 500 ms;
output is capped at 64 MiB. If the worker cannot return its observation, the
coordinator returns an empty **partial lower bound**, with the failure reason.
As with all process cancellation, uninterruptible kernel I/O can delay reaping;
this is not a hard real-time kernel guarantee. No missing observation is a claim
of zero usage. Directory iteration and error paths consume finite budgets.

Linux `/proc` descriptor metadata is required. Each descendant is opened with
`O_PATH|O_NOFOLLOW`, never a FIFO/device I/O open. Directory traversal checks
mount IDs, including same-device bind boundaries. A separately approved external
Git root may have its own mount. Other platforms return `unsupported`; unknown
mount identity, inaccessible paths, disappearance, unsupported filename encoding,
Git failure, cancellation and exhausted budgets return partial evidence. Error
reasons are extensible strings; consumers must tolerate unknown reasons.

A successfully emitted complete/partial/unsupported observation exits 0. Invalid
usage or allowlist input exits 1 with a diagnostic on stderr; an unexpected
coordinator failure exits 2. SIGINT/SIGTERM request cancellation and an explicit
partial result when stdout remains writable. Existing `brain stats` and MCP
contracts are unchanged.

<a id="governance-policy-check-additive-1650"></a>

## Governance policy check (additive, #1650)

`brain policy check --json` reads `context/policies/governance.md` from the
resolved brain root without loading brain configuration, opening the content
database, changing files or executing repository code. It emits one object and
a newline:

```ts
{
  schema_version: 1,
  ok: boolean,
  status: "valid" | "invalid" | "missing",
  content_hash: string | null,
  errors: string[],
  warnings: string[],
  effective: EffectiveGovernancePolicy
}
```

`effective` is the complete resolved [supported policy input](../supported-inputs.md#governance-policy).
Since #3159 (additive) it includes `apify: { enabled: boolean }`, `false` unless
the file enables it. Since #3160 (additive) `apify` also carries
`discovery` and `actors` (each `"deny" | "ask" | "allow"`, default `"ask"`) and
`actor_grants` (default `[]`), each grant in the
[supported input's](../supported-inputs.md#governance-policy) exact shape with
`expires_at` normalized to an ISO 8601 UTC instant. Since #3161 (additive)
`apify` also carries `limits`, `null` unless the file sets the complete
[limits object](../supported-inputs.md#governance-policy).
Since #3798 (additive), `effective.outward` also includes
`github: { repositories: [] }` by default, or the file's validated
`outward.github.repositories` entries in their order and spelling.
Since #3607 (additive), `effective.taint` also includes `trusted_sources: []`
by default, or the complete validated canonical trust entries from the
[supported input](../supported-inputs.md#prospective-trust-policy-data-additive-3607),
with explicit incoming/recipient defaults. This reports data, not a runtime
trust exemption or new review capability; sticky taint enforcement is unchanged.
Since #4088 (additive), `effective.taint` also includes `classifier`, `"off"`
unless the file sets `"heuristics"`.
Since #4089 (additive), `effective.taint` also includes `judge`,
`{ "mode": "off", "floor": 0.9 }` unless the file sets `mode: jev` or a
`floor` from 0.5 to 1.
Since #4204 (additive), `effective` also includes `google`, the resolved
[Google block](../supported-inputs.md#governance-policy): `enabled` (`false`
unless the file enables it), `account` (`null` unless named), `services`,
`modes`, `operations`, `gmail` (`send_to`, `max_recipients`, `hidden_labels`),
`standalone` and `limits`, every field present with its default filled in and
list entries in their order and spelling. An invalid `google` block makes the
policy invalid like any other key; its errors name their path, such as
`google.modes.irreversible`, `google.operations["gmail.trash"]`,
`google.gmail.send_to[1]` or `google.account`.
Valid and missing inputs exit 0 with `ok: true`, and invalid inputs exit 1 with
`ok: false`. Missing inputs have a null hash, no errors and built-in defaults.
Invalid input returns defaults, its validation errors, and a hash when its bytes
were safely read; it never claims to report a running server's retained policy.
`warnings` reports regex sources skipped from a mixed list and warns that provider restrictions cost affected turns Git history. The content hash is
lowercase SHA-256 of exact file bytes, including body and line endings. Usage
errors exit 1; an entirely invalid regex list is a policy validation error.

The input is strict schema v1 with no unknown keys or autonomous profile. A
release may name only an exact built-in tier B path. Profile selection and added
protection consume this policy; successful parsing does not imply any sibling
budget/network/outward/provider guardrail is active. Without `--json`, the
command prints status/hash and reports errors/warnings on stderr.

### Provider embedding eligibility (additive, #1668)

Policy schema v1 adds optional exact `types` selectors beside `paths` in each
`providers` entry; an entry needs at least one selector. Path patterns are
canonical brain-relative Bun globs. Either selector matches; allowlists of all
matching rules intersect, unmatched documents retain their existing behavior,
and an unknown recipient never authorizes a match. The CLI envelope and
`schema_version` remain unchanged. Each effective rule retains its `paths` array;
a type-only input normalizes it to `[]`.

Core recognizes `google` for its concrete built-in Gemini embedding instance
only after inspecting that instance's actual resolved HTTPS Generative Language
endpoint. A model id, `PricingRoute` (`direct`/`openrouter`), arbitrary custom
provider, Vertex endpoint or proxy does not prove this recipient. No custom
identity extension is introduced. Matching documents without a proven allowed
recipient retain FTS, links and metadata, lose their vectors on an ordinary
index, and are excluded before context/vector work, carried vectors, cache reuse
and vector writes. When provider rules exist, hardlinked, symlinked, escaped or
unreadable source paths are ineligible, including an alias whose own spelling
does not match a rule. Asset vector work uses the same eligibility. Matching content
uses local context fallback instead of an unproven completion/vision route.

`health.embeddingCoverage` keeps its existing eligible-vector/eligible-chunk
meaning with provider eligibility included. No eligible chunks remains `null`.
Invalid policy disables external index enrichment/embedding work, reconciles
vectors as ineligible and reports `provider_policy_invalid`; keyword indexing
continues. These core guarantees do not establish inference-worker masks,
filtered turn indexes, retained-history filtering or arbitrary copied-text
redaction. Those boundaries require their own verified enforcement.

<a id="operational-recovery-command-additive-686"></a>

## Operational recovery command (additive, #686)

The Bun-only `brain-ui-inbox` bin accepts `export` or `restore` with required
`--db <file>`, `--brain-root <directory>`, `--file <backup.json>` and optional
`--json`. Paths are explicit; there are no environment defaults.
Export protects database/sidecar/staging destinations through aliases. Restore
accepts a new database/empty staging target, or the unchanged pending target from the identical
interrupted restore. It never merges a populated target or opens `brain.db`.

With `--json`, stdout contains one JSON object and a newline:

| Outcome | Shape and exit |
| --- | --- |
| Export | `{ schema_version: 1, ok: true, command: "export", snapshot: { version: 1, checksum: string, created_at: number, recovery_point_hours: 24 } }`; exit 0. |
| Restore | `{ schema_version: 1, ok: true, command: "restore", recovered: number, resumed: boolean }`; exit 0. `recovered` counts restored claims released into bounded retry/dead-letter recovery. |
| Failure | `{ schema_version: 1, ok: false, error: { code: string } }`; exit 2 for `inbox_usage`, otherwise 1. JSON failure reports no private file paths or exception details. |

Consumers tolerate unknown error codes. Supported codes include
`inbox_snapshot_version`, `inbox_snapshot_checksum`, `inbox_snapshot_schema`,
`inbox_snapshot_relations`, `inbox_snapshot_projection`,
`inbox_snapshot_reservation`, `inbox_snapshot_staging`,
`inbox_snapshot_missing_staging`, `inbox_snapshot_changed`,
`inbox_snapshot_destination`, `inbox_restore_nonempty`, `inbox_restore_clock`,
`inbox_restore_staging_changed`, `inbox_restore_pending`,
`inbox_staging_symlink`, `inbox_staging_directory`, `inbox_staging_file`
and `inbox_operation_failed` for unclassified schema/SQLite/filesystem failures.
Without `--json`, success is human text; failures go to stderr.

The private artifact is strict format `"brain-ui-operational-backup"`, version
`1`: `{ format, version, createdAt, recoveryPointHours: 24, database:
{ data, sha256 }, directories: string[], files: [{ data, sha256, path }],
checksum }`. Times are UTC epoch milliseconds. Byte data is canonical base64;
digests are lowercase SHA-256 hex. Paths are flat files under sorted canonical
UUID staging directories, or their `.UUID.partial` directories. Directories
and files are sorted in bytewise path order.

The outer checksum hashes UTF-8 `JSON.stringify` of validated fields excluding
`checksum`, in the displayed key order; database/file byte objects use
`data, sha256`, with file `path` last. JSON whitespace and input object-key order
do not affect validation. SQLite WAL image header bytes 18/19 are normalized
to rollback mode in the copy for SQLite deserialization; live WAL is unchanged.
The complete image retains all UI state, including principal/authentication
records, Activity accounting, inbox relations and completed-call receipts.
Each staged file is included with its own digest; required references/manifests
must agree. An exact compatible SQLite schema/migration set is required.

Database publication holds a durable pending gate while staging is restored.
App/runtime startup, model claim/acquisition and compensation claims fail closed.
Active budget settlement and old-worker claim recovery commit with the gate
opening in one immediate transaction, preserving observed/conservative cost,
admission day, attempts and stable follow-up identities. Receipts restrict
replay under current authority. This neither enables production dispatch nor
promises to recover effects newer than the backup.

The [recovery guide](../inbox-recovery.md) defines the 24-hour objective, atomic
export publication, sensitive-artifact handling and same-artifact crash
resumption. The host must retain a successful complete export at least every
24 hours; content Markdown remains separately backed up in Git.

<a id="cli-conventions"></a>

## CLI conventions

- Bin name: `brain` (stable). Runs under Bun.
- Output mode: JSON when stdout is not a TTY; force with `--json` / `--human`.
- Exit codes: `0` success · `1` usage error · `2` internal failure
  (`maintain` exits `2` if any step failed; `scratch clean|prune` exits `2`
  when a file could not be removed, with the JSON report still printed;
  `eval` exits `2` when a validity gate refuses the run, with nothing on
  stdout, and also on a usage error, so its `1` only ever means a failed
  `--baseline` gate; `3` is runs that are not comparable, the report still
  printed).
- Boolean flags never consume the following argument.
- A value flag given without a value (last, or followed by another `--flag`)
  is a usage error in `brain search`, `list`, `add`, `read`, `context` and
  `briefing` (`--type needs a value`). A repeated flag keeps its last
  value. **Breaking in 0.45.0 (#1352):** such a flag used to flow on as `true`
  (`brain search --type`, `brain list --tag --status active`), and a bare
  `brain add --tags` failed with exit `2`.
- End-of-options: a bare `--` stops flag parsing, and every later argument is
  positional verbatim. Output-mode and help flags after it are positional too
  (additive in 0.33.0).

<a id="stable---json-shapes"></a>

### Stable `--json` shapes

| Command | Shape |
|---------|-------|
| `brain search "q" --json` | `{ "results": SearchResult[], "warnings": string[] }` — `warnings` reports degraded modes (no vectors, model mismatch, missing key, a reranker that did not run, a [withheld provider key](#withheld-provider-keys-additive-0440-1666)). `--rerank none\|heuristic\|jev`: `jev` added in 0.39.0, additively; unset, the configured `reranker.provider` (judgment requires `reranker.enabled: true`; otherwise local `heuristic`, or `none` when selected). `--rerank-dry-run` (0.39.0) prints the reranker's outbound request to stderr and sends nothing, even while disabled or keyless. Date filters `--updated-since`, `--updated-before`, `--deadline-from`, `--deadline-to` (`YYYY-MM-DD`, inclusive; a deadline filter drops undated docs), `--sort score\|updated\|deadline` (default `score`; `updated` newest first, `deadline` earliest first with undated docs last) and `--upcoming` (= `--deadline-from <today, UTC> --sort deadline`) added in 0.38.0, additively. Stored dates are compared as their UTC day (sorts keep full timestamp precision). A stored value counts only as an ISO `YYYY-MM-DD`, optionally followed by `T` or a space, `HH:MM`, seconds, a fraction and a `Z` or `±HH:MM` offset. Anything else, `2026-02-30` and `now` included, counts as missing: it matches no bound and sorts last. With a query, a date sort picks the results by date from a candidate pool: the full-text lane's best `max(limit × 20, 500)` documents, plus the documents behind the vector lane's nearest chunks (at most that many documents, from at most 500 chunks). An invalid date or sort is a usage error (exit `1`). `--limit` is a whole number of `1` or more, default `20`, with no upper bound; the whole argument must be an integer literal. `--mode` is `fts`, `vector` or `hybrid`. Anything else (`--limit abc`, `0`, `-5`, `1.5`, `10abc`, an empty value, `--mode bogus`, or either flag, or a filter flag, without a value) is a usage error (exit `1`, a message on stderr, nothing on stdout) in human and JSON modes, and no query runs. **Breaking in 0.45.0 (#1352):** `--limit` used to be read with `parseInt`, so `10abc` searched with 10 and `1.5` with 1, `abc` came back as an empty result with an `FTS search failed: datatype mismatch` warning, and `0` or a negative was passed on to the query; an unknown `--mode` ran neither lane and returned nothing, without a warning |
| `brain audit --json` | `{ "issues": AuditIssue[], "errors", "warnings", "infos", "mustFix", "informational" }` — markdown documents only (assets excluded). The three severity counts are the number of issues at each severity. `mustFix` is `errors + warnings` and `informational` is `infos` (both additive in 0.40.0): severity stays the one classification, and the two totals only name its halves. Every count is of issues, not of markers. **Breaking in 0.40.0:** `todo` and `verify` issues are grouped, one per document and category (see [`AuditIssue`](#auditissue)), and `verify` is `info` instead of `warning`, so a brain with markers reports fewer issues and fewer warnings than before for the same content. **Additive in 0.41.0:** `brain audit --fix --json` returns `AuditFixResult[]`, one result per finding in finding order: `{ path, issue, suggestion, canAutoFix, fix?, repair? }`. `path` is the finding path, `issue` its message, and `suggestion` its own advice (or "Manual review needed."); an unavailable `index-stale` instead names the failed repair premise, or says no registry content change is required. `canAutoFix` is true only for an actually available deterministic registry repair: safe contained path, valid opted-in registry with a content change, configured child types and no validation errors under the index directory. Available results also carry `repair: { capability: "registry", path: <index path> }`; all other categories and failed premises are manual with no `repair`. `repair` describes availability, grants no permission, and applies nothing. Optional `fix` means exact replacement text; this command never emits it. No completion provider is called, even if configured |
| `brain context "q" --max-tokens N` | assembled markdown context (text). Repeatable `--include <path>` and `--exclude <path>` (additive, 0.45.0, #3644) scope every lane and add a `### Coverage` note after the context; see [Scoped context](mcp.md#scoped-context-additive-0450-3644). `--max-tokens` is a whole number of `1` or more, default `4000`; anything else (`abc`, `0`, `1.5`, or no value) is a usage error (exit `1`) and no query runs. **Breaking in 0.45.0 (#1352):** it used to be read with `parseInt`, so `10abc` meant 10 and `abc` reached the assembler as `NaN` |
| `brain read <path> [--section <heading>] [--max-tokens N]` | the document text; the flags behave as `brain_read`'s `section` and `max_tokens`, and an unknown section exits `1` (flags additive in 0.38.0) |
| `brain read-many <path>... [--max-total-chars N] [--max-item-chars N] --json` | Additive in 0.45.0 (#3642). The `brain_read_many` envelope `{ "items", "truncated", "max_total_chars", "max_item_chars", "warnings" }`, printed as compact JSON so its length is the size the caps count; `warnings` is `[]`. `--input <file.json>` or `--stdin` takes the MCP input object instead (`requests` with `section`, `offset`, `column` and `expected_sha256`, plus the caps), and then the cap flags are refused. An absolute argument inside the brain is taken as brain-relative, as `brain read` takes it. Invalid input (no request or more than 20, a cap out of range or not an integer literal, two input forms, unreadable or malformed JSON) is a usage error: exit `1`, a message on stderr, nothing on stdout, nothing read. Item errors are items, exit `0`. Items, codes and caps: [Bounded multi-read](mcp.md#bounded-multi-read-additive-0450-3642) |
| `brain briefing` | briefing text (mechanical: deadlines, reviews due, silent edits — no LLM). `--limit` (recently active documents) is a whole number of `1` or more, default `15`; anything else (`abc`, `0`, `1.5`, or no value) is a usage error (exit `1`). **Breaking in 0.45.0 (#1352):** a malformed `--limit` used to fall back to 15 silently, and `10abc` meant 10 |
| `brain index [--force] [--embeddings] --json` | `{ "total", "added", "updated", "deleted", "unchanged", "chunks", "embeddings", "assets", "graphMs", "graphNodes" }`, all numbers, each counting this run only. See [`brain index` counters](#brain-index-counters). Incremental by default, `--force` = full rebuild, `--incremental` accepted as no-op |
| `brain index --forget-cache <path> --json` | `{ "path", "forgotten" }` — `forgotten` is the number of sidecar lines removed for that document or asset (for an asset, every line for its bytes, whatever the title). Runs no index pass; the next `--embeddings` run regenerates what was forgotten. A path not in the index is a usage error (additive in 0.38.0) |
| `brain index --compact --json` | `{ "compacted", "before": { "live", "allocated" }, "after": { "live", "allocated" } }` — rebuilds `vec_chunks` from its live rows and runs `VACUUM`, reclaiming the slots deleted vectors leave behind; `before`/`after` have the shape of `brain stats` `size.db.vectorSlots`. `compacted` is `false` only when there is no vector table. Makes no provider call and runs no index pass (additive in 0.38.0) |
| `brain maintain --json` | `[{ "step", "result" }]` in run order: `registry`, `index`, `vectors`, `audit`, `stats`, `tags`, `git`, `scratch`. The `stats` step also carries additive `trends` (see "Recorded corpus trend verdicts"), evaluated before recording. The `stats` step (additive in 0.40.0) is `brain stats --record`: `ok — recorded <date> in .stats-history.jsonl (<n> snapshot(s) kept[, <m> older thinned])`, or `ok — replaced …` on a second run the same day. The `registry` step (additive in 0.38.0) is `brain registry`: `ok — <written> of <indexes> table(s) rewritten`, `FAILED — …` when an index's `registry:` block is invalid. `result` is a human-readable string that starts with `FAILED` when the step failed (and the exit code is `2`); the `tags` step never fails, and reports `skipped — …` instead. The `audit` step's result is `<errors> error(s), <warnings> warning(s), <infos> info(s); <mustFix> must-fix, <informational> informational`, the totals `brain audit --json` reports for the same run (the must-fix and informational part additive in 0.40.0; the counts follow the grouped `todo`/`verify` issues from 0.40.0). The `vectors` step (additive in 0.38.0) compacts the vector table the way `brain index --compact` does, only when fewer than half its slots are live and at least one internal chunk would be freed; otherwise it reports `ok — <live> of <allocated> slots live, nothing to reclaim`, and `skipped — …` when the slots cannot be read |
| `brain registry [--check] --json` | `{ "indexes", "written", "stale", "invalid": [{ "path", "error" }] }` (additive in 0.38.0). Regenerates the registry table of every `_index.md` whose frontmatter has a `registry:` block. `indexes` counts them, valid or not. `written` lists the files rewritten. `stale` lists out-of-date indexes left as they are: all of them under `--check`, which writes nothing, and otherwise one whose file changed between being read and being written (it is regenerated on the next run). `invalid` lists indexes that cannot be generated, which are left untouched: a `registry:` block that does not validate, an index or a child that cannot be read, whose frontmatter does not parse, or whose frontmatter opens and never closes (an `_index.md` whose frontmatter does not parse counts when it has a `registry:` line, quoted or not), or malformed region markers. Exit `1` under `--check` when anything is stale or invalid, `2` without it when anything is invalid, else `0` |
| `brain list --json` | `ListedDocument[]` — a bare array, newest `updated` first. With `--path-prefix <path>`, `--overview` or `--cursor <cursor>` (additive in 0.45.0, #3643) it prints one bounded page instead, `{ "documents", "next_cursor", "total", "truncated"?, "warnings" }`, the same object `brain_list` returns for the same inputs, specified in [the paged inventory](../content-index-queries.md#paged-inventory-and-the-overview-projection); a malformed prefix or cursor, or a cursor from another listing, is a usage error (exit `1`, nothing on stdout). Filters: `--type`, `--tag`, `--status`, `--relevance`. `--limit` is a whole number from `1` to `100`, default `20`; the whole argument must be an integer literal. Anything else (`abc`, `10abc`, `1.5`, `0`, `-1`, `101`, or `--limit` with no value) is a usage error (exit `1`, a message on stderr, nothing on stdout) in human and JSON modes, and no query runs. **Breaking in 0.41.0 (#1351):** `--limit` used to be read with `parseInt`, so `10abc` listed 10, `1.5` listed 1, `abc` was passed through as `NaN`, and values above 100 were honoured |
| `brain add "<content>" --json` | `{ "action": "created"\|"appended", "path", "title", "type", "indexed", "indexError"? }` — `path` is repo-relative. `indexed` is `false` when the file was written but the reindex after it failed, and `indexError` (a string) is present only then. `appended` means the content went under a new dated heading in an existing document of the same title and type. `--smart` hands the capture to the coding agent and prints its text instead |
| `brain sync` | `{ run, agent }` in machine mode (`--json`, or stdout not a TTY); its text report in human mode (`--human`, or a terminal). With no verb, `sync` runs `brain sync run`. When an agent runner is configured and the run needs one (a conflict no strategy merges, or an `UNKNOWN` leftover), it then runs the `/sync` skill and exits `0`. Media never needs one: since 0.45.0 (#2780) a `MEDIA`/`LARGE` leftover is not handed to the agent, at a terminal or not, and hygiene review decides it. The `report` names no media path: when the run assessed media, it ends with one line, `Media awaiting review: N`, then ` · M set aside` (valid dismissed or snoozed) and ` · K kept as a copy` when non-zero, then ` · review in Actions` while `N` is above zero. A report without media is unchanged. `run.leftovers.mediaPending` and `run.leftovers.mediaSetAside: { dismissed, snoozed, kept }` carry those numbers; they are computed offline from the same inventory and disposition rules as `brain hygiene next`'s `media`. Media never changes `status` or the exit code. Without an agent runner the exit code is `run`'s: `0` complete, `1` failed, `3` something left for judgment: a conflict no strategy merges (left in progress, nothing pushed) or a file holding conflict markers (left uncommitted, never pushed). An agent run that fails exits `2`, its error on stderr. **Machine mode** prints exactly one JSON document on stdout, whatever the agent did, and nothing else: no report, no progress, no agent text beside it. `run` is the envelope `brain sync run --json` prints (its `status` and `report` are contract; its other fields drive the `/sync` skill and are not). `agent` is `{ invoked: false, reason: "not-needed" \| "no-runner" }` — `no-runner` when the run needed an agent and none was available — or `{ invoked: true, runner: string, outcome: "success" \| "failed", runtime: { name: string, version: string \| null } \| null, text: string \| null, error?: string }`. `runtime` is what that agent run reported about itself while it ran, never probed and never taken from another run: `null` when it reported nothing (a runner that does not report, or a run that ended first), `version: null` when it named itself without a version. The built-in `claude` runner reports `{ name: "claude-code", version }` from the Claude Code session's `system`/`init` event (`claude_code_version`), the field chat records as `runtime_observed`. A failed agent run still prints the result, with `outcome: "failed"`, `text: null`, `error`, and any runtime it reported before failing. Not invoking an agent says nothing about model cost: the sync judge and enrichment can call a model without one. **Human mode** prints the report, then the agent's final text when it ran, with tool progress on stderr. **Breaking in 0.40.0 (#290):** bare `sync` printed its text report in every output mode, so a caller that read stdout as text passes `--human`, or reads `run.report` and `agent.text`. **Breaking in 0.39.0:** it used to run the agent unconditionally, print only the agent's text, and exit `1` when no agent runner was available. The verb is the first positional argument, so output-mode flags may come before it: `brain sync --json` is still the bare form, and `brain sync --json assess` is `assess --json`. An unknown flag exits `1` (`Unknown flag: --x`). The mechanical verbs (`run`, `assess`, `group`, `commit`, `stash`, `pull`, `resolve`, `conflicts`, `conclude`, `push`, `post-sync`) follow the usual output mode — JSON when stdout is not a TTY or with `--json`, otherwise command-specific human-readable text — and their shapes, which exist for the `/sync` skill to drive, are not part of this contract |
| `brain module list --json` | `{ "enabled": [{ "name", "key", "description", "types", "commands", "tools": string[], "cron": [{ "name", "schedule", "command" }], "state": "active" \| "dormant", "contextTokens": number }], "available": [{ "key", "description", "enabled": false }] }` — Existing fields and envelope are retained. The historical `enabled` array includes every configured module, even dormant ones. `key` is the module's `brain.config` key. `types` and `commands` are its declared type names and CLI words; `tools` stays the declared canonical names. `description` is from package.json, or null. Each configured module additionally includes `version: string | null` from package.json and `renderers: Record<string, { fences?: string[], extensions?: string[], client: string, static?: string }>` (empty object when absent). Each configured module also includes `repositories: string[]` (empty when none are declared), the repositories its config asks the host to fetch for its cron jobs ([package API](package-api.md#module-repositories)); a module that fails to load omits it. Dormant modules retain their declared renderer metadata; only active modules participate in dispatch. `/api/modules` passes through this metadata. `available` lists declared packages absent from config. `cron` is shape-constrained and empty for dormant modules. `contextTokens` is a nonnegative integer active-context estimate (see Module dormancy below). |
| `brain module enable <name> --json` / `disable <name> --json` | `{ "module": string, "state": "active" \| "dormant", "changed": boolean, "context": { "entered": string[], "left": string[] } }` — Toggle a configured manifest name, preserving domain config and documents. Synchronize managed skills and owned instruction regions. Unchanged repeated commands return changed:false. Errors use the existing nonzero-exit/stderr convention. |
| `brain --version` | text: the core package's SemVer version and a newline, nothing else (`0.37.0`). `-v` is the same. Only as the first argument |
| `brain config media <add-track\|remove-track\|add-ignore\|remove-ignore> <pattern> (--dry-run \| --expect-sha <sha256> [--expect-approval <digest>]) --json` | Additive in 0.45.0 (#2781). One change to `media.track` or `media.ignore` in a literal `brain.config`, parsed as syntax and never evaluated; a minimal splice keeps every other byte. `--dry-run` writes nothing: `{ "status": "preview", "op", "pattern", "scope": "exact"\|"pattern", "config": { "path", "sha256" }, "configDiff": { "path", "track": { "before", "after" }, "ignore": { "before", "after" } }, "matches": { "pattern", "anyFolder", "count", "bytes", "changed", "ignoredStill", "sensitive", "largest": [{ "path", "bytes", "before", "after" }], "digest" }, "approvalDigest", "refusals": [] }`. `scope` is `exact` for one full path (a `/` and no `*`), `pattern` otherwise; a pattern without `/` matches by name in every folder (`anyFolder`), now and in future. `matches` lists the files `brain sync assess` sees now that the pattern matches, with the class the lists give each before and after (`TRACK`, `ARTIFACT`, `SENSITIVE` or `null`), the five largest first; `ignoredStill` counts those an ignore entry still makes `ARTIFACT`, `sensitive` the secret-shaped ones sync never commits; `digest` covers every match. `approvalDigest` binds the config SHA-256, the diff and `matches.digest`. Apply writes only while the config still holds `--expect-sha` (otherwise `stale`) and, with `--expect-approval`, while the approval is the same (otherwise `stale-approval`), then reads the config back and restores its pre-image when it does not read as the intended lists (`config-invalid`): `{ "status": "applied", "op", "pattern", "config": { "path", "before", "after" }, "configDiff" }`. Every refusal exits `1` with nothing written: `{ "status": "refused"\|"stale", "op", "pattern", "reason", "refusals": [{ "code", "path"? }] }`, reasons `stale`, `stale-approval`, `already-listed`, `not-listed`, `not-expressible` (a `!` negation), `invalid-pattern`, `config-not-literal` and `config-invalid` |
| `brain config check --json` | `{ "valid": true, "path": string \| null, "taxonomy": { "types": Record<string, { "dir": string \| null, "owner", "prefixes": string[] }>, "inbox", "canonical", "dirAnchors", "modules": string[] } }`, or `{ "valid": false, "error" }` with exit 1 when the config does not load. `prefixes` are each type's effective `match` prefixes (default `[dir]`), normalized to end in `/`; `inbox` is the fallback type for paths outside every prefix. Unchanged since the initial release; documented in 0.44.0 because hosted turns translate provider `types` selectors with `taxonomy.types[*].prefixes` and `taxonomy.inbox` ([which selectors](../supported-inputs.md#governance-policy), #2694). The valid shape gains `compute` (additive, 0.45.0, #3108): `{ "enabled": false, "providers": {} }` without a `compute` key, else `{ "enabled": true, "providers": Record<id, { "provider": string \| null, "byValue": boolean, "apiKeyEnv": string \| null, "options": object \| null, "lease": { "maxSeconds" }, "maxConcurrent", "hourlyCeilingUsd", "retainOnRelease" }> }`, with absent limits `null`. A provider passed as a value is `provider: null`, `byValue: true`, `apiKeyEnv: null` and `options: null`. Credentials are named, never resolved; a hosting server reads the summary as data. |
| `brain doctor --json` | `{ "checks": [{ "id", "status": "pass"\|"warn"\|"fail", "detail", "fix"? }] }` (new in brain-kit). Check ids other than `instructions-weight` are not part of this contract, and `detail` is prose. `instructions-weight` (added in 0.38.0, additively) estimates the tokens always loaded into a session (`CLAUDE.md` with its in-brain `@` imports, `AGENTS.md`, model-invocable skill descriptions), and is `warn` above the optional `brain.config` key `instructions.maxTokens` (default `8000`) |
| `brain init --check` | `{ "bun": { "version", "ok" }, "git": { "repo" }, "hooksPath": { "set", "value" }, "config": { "exists", "valid", "initialized", "path", "error"? }, "contentDirs": { "present", "missing" }, "keys": { "GEMINI_API_KEY", "ANTHROPIC_API_KEY" } }` (new in brain-kit). `bun.version` is `null` when not running under Bun. `git.repo` says whether the root is inside a git work tree. `hooksPath.value` is git's `core.hooksPath`, `null` when unset. `config.path` is `null` when there is no config, and `error` is present only when the config failed to load (`valid: false`). `initialized` is true only when the config declares something (profile, taxonomy, modules, embeddings), so a brain holding the template's empty starter config reads as `exists: true, initialized: false` (added in 0.37.0). `contentDirs` splits the core types' directories into those that exist and those that do not. Each `keys` entry is a boolean — whether that variable is set — never the key |
| `brain okf export --json` | `{ "outDir", "filesExported", "assetsCopied", "linksConverted", "linksDegraded", "degradedLinks", "indexFilesGenerated", "topLevelDirectories", "warnings" }` |
| `brain okf check [dir] --json` | `{ "directory", "ok", "filesChecked", "errors", "warnings", "issues": [{ "severity", "path", "message" }] }`; exit 1 when `errors > 0` |
| `brain scratch clean\|prune --json` | `{ "action": "clean"\|"prune", "removed": [{ "path", "bytes", "reason": "age"\|"size"\|"clean" }], "failed": [{ "path", "reason" }], "bytes", "files" }` — `path` is repo-relative; `failed` lists files the OS refused to remove (they are still there, and the exit code is `2`); `bytes` and `files` are what is left in the scratch area afterwards, those included (additive in 0.38.0) For `prune`, additive in 0.42.0: `pinned: {files, bytes}`, `overageBytes` (remaining bytes above the cap) and optional `pinError`. Pinned files survive age and size passes; overage never authorizes deleting them. `--pins-file <path>` adds pins from a version-1 JSON snapshot `{version: 1, ready: true, sessions: {<session-key>: [<repo-relative scratch path>, ...]}}`. All prune callers also consult `.brain/scratch-pins/pins.json`; `.brain/scratch-pins-required` marks a server-managed brain. Missing, redirected, invalid or incomplete managed data suspends deletion and reports `pinError` with exit 2. Without either managed marker/directory or explicit input, a standalone brain uses the ordinary unlinked-file policy. `clean` explicitly deletes everything and retains its existing report. |
| `brain graph stats --json` | `{ "computedAt", "root", "nodes", "edges", "brokenLinks", "components", "reachable", "layoutSkipped", "algo", "communities" }` |
| `brain graph compute [--root <path>] --json` | `{ "nodes", "edges", "brokenLinks", "components", "communities", "root", "reachable", "layoutSkipped", "durationMs" }` |
| `brain graph export --mode clusters\|discovery\|local\|maintenance --json` | `{ "nodes", "edges", "truncated" }`, except `maintenance` → `{ "staleDays", "root", "orphans", "unreachable", "brokenLinks", "stale" }` |
| `brain stats --json` | `{ "documents", "byType", "byStatus", "byRelevance", "tags", "links", "brokenLinks", "chunks", "embeddings", "health", "size", "trends" }` — `trends` added in 0.40.0 (see "Recorded corpus trend verdicts"). `health` and `size` added in 0.37.0, additively. **Breaking in 0.37.0:** `embeddings` is retyped from `number` to `number \| null` — `null` when a vector table exists but could not be counted, `0` when there is none. It also changed value: it reports the real vector count on an embedded brain, where before it read `0` on every brain. Every other earlier field keeps its name and type |
| `brain stats --history --json` | `{ "dates", "recordedAt", "versions", "documents", "tags", "links", "brokenLinks", "chunks", "embeddings", "byType", "byStatus", "byRelevance", "health", "size", "trends" }` — `trends` is the core-owned comparison over the full recorded history; `--since` filters the arrays only. The snapshots `.stats-history.jsonl` holds, oldest first, as one array per field (additive in 0.40.0). `--since <YYYY-MM-DD>` keeps the ones on and after that day. See "Stats history" below |
| `brain eval [--set <file>] [--mode fts\|vector\|hybrid\|all] --json` | `{ "schema_version", "meta", "rows", "per_query", "warnings" }` — retrieval scores for a query set against this brain's index (additive in 0.38.0). See [`brain eval --json`](#brain-eval---json). Exit `2`, with nothing on stdout, when a validity gate refuses the run. With `--lint` (additive in 0.38.0): `{ "schema_version", "meta": { "set", "set_sha256", "queries" }, "warnings" }`, where `warnings` lists `paraphrase` queries that share a content word with an expected document's title. It does not score, never opens `brain.db`, exits `0` with or without findings, and exits `2` naming the line on a malformed set |
| `brain tags --json` | `{ "tags", "documents", "variantGroups": [{ "canonical", "members": [{ "tag", "count" }] }], "redundant": [{ "path", "tag", "repeats": "type"\|"directory" }], "aliasHits": [{ "path", "tag", "canonical" }], "outOfVocabulary": [{ "tag", "count" }] \| null }` (additive in 0.38.0). Read-only. `tags` counts distinct tags and `documents` the markdown documents carrying one, both read from frontmatter, not the index. `members` is never empty, most used first, and includes `canonical`. `redundant` is `[]` under `taxonomy.tags.redundant: "off"`. `outOfVocabulary` is `null` when no `taxonomy.tags.vocabulary` is set, most used first otherwise. `path` is repo-relative |
| `brain tags --apply [--dry-run] [--only <old>] [--groups] [--redundant] --json` | `{ "files": [{ "path", "from": string[], "to": string[] }], "skipped": [{ "path", "reason" }], "warnings": string[] }`. `files` lists every document whose tags changed (or would, under `--dry-run`), in path order. `skipped` lists documents left alone: frontmatter that does not parse, a `tags:` entry the rewrite does not edit, a tag on an alias cycle, a file edited while the command ran (`"changed during apply"`), or a rewrite that would not read back as the planned tags. A `reason` starting `failed:` is a read or write error; the run goes on, and the command exits `2` after indexing and accepting the files it did rewrite. An index that cannot be opened stops the run before any file is rewritten: `files` is empty, `warnings` says why, and the exit code is `2`. Only the `tags:` entries change, on the raw text. `updated` is not bumped. The touched files are reindexed, and a file's mtime is accepted only when the index read exactly the bytes the rewrite wrote; `warnings` names each one that was not. Explicit aliases take precedence over variant groups, and a second run reports no `files`. `reason` and `warnings` are prose (additive in 0.38.0) |
| `brain hygiene reconcile [--extra <file.json>] [--fixed <file.json>] [--dry-run] --json` | `{ "opened", "reopened", "resolved", "stillOpen", "snoozed", "changedFiles": string[], "detected": [{ "id", "category", "path", "message" }], "autoFixed", "failedChecks": string[] }`. The counts are this run's transitions: `opened` new issues, `reopened` issues back from resolved or an expired snooze, `resolved` issues no longer detected, `stillOpen` open issues still detected (or kept open while a check could not run), and `snoozed` the entries left snoozed. `changedFiles` lists the files under `context/hygiene/` written (or, with `--dry-run`, that would be); it is empty on a run that changes nothing. `detected` is every issue found this run, with its stable ID `{category}-{shortpath}-{hash4}` (hash4: SHA-1 over `{category}\|{path}\|{evidence}`). `--extra` is a JSON array of `{ "category", "path", "evidence", "message" }`, and `--fixed` a JSON array of `{ "path", "fix" }`, the auto-fixes to record in `last-run.md` (`autoFixed` counts them); a malformed one exits `1` and writes nothing. `failedChecks` names each check that could not run: a module whose hygiene check threw, or a core check that could not read its input (`fact-drift`, `tag-noise`); while any is named, no entry is resolved unless it was detected again. `--dry-run` writes no log file (the index is still refreshed). A log file that cannot be parsed safely (broken frontmatter, a section mixing entries with other text), or that changes while the command runs, exits `2` without writing it (a save in the instant between the last check and the rename can still be lost; there is no lock) (additive in 0.38.0). Additive in 0.41.0 (#1024): detection also runs `brain validate`'s corpus checks (`validation` in `failedChecks` when they cannot run), and candidates with one ID are one finding. Each `detected` item adds `"severity": "error"\|"warning"\|"info"\|null`, `"urgency": string\|null`, `"sources": [{ "source", "name", "severity" }]` (never empty) and `"fingerprint"` (12 hex digits). The envelope adds `"dismissed"` (entries left dismissed), `"invalidated"` (dispositions whose evidence changed this run) and `"invalidations": [{ "id", "disposition": "dismissed"\|"snoozed", "dispositionOn", "changed": string[], "previousId" }]`. `--extra` items may add `"severity"` and `"urgency"` (lowercase letters, digits and `-`). See [Hygiene review data](package-api.md#hygiene-review-data-additive-1024). Additive in 0.45.0 (#2780): detection includes the media inventory (category `media`; `media` in `failedChecks` when it cannot be built), the envelope appends `"kept"` (entries left kept) after every other key, always present (`0` without `kept.md`), and `invalidations[].disposition` may be `"kept"`. Exhaustive consumers must handle `kept`; it never appears without a kept entry |
| `brain hygiene next [--extra <file.json>] [--defer <id>=<fp>,...] --json` | Reconcile + validation join, then one highest-priority eligible canonical finding: `{ "finding": object\|null, "counts": { "eligibleRemaining", "fixed", "dismissed", "snoozed", "nextSnoozeDueAt", "informationalNotShown", "kept" }, "media": { "awaitingReview", "setAside", "kept", "links": { "state": "complete"\|"incomplete"\|"unknown", "observed", "limit", "tooLarge", "symlinks" } } }`. Additive in 0.45.0 (#2780): `counts.kept` (entries kept as a permanent copy, `0` without `kept.md`) and `media` are always present, appended after every older key. `media` is the count `brain sync` reports, from the same inventory and rules; `links` is what the scratch pin snapshot could say (`unknown`: missing or malformed, so no conversation-linked file was admitted; `tooLarge`: more pinned paths than `limit`, so discovery is not complete). Media findings are shown even when informational and are not in `informationalNotShown`; a media `finding` adds `media: { source: "content"\|"scratch", classes, bytes, sha256, links: { state, conversations } }`. `--defer` skips each named finding while its fingerprint is still `<fp>` (review's Leave pending); a deferred finding is not in `eligibleRemaining` and still counts in `media.awaitingReview`. Exit `0` includes an empty backlog. Invalid configuration exits `1` with `{ "blocker": { "kind": "configuration", "message", "path", "line", "column" } }` before indexing or hygiene writes. Other unavailable checks exit `1` with `{ "blocker": { "kind": "checks", "failedChecks": string[] } }`. See [Hygiene selection](package-api.md#hygiene-selection-additive-1026) (additive in 0.41.0) |
| `brain hygiene list [--state open\|snoozed\|dismissed\|resolved\|kept] --json` | `{ "entries": [{ "id", "state": "open"\|"snoozed"\|"dismissed"\|"resolved", "path", "issue", "firstSeen", "lastSeen", "until", "dueAt", "resolvedBy", "resolvedOn", "sources", "severity", "fingerprint", "disposition", "invalidation" }] }`, the log as the files hold it; a field the entry does not carry is `null` (additive in 0.38.0). Additive in 0.41.0 (#1024): the `dismissed` state, `dueAt` (the instant a snooze is due, ISO), `sources` (`[]` for an entry written before sources were recorded), `severity`, `fingerprint` (as last detected), `disposition` `{ "kind": "dismissed"\|"snoozed", "on", "reason", "fingerprint" }` and `invalidation` `{ "on", "disposition", "dispositionOn", "changed": string[], "previousId" }`. `until` keeps its meaning: the snooze's day, `YYYY-MM-DD`. Additive in 0.45.0 (#2780): every entry appends `"copy"`, `"copySha256"` and `"keptOn"` after `invalidation`, `null` unless the entry is kept; the `kept` state (entries of `context/hygiene/kept.md`, `--state kept`), `disposition.kind: "kept"` and `invalidation.disposition: "kept"` are new values that never appear without a kept entry, so exhaustive consumers must handle `kept`. An invalidation's `changed` may name `copy-missing`, `copy-untracked` or `kept-incomplete` |
| `brain hygiene dismiss <id> --expect-fingerprint <fp> [--reason <text>] [--extra <file.json>] --json` | `{ "status": "dismissed", "id", "fingerprint", "until": null, "reason", "changedFiles" }`. Reconciles, then moves the finding to `context/hygiene/dismissed.md` with the date and the fingerprint it applies to; it stays out of review until its evidence fingerprint changes. Refused with exit `1` and nothing written when the finding is not detected now or its fingerprint is not `<fp>`: `{ "status": "refused", "reason": "not-detected"\|"stale-fingerprint", "id", "expectedFingerprint", "currentFingerprint" }`. A finding reported through `reconcile --extra` is detected only when the same `--extra` file is given. A malformed argument exits `1` as a usage error (additive in 0.41.0) |
| `brain hygiene snooze <id> --until <date\|date-time> --expect-fingerprint <fp> [--reason <text>] [--extra <file.json>] --json` | As `dismiss`, with `"status": "snoozed"` and `"until"` as given, into `context/hygiene/snoozed.md`. `--until` is an ISO date (due at the start of that UTC day) or a date-time with `Z` or an offset (due at that instant), and must be in the future. The finding returns when due, or before then as soon as its fingerprint changes (additive in 0.41.0) |
| `brain hygiene keep-copy <id> --expect-fingerprint <fp> --copy <path> --copy-sha256 <sha256> --journal <id> [--reason <text>] --json` | Additive in 0.45.0 (#2780). As `dismiss`, with `"status": "kept"` and `"copy"`, `"copySha256"` and `"journal"` appended, into `context/hygiene/kept.md` (created by its first entry) with `kept-on:`, `copy:`, `copy-sha256:`, `journal:` and `disposition-fingerprint:`. Keep a permanent copy runs it after making and verifying the copy. Refused with exit `1` and nothing written, besides `dismiss`'s reasons, as `"not-media"` (not a `media` finding), `"copy-missing"` (not a contained regular file outside `.brain/` and `workspaces/`), `"copy-untracked"` (`media.track` does not keep it) or `"copy-changed"` (its bytes are not `<sha256>`) |
| `brain hygiene unkeep <id> --journal <id> --json` | Additive in 0.45.0 (#2781). Reconcile, then remove the `kept` entry that `keep-copy` recorded for `<id>` under that journal ID: Undo of Keep a permanent copy runs it after the copy and config are restored. The original returns to `open.md` without its disposition fields and without an `invalidated:` receipt (or to `resolved.md` as `original-pruned` when it is no longer detected). `{ "status": "unkept", "id", "journal", "changedFiles" }`. Refused with exit `1` and nothing written as `{ "status": "refused", "reason": "not-kept", "id", "journal" }` when no kept entry for `<id>` carries that journal |
| `brain hygiene media <delete\|move\|persist\|keep-copy> <id> --expect-fingerprint <fp> [--to <path>] [--pattern <glob> [--ignore-adjust <entry>]] (--dry-run \| --expect-premise <digest> --journal <id> [--expect-approval <digest>]) --json` | Additive in 0.45.0 (#2781). A media finding's effect. `--dry-run` plans it and writes nothing: `{ "status": "preview", "id", "action", "fingerprint", "source": { "path", "sha256", "bytes", "kind": "content"\|"scratch"\|"share-staged" }, "destination", "links": { "state": "linked"\|"unlinked"\|"unknown", "conversations" }, "references": { "complete", "count" }, "rewrites": [{ "note", "line", "kind", "before", "after" }], "blockers": [{ "note", "line", "kind", "target" }], "configDiff": { "path", "track": { "before", "after" }, "ignore": { "before", "after" } }\|null, "scope": "exact"\|"pattern"\|null, "pattern"\|null, "ignoreAdjust"\|null, "matches": { "track", "ignore"\|null }\|null, "approvalDigest"\|null, "captureBytes", "copy": { "bytes", "sha256", "diskFreeAdvisory" }\|null, "media": { "width", "height", "durationMs" }\|null, "resultClass": "TRACK"\|"ARTIFACT"\|null, "files": [{ "path", "role": "source"\|"destination"\|"note"\|"config"\|"directory", "before", "after", "bytes" }], "premiseDigest", "refusals": [{ "code", "path"?, "line"?, "limit"?, "effective"?, "observed"? }] }`. `files` is every file the effect writes, in apply order, with its expected SHA-256 before and after (`null` absent, `"directory"` for a created folder); it is empty when anything refuses. `move` and `keep-copy` need `--to`. A named refusal is a result, never an error: `share-staged`, `not-final-location` (scratch for `persist`, or a destination under `.brain/`, `workspaces/`, `.git/` or `context/hygiene/`), `pinned-scratch`, `pins-unknown`, `not-linked-scratch`, `destination-required`, `not-contained`, `exists`, `name-collision` (a sibling equal under NFC and case folding), `secret-name`, `ref-unsupported` (a frontmatter or HTML reference a Move cannot rewrite), `not-expressible` (no exact `media.track` form: a root-level name or a `*`; or a `!` pattern), `ignore-adjustment-required` (an ignore entry other than this exact path matches; several are named, one per line), `pattern-mismatch` (`--pattern` does not match the file), `invalid-pattern`, `pattern-unexpected` (`--pattern` or `--ignore-adjust` on Delete or Move), `ignore-adjust-unneeded` (`--ignore-adjust` names no entry that conflicts), `config-not-literal`, `config-invalid`, `inventory-too-large` (with `limit` `rewrittenNotes` or `preview`, or the scan's own) and `inventory-unscannable`. A finding not detected now exits `1` with `{ "status": "refused", "reason": "not-detected" }`, one whose fingerprint is not `<fp>` with `"status": "stale"`. Apply recomputes the plan and writes only when its `premiseDigest` equals `<digest>`, otherwise `"status": "stale"` with nothing written; it returns `{ "status": "applied"\|"stale"\|"refused"\|"interrupted", "id", "action", "journal", "reason"?, "refusals"?, "files": [{ ...file, "state": "created"\|"changed"\|"removed"\|"unchanged" }], "copySha256"? }`. The caller (`--journal`) must retain every listed pre-image first and compensates from it: this command never compensates, and `interrupted` names what it wrote before a step failed. Move is `link` then `unlink` and never overwrites; across file systems it refuses `exdev`. A copy streams into a private `.part` beside the destination and publishes it with `link`. `persist` and `keep-copy` splice the exact `media.track` entry (removing an exact `media.ignore` of the same path) into a literal `brain.config`, parsed as syntax and never evaluated, then verify the written lists and that the file classes `TRACK`. Additive in 0.45.0 (#2781): `--pattern` splices that broader `media.track` rule instead, which must match the file; `--ignore-adjust <entry>` also removes the one broader `media.ignore` entry that would still win. Such a broader change (`"scope": "pattern"`, or a non-null `ignoreAdjust`) previews `matches` (each a `brain config media` `matches` object: `track` for the added entry, `ignore` for the removed one) and an `approvalDigest` over the config SHA-256, the diff and every match. Apply then needs `--expect-approval <approvalDigest>`: without it `"status": "refused", "reason": "approval-required"`, with another `"status": "stale", "reason": "stale-approval"`, nothing written either way. An exact change previews `"matches": null, "approvalDigest": null` and needs no approval. `keep-copy` does not record the kept entry; `brain hygiene keep-copy` does, after the caller verifies the copy. Additive in 0.45.0 (#2781): `media` is what one anchored read of the source's first 64 KiB says, parsed by header alone: `width` and `height` in pixels for PNG, GIF, JPEG, WebP and BMP and for the first visual track of an MP4/MOV, `durationMs` for an MP4/MOV/M4A whose `moov` box starts within the read (only its fully read children count) and for a WAV, each `null` when the header does not say; `media` is `null` when the source cannot be read. It is descriptive and not part of the premise. Linux only for apply (`platform-unsupported`) |
| `brain travel validate --json` | `{ "validation": { "valid": boolean, "files": number, "issues": [{ "file", "level": "error", "message" }] } }` — read-only canonical format, reference and asset checks. `files` counts successfully parsed travel/trip/place documents. Exit `0` when valid, `1` on domain errors. File paths are root-relative; messages are prose |
| `brain travel migrate [--dry-run] --json` | `{ "migration": { "path", "changed": boolean, "dry_run": boolean } }` — `path` is `brain.config.ts` or `brain.config.json`; `changed` reports the proposed edit even during dry run. Reapplication reports false without a write. Refusals exit `1` with actionable stderr and no success envelope |
| `brain travel photo <files> --to <dir> [--name <descriptor>] [--date YYYY-MM-DD] [--force-date] --json` | `{ "photo": { "files": [{ "source", "output", "width", "height", "bytes", "captured_at": string \| null, "location": { "lat", "lon" } \| null, "date_source": "exif" \| "flag" \| "none" }], "errors": [{ "source", "message" }] } }` — [photo and naming contract](frontmatter.md#travel-photo-copies); exit `0` for complete success, `2` for input failures, `1` for usage/output-directory refusal without an envelope |
| `brain travel route <url\|file> --to <dir> [--name <label>] [--date YYYY-MM-DD] [--trim-start-m N] [--trim-end-m N] --json` | `{ "route": { "source_kind": "local_gpx" \| "gpx_url" \| "komoot_tour" \| "komoot_smarttour", "gpx": string, "date_source": "flag" \| "none", "distance_km": number, "ascent_m": number \| null, "altitude_min_m": number \| null, "altitude_max_m": number \| null, "shape": "loop" \| "one_way" \| "unknown", "recorded_duration_s": number \| null, "points": number, "segments": number, "trim": { "start_m": number, "end_m": number }, "warnings": string[] } }` — With `--name`, the stem is `[<date>-]<slug(label)>`; dates come only from a valid flag, never GPX timestamps. `date_source` is `flag` only when that date is applied to a requested name, otherwise `none`. Without `--name`, legacy names stay unchanged. Naming validation follows the [photo rules](frontmatter.md#travel-photo-copies). `gpx` is the new root-relative asset path. All metrics describe serialized retained geometry. Nonnegative cuts use metres, with a 1 mm minimum for a nonzero cut. Missing elevations/timestamps stay `null`; segment gaps are excluded. Exit `0` after creating a new file, `1` with stderr and no success envelope on refusal. Existing outputs and sources are preserved. Outdooractive URLs currently refuse pending written site permission (#568). [Metric and trimming semantics](../../packages/module-travel/README.md#route-import) are part of this contract; warnings are prose |
| `brain travel sync [--check] --json` | `{ "sync": { "check": boolean, "files": string[] } }` — regenerates the trip and place registry regions; `files` are the root-relative registries written (or stale, with `--check`). Exit `0` when written or current, `1` for `--check` with stale registries, and `1` with stderr and no envelope when a canonical record is invalid or a region is malformed; nothing is written then. [Registry contract](frontmatter.md#travel-registries) |
| `brain jobs scrape --json` | `{ "report": ScrapeReport }` — a module command, listed here because a hosting container runs it on a schedule (see Consumers). `sources[].status` added in 0.37.0 |

The nullable tag declaration correction (#702) is an approved pre-1.0
breaking minor: `SearchResult.tags` is `string | null`, and
`RerankCandidate.tags` is optional `string | null` (other sources may omit it).
TypeScript clients and external rerankers must handle null before using
string methods; for text display, use `result.tags ?? ""` locally. Runtime
CLI/MCP/HTTP values, injected reranker inputs and built-in Jev requests retain
their existing behavior. See [provider migration](../extending/rerankers.md#nullable-tags-migration).

`SearchResult` fields: `path`, `title`, `type`, `snippet`, `score`,
`tags` (comma-separated string or `null` when no tags),
`status`, `relevance`, `updated` (`YYYY-MM-DD`), `summary` (string or
`null`), `deadline` (`YYYY-MM-DD` or `null`; additive in 0.38.0),
`generatedFrom` (the document's `generated_from`, string or `null`; additive in
0.38.0), `supersededBy` (present only on a document another one
`supersedes`: that document's path; additive in 0.38.0), plus ranking
metadata. With `brain search --chunks` (additive in 0.38.0), each result also
carries `chunks`: its indexed chunks that match the query as the full-text
lane reads it (the same tokenizer, `search.language` and stopwords), best
first, as `{ "path", "chunk_index", "heading", "content", "score" }`. `heading`
is the section the chunk comes from (`(intro)` before the first, `Section
(cont.)` and `Section › Sub` for the pieces of a long one); `score` is the
chunk's BM25 relevance (heading weighted 2, content 1), higher is better. A
result with no such chunk, every result of a filter-only search or of a query
with no word in it, and every result on an index from before schema 12 have an
empty list. If chunk matching fails, the results stand with empty lists and
`warnings` says so, as for a failed search lane. Without `--chunks` there is
no `chunks` key. Treat unknown fields as
additive; never rely on field order.

`ListedDocument` fields: `path`, `title`, `type`, `relevance`, `status` and
`updated` (strings); `summary` (string or `null`); `deadline` (`YYYY-MM-DD`,
or `null` when the frontmatter sets none; additive in 0.38.0); `tags` (the document's tags
joined with `", "`, or `null` when it has none — a string, not an array);
`score` (always `0`, since a filter has nothing to rank) and `snippet` (always
`""`).

<a id="auditissue"></a>

#### `AuditIssue`

`AuditIssue` fields: `path`, a repo-relative document path or a
parenthesised sentinel for an issue that belongs to no one file — `"(corpus)"`
for the corpus-wide `tag-noise` check, `"(module)"` for a failing module check
— so a consumer must not open a `path` that starts with `(`; `severity`, one of `"error"`,
`"warning"`, `"info"`; `category`, a string naming the check; `message`; and
`suggestion`, a string present only when the check has one. Three optional
fields are additive in 0.40.0, each present only on the categories named:
`count` (a number) and `examples` (strings) on `todo` and `verify`, and
`target` (a string, the wiki-link target as written) on `broken-link`.
Optional `evidence` (a string) is additive in 0.45.0 (#5150, #5151): core
audit populates it directly on `type-mismatch` (the document type), `budget`
(the canonical policy key), `past-date` (`<date>: <line text>`), `fact-drift`
(`<key>=<found>`), `repeated-text` (the 80-character paragraph snippet),
`module-hygiene` (the module name) and `duplicate-title` (the trimmed
duplicate title) so `brain hygiene` computes `{category}|{path}|{evidence}`
IDs without reverse-parsing English prose in `message`. Core
categories are `staleness`, `propagation`, `index-lag`, `stale-draft`,
`tag-noise`, `todo`, `verify`, `type-mismatch`, `orphan`, added in 0.38.0
additively, `budget`, `review-overdue`, `past-date`, `fact-drift`,
`repeated-text`, `index-stale` and `duplicate-title`, and added in 0.40.0
additively, `broken-link`.

`todo` and `verify` are one issue per document and category, both `info`
(**breaking in 0.40.0**: they were one issue per marker, and `verify` was a
`warning`; the maintainer ruling is on
[#394](https://github.com/schlessera/brain-kit/issues/394), the reasoning in
[decisions/audit-markers.md](../decisions/audit-markers.md)). A marker is a
`[TODO: …]` or `[VERIFY: …]` span in the body, as before. `count` is the
number of markers of that kind in the document, and `examples` the first
three of them, in source order, each as written. A document with both kinds
has two issues. `message` is `<n> TODO marker(s): <examples>` (with `, the
first 3` after the count when there are more than three), and the same for
`VERIFY`. A document whose frontmatter declares `verification: unverified` has
exactly one `verify` issue, markers or not: its `message` starts `Declared
verification: unverified`, followed by `; ` and the marker summary when it also
has inline markers, and its `count` is the number of inline markers, `0` when
it has none. A document that does not declare it is judged by its markers
alone; the absence of the declaration never means verified. Migration: a
consumer that counted `todo` or `verify` issues to count markers should sum
`count` instead, and one that treated a `verify` issue as must-fix should read
it as informational.

`broken-link` is a wiki-link in a document's body that resolves to nothing,
one `warning` per source document and target, with the target in `target`
and a `message` worded exactly as `brain validate` words the same link
(`Unresolved wiki-link: [[x]]`, or `Ambiguous wiki-link: …` when the name
matches several documents and none is a same-directory sibling). Resolution
is the indexer's own, the one `brain validate` uses: path suffixes,
basenames, same-directory disambiguation, directory anchors, `[[target#heading]]`
and `[[target|label]]`, then `aliases`. So a link `brain validate` accepts is
never a `broken-link`, and on a current index the issues are the rows
`brain stats` counts as `brokenLinks`.

`duplicate-title` is a non-archived
markdown document whose exact title another non-archived one shares, one
`info` issue on each, with the others' paths in `message` and the trimmed
duplicate title in `evidence` (additive bug fix in 0.45.0, #5151: adding a
third document with the same title keeps existing `duplicate-title` hygiene
IDs unchanged; pre-0.45.0 `duplicate-title` dispositions re-surface once via
`previousId`).
`fact-drift` is a document that restates a keyed fact (`taxonomy.facts`) with a value other than
the one in its source's `facts:` frontmatter, one issue per document per fact,
`warning`, with `message: "<key>: found <x>, canonical <y>"`; the source is
never reported, nor a document that lists the key in `facts_ignore`. `repeated-text` is a
top-level paragraph of at least 200 characters (whitespace collapsed; code, a
list, a quote or a heading is not a paragraph) that at least 5 documents
carry, one `info` issue per paragraph with `path: "(corpus)"`, the document
count, the first three paths and the paragraph's first 80 characters in
`message`. `index-stale` is an `_index.md` with a `registry:` block whose
generated table no longer matches its children (or whose block is invalid),
`warning`; such an index is never reported as `index-lag`. `budget` is a canonical document
over its `taxonomy.canonicalPolicy.<key>.maxTokens`. `review-overdue` is a
passed `next_review` (strictly before today; a review due today is not
overdue), or a lapsed `canonicalPolicy.<key>.reviewDays` cadence, never on an
archived document, and one issue per document.
`past-date` is a line in a canonical document with a policy that names an
earlier `YYYY-MM-DD` day, with the line number in `message`. All three are
`warning`. `taxonomy.canonicalPolicy` is an optional `brain.config` key,
defaulting to `{ currentFocus: { maxTokens: 1000 } }`. Modules add their own, and a failing
module check reports as `module-hygiene` with `path: "(module)"`, so treat the
set as open.

<a id="brain-eval---json"></a>

#### `brain eval --json`

Added in 0.38.0. The query-set format and how to read the numbers are in
[evaluating-search.md](../evaluating-search.md).

The values below illustrate the envelope. Actual fixture ranks are recorded
in `packages/core/fixtures/corpus/evals/expected-ranks.json`.

```jsonc
{
  "schema_version": 1,           // bumped when a field below changes meaning
  "meta": {
    "version": "0.38.0",         // the installed @schlessera/brain
    "source": null,              // the core package's directory when it runs
                                 // from a checkout; null when installed
    "set": "evals/retrieval.jsonl", // brain-relative when inside the root
    "set_sha256": "1dcc…",       // of the set file's bytes
    "queries": 27,
    "documents": 25,             // rows in the index, assets included
    "embedding_model": null,     // the provider id when a vector lane ran
    "modes": ["fts"],            // --mode all → ["fts", "vector", "hybrid"]
    "rerank": "heuristic",
    "reranker": null,            // the judgment reranker's id with its pinned
                                 // model ("jev:jev-1.13.0") when rerank is jev
                                 // (additive in 0.39.0)
    "k": [1, 3, 10],
    "pool": 20,                  // results fetched per query: max(20, k)
    "now": "2026-07-12T09:00:00.000Z" // the instant recency and selectors were
                                 // measured from: the set header's now, else
                                 // --now, else the wall clock
  },
  "rows": [
    // Per mode: one overall row over the answerable queries (class null),
    // then one row per class in the set's first-seen order.
    { "mode": "fts", "class": null, "n": 26,
      "hit_at": { "1": 0.73, "3": 0.88, "10": 0.96 },  // keyed by each k
      "mrr_at_10": 0.81,
      "oracle": 0.96,            // share with an expected path in the pool
      "top1_score_median": 3.84,
      "current_first": 0.5 },    // share of the row's queries with `stale` paths
                                 // that rank the current one first; null when
                                 // none has any (additive in 0.38.0)
    // A no-answer class is never scored: hit_at, mrr_at_10, oracle and
    // current_first are null.
    { "mode": "fts", "class": "no-answer", "n": 1,
      "hit_at": null, "mrr_at_10": null, "oracle": null, "top1_score_median": 1.37,
      "current_first": null }
  ],
  "per_query": [
    { "mode": "fts", "id": "calypso-guide", "class": "alias", "q": "the Calypso guide",
      "expected": ["studies/star-bearings.md"],
      "rank": 2,                 // of the first expected path in the pool; null when absent
      "hit_at": { "1": false, "3": true, "10": true },  // null for no-answer
      "rr": 0.5,                 // 1/rank, 0 below rank 10; null for no-answer
      "top1_score": 4.02,        // null when the search returned nothing
      "top": ["studies/navigation/overview.md", "studies/star-bearings.md"],  // up to max(k) paths
      "current_first": null }    // with `stale`: the first expected path ranks above
                                 // every stale one, or no stale path is in the top
                                 // max(k); null without `stale` (additive in 0.38.0)
  ],
  "warnings": []                 // findings that do not refuse the run
}
```

Every `row` carries the same eight keys and every `per_query` entry the same
eleven; a consumer must treat an unknown additional key as additive. `hit_at`
keys are the `--k` values as strings. A query set of only `no-answer` queries
has no overall row.

The command refuses, exiting `2` with the reason on stderr and nothing on
stdout or in `--out`, when the set is missing or empty, an expected or `stale`
path is outside the brain (symlinks followed), not a file, or not in the index,
a selector selects no document, the index is older than the markdown on disk or
an indexed file cannot be read to tell, or a requested lane degraded (any
`warnings` from the search, such as `--mode vector` with no embedding
provider). Usage errors exit `2` as well under `brain eval` (every other
command keeps `1`), so `1` only ever means a failed `--baseline` gate: a
malformed set line (named by number), a value option given no value, a `--k`
cutoff above 1000, an `--now` that is not an ISO date, and an `--out` outside
the brain, which is refused before any search runs. `--set` and `--out` resolve against the brain root.

The query-set format (additive in 0.38.0): the optional first-line header
takes `now` (an ISO date or timestamp), and no other key. A query gives either
`expected` or `expect.select`, a selector `{ type?, field, after? | before?,
order, take }` over frontmatter dates, whose resolved paths are printed as that
query's `expected` in `per_query`; it considers only documents the indexer
indexes (with `title` and `type`) and real calendar dates, and a `now` or bound
naming a day that does not exist is refused. An optional `stale` list of paths feeds
`current_first`. When the header sets `now` and `--now` differs, the header
wins and `warnings` says the flag was ignored.

`warnings` names each indexed document that contains the set's queries, as
`contamination: <path> contains the text of <n> of the set's queries (<ids>)`,
when it contains one query of four or more words or three queries of any
length, not counting queries that list that document among their expected
answers; a query matches as whole words, ignoring case and collapsing
whitespace, in the same bytes the freshness check read. With `--strict`, such
a document refuses the run (exit `2`) instead (additive in 0.38.0).

With `--context [--budgets 1000,4000,8000]` the envelope gains a `context`
block (additive in 0.38.0); every other key is unchanged. Each query runs
through the assembler `brain context` uses, at each budget, with the run's
`now`:

```jsonc
"context": {
  "budgets": [1000, 4000, 8000],
  "rows": [                       // one per budget
    { "budget": 1000,
      "n": 26,                    // answerable queries, the denominator below
      "answer_present": 0.81,     // null when n is 0
      "budget_used": { "median": 0.97, "p10": 0.9, "p90": 0.99 } }  // nearest rank over all
                                  // queries; an even sample's median is the lower middle value
  ],
  "per_query": [                  // one per query and budget
    { "budget": 1000, "id": "calypso-guide", "class": "alias",
      "answer_present": true,     // null for a no-answer query
      "budget_used": 0.97,        // the assembler's estimateTokens(output) / budget
      "sections": { "identity": 1, "focus": 1, "results": 5, "related": 3 } }  // related: documents listed
  ]
}
```

`answer_present` is true when an expected path is one the assembler reports it
included as a search hit, or as the source of the identity or current-focus
section. The assembler reports its own sections, so text inside a document (a
quoted heading, a fenced example) never counts. A document in the `### Related`
list does not count either: only its summary line is there. A query's optional `answer` string makes it look for that text
instead, ignoring case and whitespace; a `no-answer` query may not carry one.
`--budgets` without `--context` is a usage error. Search warnings from the
assembler (a keyless brain has no vector lane) are reported once each in
`warnings`, prefixed `context: `, and never refuse the run.

`--baseline <file>` compares the run, query by query, against a stored one (a
`--json` envelope written with `--out`), and adds a `baseline` block (additive
in 0.38.0):

```jsonc
"baseline": {
  "file": "evals/baseline.json",   // null under --redact
  "version": "0.38.0",             // the version the baseline was recorded with
  "comparable": true,
  "not_comparable": [],            // why not, when comparable is false
  "only_in_baseline": [],          // query IDs one run lacks (--allow-set-change)
  "only_in_run": [],
  "modes": [
    { "mode": "fts",
      "hit_at": { "1": { "lost": ["knee"], "gained": [], "unchanged": 25, "sign_test_p": 1 } },  // per k
      "per_class": [ { "class": "exact", "hit_at": { "1": { "lost": ["knee"], "gained": [], "unchanged": 4 } } } ] }
  ],
  "gate": { "max_net_loss": 2, "must_pass": [], "failed": false, "reasons": [] }
}
```

`lost` and `gained` list query IDs that hit at k in one run and not the other;
a no-answer query is never compared. `sign_test_p` is the exact two-sided sign
test over the discordant queries, reported for information only. The gate
fails (exit `1`) when lost minus gained on hit@1 reaches `--max-net-loss`
(default 2) in any mode, or when a query in a `--must-pass` class (comma
separated) is lost. The runs are not comparable (exit `3`) when their schema,
modes, embedding model or k differ, or, without `--allow-set-change`, their
set hash or query IDs do; with it, only the queries both runs have are
compared. A missing or unreadable baseline is refused (exit `2`) before any
search runs, `--k` must include 1, and the gate flags need `--baseline`.

`--redact` removes `q`, `expected` and `top` from each `per_query` entry,
nulls `meta.set`, `meta.source` and `baseline.file`, and replaces `warnings`
(which name documents) with a count, in the output (`--json` and the human
report alike) and in `--out`. With `--lint` it nulls `meta.set` and replaces
`warnings` (which quote titles and query words) with a count. On stderr, a refusal keeps its reason, which
carries counts and query IDs, and replaces its details (which name documents)
with a count, and a malformed set or baseline is named by file and line
without the parser's words. An error that repeats a path given on the command
line (`--set`, `--baseline`, `--out`) still names it. A redacted run still
works as a baseline. A baseline is refused (exit `2`) unless every query
appears once in every mode it names, keeps its class across modes, and has a
hit or miss at every k, with `hit_at` null exactly for the `no-answer` class.

<a id="brain-index-counters"></a>

#### `brain index` counters

Each counter describes this run, not the index as a whole, and they do not
partition one another:

- `total` — markdown files the scan found. It includes files the run then
  skipped as unreadable or missing `title`/`type` (each skip is a `SKIP:`
  warning on stderr), so `added + updated + unchanged` can be less than it.
- `added` / `updated` — markdown documents written this run that were not /
  were already in the index. Under `--force` every parsed file is one or the
  other.
- `unchanged` — markdown documents left alone because their content hash
  matched. Always `0` under `--force`.
- `deleted` — index rows the deletion sweep removed because their file is
  gone, markdown and assets alike. It is not part of `total`: deleting the
  last document reads `total: 0, deleted: 1`. Under `--force` every markdown
  row is wiped before the sweep runs, so a markdown file removed since the
  last run is not counted (`deleted: 0`); only removed assets are.
- `chunks` — chunks written this run: those of the added and updated
  documents, plus one per asset indexed.
- `embeddings` — vectors written this run, text chunks and assets together.
- `assets` — images and PDFs (re)indexed this run. Assets are only indexed
  on an `--embeddings` run, so it is `0` otherwise. Since 0.38.0 an asset git
  ignores is never indexed, so it is not counted here, and one that becomes
  ignored is removed and counted in `deleted`, like a deleted file. Ignored
  markdown is still indexed. `brain stats` `size.corpus` leaves ignored assets
  out by the same rule.
- `graphMs` / `graphNodes` — the graph rebuild's wall time and node count.
  Both are `0` when this run did not rebuild the graph: either nothing it
  depends on changed and the previous tables were reused, or the rebuild
  failed, which also prints `Graph precompute failed: …` on stderr and keeps
  the previous tables. The JSON alone does not tell those two apart.

`brain stats --json` grew two nested blocks in 0.37.0. Nothing was removed or
renamed, so a consumer reading only the flat counts other than `embeddings`
needs no change.

One flat count changed in 0.37.0, and it is the one breaking change in this
shape: `embeddings`, which was a `number` and is now `number | null`.

It changed value first. Before 0.37.0 the command counted `vec_chunks` on a
read-only connection that had never loaded sqlite-vec, so the query raised
`no such module: vec0` and a bare `catch` reported `embeddings: 0` — on a fully
embedded brain as much as on a keyless one. It now loads the extension before
counting, so on any host where sqlite-vec loads, `embeddings` is the real number
of stored vectors. A consumer that treated `0` as "this brain does not embed"
was reading a measurement failure, and will now see the true count; one that
charted the figure over time will see a step at this version, not a
re-embedding run.

It also changed type. When the brain has a `vec_chunks` table and sqlite-vec
will not load on this host, the count cannot be taken, and `embeddings` is
`null` rather than a `0` that reads exactly like a brain holding no vectors. A
brain with no `vec_chunks` at all still reports `0`: there is nothing to count,
and that is known. A consumer doing arithmetic on the field must handle `null`
(the maintainer ruling is on
[#169](https://github.com/schlessera/brain-kit/issues/169)). When the cause is
the extension, `brain stats` also prints `sqlite-vec not available: <cause>` on
stderr, never on stdout.

```jsonc
{
  // health: what needs attention. A figure that cannot be known is null,
  // never 0 — an unmeasurable ratio must not read as a failing one.
  "health": {
    "brokenLinkRate": 0.054,       // brokenLinks / links; null when there are no links
    "embeddingCoverage": null,     // eligible chunks with vectors / eligible chunks; null when this brain neither
                                   // embeds nor holds vectors, has no eligible chunks, or vectors cannot be read
    "stale": 2,                    // past the per-type staleDays — the `brain audit` definition
    "orphans": 1,                  // no link either way, honouring orphanExempt — likewise
    "untagged": 1,                 // non-archived markdown documents with no tags
    "thresholds": { "coverageFloor": 0.9, "brokenLinkCeiling": 0.05 }
  },
  // size: what the brain weighs. brain.db is disposable; its size is a
  // rebuild-cost figure, not a claim that it holds authoritative state.
  "size": {
    "corpus": { "bytes": 22231, "files": 29 },   // null when a directory under the
                                                 // root could not be read, or a file
                                                 // in it could not be stat'd (#5249)
    "db": {
      "bytes": 453208,     // null when brain.db is not a file, or its write-ahead
                           // log exists but could not be stat'd (#5249)
      // A table that cannot be counted because this connection lacks it or its
      // virtual-table module is left out. Any other failure (corruption, a busy
      // database, an I/O error) fails the command instead (#5249).
      "tables": { "documents": 25, "links": 37 },
      // Live vectors against the slots sqlite-vec has allocated for them.
      // Deleted vectors leave slots it never reuses; `brain index --compact`
      // (and `brain maintain`, when fewer than half are live) reclaims them.
      // Each is nullable on its own. `live` is null when the vector table
      // exists and sqlite-vec will not load, so it cannot be counted.
      // `allocated` is null then too, and also when the extension loads but
      // its chunk table is not in the shape this version knows — so `live`
      // can be a number while `allocated` is null. Both are 0 when there is
      // no vector table. Additive in 0.38.0.
      "vectorSlots": { "live": 3030, "allocated": 7168 }
    },
    "freeBytes": 643825672192     // null when the platform call fails
  }
}
```

`stale` and `orphans` are the same counts `brain audit` reports in its
`staleness` and `orphan` categories, from the same per-type `staleDays` /
`orphanExempt`. `brain stats` does not carry a threshold of its own; the only
configuration it adds is the `stats` block on `brain.config.*`
(`coverageFloor`, `brokenLinkCeiling`, both ratios in 0..1), which supplies the
`health.thresholds` echoed above and defaults to the values shown when absent.

<a id="embedding-eligibility-and-coverage-semantics"></a>

### Embedding eligibility and coverage semantics

`taxonomy.types.<type>.embed` is an optional boolean. With no effective value,
it defaults to `true`. `false` keeps the document/chunk keyword indexes,
links, audit and ordinary counts, but excludes that type from chunk-context
and vector generation. It also removes existing vectors on the next index
pass, even without `--embeddings` or a content change. Enabling the type again
makes missing vectors eligible for the next embeddings pass. The policy
applies to markdown and image/PDF vectors, including cache and carried-vector
reuse; asset description enrichment remains independent.

`health.embeddingCoverage` is **eligible chunks with vectors / eligible
chunks**, using the current resolved taxonomy for both sides. Stored vectors
for opted-out types cannot inflate the numerator. `chunks` and `embeddings`
remain total inventory counts; they must not be divided to reconstruct this
health ratio. Zero eligible chunks returns `null` and carries no coverage-floor
verdict. An unavailable/unreadable vector store is still unknown (`null`), as
is a brain that neither embeds nor holds vectors. The field remains
`number | null`; no competing coverage ratio is added.

**Migration note:** this is an approved pre-1.0 semantic break
([maintainer ruling](https://github.com/schlessera/brain-kit/issues/429#issuecomment-5906802435)).
Previously coverage used all stored vectors / all chunks. Consumers must use
the supplied health field and handle its null cases. A coverage increase after
opting out a type reflects the new denominator, rather than new embeddings.
Older committed stats-history snapshots retain their recorded semantics; an
index rebuild does not rewrite them. See the
[eligibility decision](../decisions/embedding-eligibility.md).

<a id="recorded-corpus-trend-verdicts-additive-in-0400"></a>

### Recorded corpus trend verdicts (additive in 0.40.0)

`brain stats --json` and `--history --json` include `trends`, and the `stats`
entry of `brain maintain --json` carries the same object. Briefing retains
plain text and includes only warning explanations. The measurement itself
is current; the CLI enriches it with history. The library function behind it
is first-party only (#1053).

`trends` is `{ evaluatedAt: <ISO timestamp>, verdicts: [...] }`, with exactly
one verdict for each `metric`: `embeddingCoverage`, `brokenLinks`, `orphans`.
Each verdict has:

- `state`: `warning`, `measured-no-warning`, `insufficient`, `stale`, or
  `incomparable`. An unusable comparison never becomes a healthy verdict.
- `baseline` and `recent`: `{ start, end, dates, samples, median, countMedian,
  versions }`. Dates are inclusive UTC calendar dates; `dates` lists the
  actual valid daily observations and `samples` their count. Missing or
  invalid values are excluded, not zero. `versions` lists known strings used
  (a missing version still causes incomparability). `countMedian` is only
  populated for the paired broken-link counts, otherwise null. Coverage and
  broken-link `median` values are ratios, not percentages.
- `latestAt`: the latest used recording timestamp, or null. Future dates and
  recordings, and timestamps inconsistent with their stated UTC day, are
  excluded. Duplicate days use the existing history reader's semantics.
- `change`: recent minus baseline median; `countChange`: the paired
  broken-link count delta; `relativeChange`: the orphan delta / baseline,
  null at a zero baseline. Inapplicable fields and changes for unusable
  comparisons are null. Partial window medians remain available as evidence.
- `rule`: `{ minimumSamples: 3, maximumAgeHours: 48, minimumChange,
  minimumCountChange, minimumRelativeChange, currentThreshold }`, naming the
  effective fixed rule and configured floor/ceiling. Inapplicable fields are
  null. `message` is the core-owned explanation, reused verbatim by consumers.

Recent is today minus 6 days through today; baseline is today minus 13
through minus 7. Each needs at least 3 valid days. Medians use the ordinary
mean of the middle two values for even samples. Freshness is inclusive at
48 hours. State precedence is insufficient samples, incompatible provenance,
stale observations, then measured classification. A `--since` filter does
not change the evaluation windows or sample membership.

Coverage warns for a fall >= 0.05 and recent strictly below `coverageFloor`.
Broken links warn for rate rise >= 0.01, count rise >= 3 and recent rate
strictly above `brokenLinkCeiling`; rate and count use the same valid paired
rows, with a positive link denominator and a recorded rate matching count /
links. Orphans warn for absolute rise >= 5 and relative rise >= 0.20; from
zero only the absolute gate applies. Decisions use unrounded values; numeric
evidence and the explanation preserve enough precision to separate boundaries.
These are initial uncalibrated policy thresholds, not inferred causes.

Version compatibility is conservative and explicit. Reviewed 0.37.0/0.38.0
coverage uses total chunks; 0.40.0 uses eligible chunks. They cannot be mixed.
Development histories labelled 0.39.0 can contain either definition, so their
coverage is incomparable. Broken-link/orphan definitions are compatible
across those four exact versions. Other, missing or prerelease versions are
unsupported until reviewed. See the [trend decision](../decisions/stats-trends.md)
for provenance evidence and rejected alternatives. Old snapshots and
recording/retention rules are unchanged.

A current-value finding takes precedence for its metric; the PWA adds trend
evidence to that existing notice instead of a second warning. Complete
comparisons remain in receipts. An incomparable metric chart is replaced by
its explanation rather than connecting incompatible definitions.
Missing/stale/incomparable history produces
no alert or healthy claim there or in briefing. Malformed JSONL still follows
the reader's existing explicit-error behavior; it is never silently repaired.

<a id="stats-history-additive-in-0400"></a>

### Stats history (additive in 0.40.0)

`brain stats --record`, and the `stats` step of `brain maintain`, keep the
day's figures as one line of `.stats-history.jsonl` at the brain root. The
file is committed with the brain: `brain.db` is disposable, so the history
cannot live there, and `brain index --force` never touches it. Nothing indexes,
validates or audits it, and `size.corpus` does not count it.

- One snapshot per UTC day. A second recording the same day replaces that
  day's line. Every recording rewrites the file sorted by date, one line per
  day, and the file is `merge=union` in `.gitattributes`, so a merge of two
  clones' histories never conflicts; two lines for one day resolve to the
  later `at`.
- Retention: every day for the last 90 days, then the latest snapshot of each
  ISO week.
- A line that is not a JSON object with a `YYYY-MM-DD` `date` (a conflict
  marker left by a merge, say) fails both the recording and `--history`, and
  the file is left untouched to be fixed by hand.
- Recording does not change current figures in `brain stats --json`; trend
  evidence uses history available before the write. A later command can see
  the newly recorded day. The recording note goes to stderr.

A line holds `date`, `at` (ISO timestamp), `version` (the brain-kit version
that recorded it), the flat counts and breakdowns of `brain stats --json`,
`health` without `thresholds`, and `size` flattened to totals: `corpusBytes`,
`corpusFiles`, `dbBytes`, `dbRows` (the sum of `size.db.tables`),
`vectorsLive`, `vectorsAllocated`, `freeBytes`. The line format is not the
contract; `--history --json` is:

```jsonc
{
  "dates": ["2026-09-28", "2026-09-29"],       // index i of every array is one snapshot
  "recordedAt": ["2026-09-28T03:00:00.000Z", "2026-09-29T03:00:00.000Z"],
  "versions": ["0.40.0", "0.40.0"],
  "documents": [24, 25], "tags": [43, 43], "links": [37, 37],
  "brokenLinks": [2, 2], "chunks": [24, 25], "embeddings": [0, 0],
  // Every key any snapshot had. A key missing from a snapshot that has the
  // breakdown is 0 there; a snapshot without the breakdown reads null.
  "byType": { "note": [2, 3], "project": [6, 6] },
  "byStatus": { "active": [22, 23] },
  "byRelevance": { "primary": [15, 16] },
  "health": {
    "brokenLinkRate": [0.054, 0.054], "embeddingCoverage": [null, null],
    "stale": [11, 11], "orphans": [1, 1], "untagged": [1, 1]
  },
  "size": {
    "corpusBytes": [22101, 22647], "corpusFiles": [28, 29], "dbBytes": [344064, 344064],
    "dbRows": [340, 352], "vectorsLive": [0, 0], "vectorsAllocated": [0, 0],
    "freeBytes": [30714716160, 30714716160]
  }
}
```

A field a snapshot does not carry, because the version that recorded it did
not have it, reads `null` in that snapshot's slot, never `0`; so does a figure
`brain stats` reported as `null`. No history is empty arrays, not an error.

`brain jobs scrape --json` prints `{ report }` and nothing else. Its per-source
rows gained a `status` in 0.37.0, additively — every earlier field keeps its
name and type — because the count alone could not say what a zero meant. A
board that had nothing to offer and a board whose parser had stopped working
both reported `jobs_found: 0` with an empty `errors`, and that is what
[#37](https://github.com/schlessera/brain-kit/issues/37) closes.

```jsonc
{
  "report": {
    "sources": [
      {
        "source": "weworkremotely",
        // One of exactly four values. A consumer branches on this, not on the
        // count, and must tolerate an unknown fifth rather than assuming.
        //
        //   "ok"          rows came out. Pages that drifted are still listed
        //                 in `errors`, so `ok` does not mean "no errors".
        //   "empty"       EVERY page the board attempted came back readable,
        //                 and they said, in the board's own terms, that it
        //                 holds no postings — an API's own envelope with an
        //                 empty record list, a feed with a channel and no item
        //                 markup. One page that failed or was not recognised
        //                 denies the board this. The only zero-row state
        //                 allowed to carry an empty `errors`.
        //   "unparseable" a page arrived, did not say it was empty, and
        //                 yielded nothing: selector drift, a challenge page,
        //                 or markup from another site.
        //   "not_run"     nothing readable arrived at all — never invoked, or
        //                 every page failed before a body could be parsed
        //                 (robots.txt refusal, HTTP 410, no Chrome).
        "status": "unparseable",
        "jobs_found": 0,
        "jobs_new": 0,
        "jobs_updated": 0,
        // Detail-page enrichment (#36), added in 0.37.0 alongside `status`.
        // Counts of ROWS, never a claim about whether the board was read, so
        // none of them moves `status`. A non-zero `enrichment_failed` or
        // `enrichment_truncated` also has a line in `errors`;
        // `jobs_enriched` does not, since it is not a finding.
        //   jobs_enriched         rows with no description that got one from
        //                         their own detail page this run
        //   enrichment_failed     detail pages fetched that failed or carried
        //                         no description; those rows are still stored
        //   enrichment_truncated  rows left undescribed because the run's cap
        //                         on detail pages was reached
        "jobs_enriched": 0,
        "enrichment_failed": 0,
        "enrichment_truncated": 0,
        "errors": ["We Work Remotely https://weworkremotely.com/remote-jobs.rss: parsed 0 jobs from a page that does not say it is empty — selector drift, a challenge page, or markup that is not this board's"],
        "duration_ms": 4213
      }
    ],
    "dedup": { "checked": 0, "duplicates_found": 0 },
    "scored": 0,
    "total_new": 0,
    "total_errors": ["..."]   // every source's errors, concatenated
  }
}
```

The three enrichment counts are additive in the same way `status` was: nothing
earlier was renamed or retyped. A row the listing already described, or one an
earlier run stored with a description, is not fetched and appears in none of
them. A `--dry-run` fetches no detail pages, so they are all 0 there. A row
whose adapter never returned carries 0 in all three.

Every selected board gets a row, including one whose adapter never returned: it
appears with `status: "not_run"` rather than dropping out of `sources`, because
a missing row reads as a board that was never asked for.

The jobs database records the same judgement in `scrape_runs.status`: `ok` and
`empty` are `completed`, `unparseable` and `not_run` are `failed`. A board that
could not be read therefore stops advancing its cursor even when it threw
nothing.

<a id="durable-share-and-cli-intake-additive-679"></a>

## Durable share and CLI intake (additive, #679)

`brain queue add --server ORIGIN --key KEY [--credential-file FILE]
[--title TITLE] [--text TEXT] [--url URL] --json` queues intake on the UI server.
It does not replace `brain add`, index content or mutate the local brain.
It runs without a local brain configuration. At least one nonempty content
field is required, and the explicit key must match `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`.

The exact success envelope is `{ "queued": true, "created": boolean,
"threadId": string, "itemId": string, "stagingId": string }`, exit 0. Duplicate
key/content returns the original IDs with `created: false`. A different payload
for that key is refused. Queueing only creates a thread and triage item; neither
queueing nor `trusted` provenance authorizes filing or inference.

Transport failures in JSON mode are `{ "queued": false, "error": {
"code": string, "message": string } }`. Codes are `credential_file_invalid`
(exit 1), `unauthorized` (1), `key_conflict` (1), `queue_failed` (2 for a 5xx,
otherwise 1), `invalid_response` (2), and `server_unavailable` (2). The exact
unavailable-server result is `{ "queued": false, "error": {
"code": "server_unavailable", "message": "Queue server unavailable; retry with
the same --key." } }`. Normal CLI argument/usage errors keep the existing
stderr/exit-1 convention. Human success explicitly says content has not been filed.

`--server` must be an HTTP(S) origin, with no credentials, path, query or
fragment. HTTP is allowed only for loopback; other origins require HTTPS.
The optional private credential file contains exactly `{ "server": "ORIGIN",
"cookie": "SIGNED_PRINCIPAL_COOKIE_VALUE" }`, at most 4096 bytes, a regular
file with no group/other permission bits; symlinks are refused. Its normalized
server origin must match `--server` before any request. The cookie is the
existing `brain_ui_session` principal cookie, including a delegated credential
returned by `POST /api/auth/principals`; it retains its existing expiry and
revocation semantics. Cookie authentication applies in password mode; other
server auth modes keep their existing configured authority. No provider key,
ambient cookie environment variable or credential for another audience is read.
Requests have a 10-second timeout and never follow redirects; response JSON is
bounded to 64 KiB. The cookie is never emitted in an error or result.

The transport is protected `POST /api/queue`, whose strict request, response,
errors and recovery promises are specified in [HTTP API](../http-api.md#authenticated-cli-intake-additive-679).
Shares keep their existing 201 `ShareIntakeResult` envelope and interactive
confirmation flow, while the real app also records an untrusted triage item.
Unknown multipart authority fields are refused. Duplicate normalized shares
reuse the original staging result; source/principal provenance is server-owned,
immutable and separated from CLI dedup keys. Queue-backed staging is exempt
from legacy opportunistic pruning. Standalone staging retains its old lifetime.
No production autonomous dispatch is enabled by these additive surfaces.

## Diagram check (additive, 0.44.0, #2089)

`brain diagram check <file|-> --json`, supplied by the enabled diagrams module,
validates one standalone or fenced v1 spec. The complete input grammar, finding
paths/codes, result envelope, exit behavior and JSON Schema are specified in
[Diagram spec v1 and check](diagrams.md).

### Actor approval revision (#3580)

Actor runs use Actor-specific once/always/deny approval. Always is scoped to
brain, principal, bound account and immutable Actor id, across sessions,
builds and inputs. Legacy exact-build policy grants are retained as data and
are not widened into these approvals. `actors: deny` still refuses all runs;
`ask` and `allow` both require the Actor's first approval. JSON object input
and dataset output are not restricted by qualification profiles or schema
field allowlists; credential-extraction scanning applies. Pagination and
request/retention budgets remain transport and spending controls. Legacy
`max_result_items` and `max_result_bytes` policy values remain parseable but
do not truncate Actor content.

Catalog metadata requests also retain a platform/transfer estimate in the
ledger when no Actor is started; these estimates count in turn/session/day
budgets across processes and remain visibly estimated.

The shared ledger counts observed run cost plus estimated independent
platform requests, data transfer and storage. Reservations count alongside
inference in overall budgets. Caps are admission controls over those observed
and estimated costs, not a guaranteed final invoice. Terminal reports remain
reserved until a later observation at least ten seconds after first completion;
missing reports remain unknown. See the [current decision](../decisions/apify-actor-approval.md).

<a id="propagation-freshness-additive-0450-3452"></a>

## Propagation freshness (additive, 0.45.0, #3452)

`brain hygiene propagation [--dry-run] --json` returns one object:

```ts
{
  enabled: boolean;
  dryRun: boolean;
  settings: {
    enabled: boolean; profile: "conservative" | "balanced" | "permissive";
    minConfidence: number; crossChecks: boolean; maxFiles: number;
    timeoutMs: number; budgetMs: number; maxInputChars: number; exclude: string[];
  };
  model: string; questionVersion: string;
  acknowledged: number; reviewRequired: number; unavailable: number; deferred: number;
  changedFiles: string[];
  findings: Array<{
    path: string;
    status: "acknowledged" | "would_acknowledge" | "review_required" | "unavailable" | "deferred";
    reason: string; cached: boolean;
    fingerprint?: string; reference?: string;
    referenceKind?: "explicit" | "derivative-commit";
    answers?: Record<string, {
      type: "choice"; choice: string; confidence: number; probabilities: Record<string, number>;
    }>;
    sensitivity?: Array<{ minConfidence: number; currencyOnly: boolean; crossChecked: boolean | null }>;
    changesSinceReference?: Array<{ path: string; unifiedDiff: string }>;
  }>;
}
```

Disabled execution is a no-op with empty findings and no provider/index/log
work. Enabled execution refreshes the disposable index. Dry-run can call JEV
but writes no Markdown; its acknowledged count includes `would_acknowledge`
proposals. `acknowledged` with `cached: true` means an existing receipt passes
the current policy. `review_required` means a valid judgment failed an
acceptance gate, not a proved content defect. `unavailable` retains review
(for example `no-key`, `missing-scope`, `uncommitted-derivative`,
`missing-reference-history`, `historical-source-not-regular`, `input-size-limit`,
`config-changed`, `context-changed`, or provider errors). `deferred` is a run
limit, not acknowledgement. Future reason strings may be added.

With no profile configured, settings report `balanced`, `minConfidence: 0.7`
and `crossChecks: true`; `enabled` still defaults to false. Explicit profile,
confidence and cross-check settings override these defaults.

The concrete model is `jev-1.13.0`. The currency Choice must say `still_current`;
when cross-checks are enabled, both assertions and coverage Choices must say
`yes`. Every required confidence must meet the current floor. A higher floor
or extra questions can only remove acceptance on the same saved answers; no
averaging, voting or multiplication establishes a correctness probability.
`crossChecked: null` in sensitivity means those answers were not asked.
Fresh judgments carry the actual source diff; cached receipts need not recompute
or repeat it. No input is clipped to make it fit.

Successful typed judgments, including negative judgments, are stored in the
separate [Markdown receipt file](frontmatter.md#propagation-freshness-additive-0450-3452).
Only an accepted matching receipt suppresses propagation. Different source or
derivative bytes, scope, UTC observation day or model/question version invalidate
the match. Policy changes re-apply the current gates to cached answers; missing
additional answers require a new request. Disabling the feature stops honoring
the automation's receipts. Read-only audits never call the provider.

Ordinary enabled, non-dry-run `hygiene reconcile` and `hygiene next` run the
prepass when checks are available. Reconcile adds an optional `propagation`
report of this shape and includes its receipt path in `changedFiles` when
written. Existing fields and dispositions retain their meanings. Preview-only
`next --dry-run` starts no provider work, and reconcile dry-run does not run a
new model pass. Use the explicit `propagation --dry-run` to inspect prospective
automation. The operation exits 0 after reporting outcomes, including unavailable
and deferred cases; usage/configuration errors retain exit 1.


Hosted routine maintenance selects Git output conservatively: only a zero exit
and a complete JSON report with one successful Git step permit publication.
The host requests JSON itself for routine maintain and preserves explicit human
output using the CLI rendering. It drains at most 1 MiB into its result buffer,
independently of the caller, and allows five seconds after exit for stdout EOF.
Failed, skipped, malformed, oversized, unreadable or incomplete reports discard
all `.git/` output while other validated maintenance areas publish. Cron records
the host-owned publication result and named discard reason in maintenance
Activity; missing or unusable reports use the existing error outcome. Ordinary
non-maintenance commands retain coupled Git/worktree publication on nonzero
exit.
The successful-output publisher is unchanged by this selection rule.

### Google approval management (additive, #4212)

`brain google approvals --json` lists remembered approvals for the current
brain, across principals and connected account identities:
`{ ok: true, operation: "approvals", data: { approvals: [...] } }`.
Each row has `id`, `principal_id`, `brain_id`, `account_identity`, `operation`,
`entity` and `approved_at` (epoch milliseconds). `id` is an opaque revocation
identifier; `account_identity` is the host-resolved lowercased account address.

`brain google revoke <approval-id> --json` returns
`{ ok: true, operation: "revoke", data: { id, revoked: boolean } }`.
An absent or other-brain id returns `revoked: false`. Both commands use the explicit shared `BRAIN_GOOGLE_LEDGER`, without
opening the credential home. Owner-shell access is the standalone boundary. Neither command
creates approvals or manages hosted session allowances. Listing/revocation
works even when Google is disconnected. Success exits 0; storage
failure exits 1 with the existing `{ ok: false, operation, error: { code,
reason, message } }` envelope (`unavailable / ledger_unavailable` for storage).


### Gmail write command availability (#4213, #4214)

`gmail modify`, `gmail trash`, `gmail draft create|reply|update` and
`gmail send` retain their command grammar and operation names. `gmail draft
delete` left with draft deletion's removal from the v1 catalog (#4214): it is
a usage error, exit 1, with nothing on stdout, before any storage.

`gmail modify <message-id…> [--add LABELS] [--remove LABELS]` and `gmail draft
create --to … --subject … --body …` (#4213) run card-less, only where the
policy's `google.standalone.reversible` is `allow` and the operation's
effective mode is `allow`, with `BRAIN_GOOGLE_LEDGER` set
(`unavailable/ledger_unset` otherwise). The full decision runs before any
credential, ledger or request. Since #5128 the server's home
(`BRAIN_UI_GOOGLE_HOME` set) then refuses `unavailable/host_home`, as
`disconnect` does, before `ledger_unset`, the credential, the write lock, the
ledger or any request: the server's disconnect leaves the standalone inverses
to `disconnect`, which refuses the server's home, so none may belong to it.
A stored connection without the Gmail write
scope (status `scopes.write` not `true`) then refuses
`unavailable/write_scope_missing`, whose message says to run
`brain google connect --write`, before the write lock, the ledger or any
request (#5518), as the host's write tools do. The account's write lock (a mutex beside the
ledger) is held across the pre-reads and the write, and the body-free inverse
is committed in the ledger before Google is called. A write that takes the
lock reads the connection again before any request, settlement or record
(#5128): a disconnect kept since it started refuses `unavailable/disconnected`,
and a connection other than the one it started on (another grant, account or
connect time, as a reconnect leaves) refuses `unavailable/connection_changed`;
either sends nothing and leaves the ledger as it was. They return
`{ ok: true, operation: "gmail.modify", data: { message_ids, add_label_ids,
remove_label_ids } }` (`message_ids`: the messages that changed) and
`{ ok: true, operation: "gmail.draft.save", data: { draft_id, fingerprint } }`.
A modify that stopped at a failed call returns its refusal with
`partial: { changed_message_ids, unchanged_message_ids, unknown_message_ids }`
and keeps only the changed messages' inverse: confirmed, or `unknown` when the
failed call may have run and its message is in `unknown_message_ids` (#5577).
Each changed message is recorded in the ledger before the next call (#5520);
every write a process died in, one with no recorded message included, is
settled by the next write that takes the lock, before that write records its
own inverse and before expired inverses are removed. Its inverse becomes
`unknown`, and nothing runs again: a modify's is limited to the recorded
messages, with every other message it was to change in `unknown_message_ids`;
a draft create's keeps what it recorded, with no draft id, since Google's
answer never reached the ledger (#5577). A write whose record is unreadable
is settled `unknown` with its record kept exactly as stored, and stops no
other write's settlement and not the write that settles it (#5592). The write
prints one line to stderr with the number it settled, and one naming the id of
each unreadable one. An inverse expires seven days after its
write, and the next write removes expired ones, except an `unknown` one: it
is kept as the record of what may have changed, until `disconnect` purges the
account's standalone inverses (#5128, `stores` above). Past its expiry no inverse executes, whatever
its state; undo refuses it (#4217). A write that dispatched but whose ledger
or inverse is gone when it settles never succeeds (#5577). A change Google
confirmed, or a modify that confirmed messages before a call Google refused,
refuses `unavailable/recording_unavailable`, saying Gmail made the change (or
part of it) and its undo record is missing, with `partial` for a modify that
stopped and `draft_id` for a draft Google confirmed. When only the
confirmation of a whole change fails and its row is still in the ledger, the
row is kept `unknown`, never executable, with every message Google confirmed
the modify changed, the last one included when its own record failed too
(#5592), or the draft's id as `result: { id, verified: false }`. Any other
write keeps its own refusal, `outcome_unknown` and its
reason included, with its `partial` or unverified `draft_id`; its message
adds that its record could not be kept and says Gmail made part of the change
only when `changed_message_ids` is not empty. A modify whose messages already
held the change sent nothing, and refuses `recording_unavailable` without
claiming one. When the failed call may have
run (a tool error, a timeout or a result it cannot read), the refusal is
`outcome_unknown`, its reason kept, and that message is in
`unknown_message_ids`, as on the host. A modify whose messages already hold
the change makes no request and succeeds with empty `message_ids`. A draft
create whose read-back fails or differs refuses `outcome_unknown/write_unconfirmed`
with `draft_id`, the draft Google answered with; the ledger keeps its inverse
`unknown`, with `result: { id, verified: false }`, never executable. Refusals
and the MCP write tools' behavior are those of the [host tools](mcp.md#reversible-gmail-writes-4213),
with one difference: a terminal shows no card, so Google's confirmation of a
write is always declined (`approval_denied/confirmation_not_shown`).

`gmail draft update` escalates without the host's snapshot store and refuses
`policy_denied/standalone_irreversible` before any credential, ledger or
request; `gmail draft reply` refuses `policy_denied/standalone_reply_unsupported`
(reply from a hosted conversation). `gmail send <draft-id>` and `gmail trash
<message-id…>` are irreversible, so they require a hosted owner card: the
decision refuses them with `{ ok: false, operation, error: { code:
"policy_denied", reason: "standalone_irreversible", message } }`, exit 1,
before any credential, inverse, lock or digest store is opened (#4214); a
policy `deny` refuses first.
