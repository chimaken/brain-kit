# Google tools

A hosted turn reads and changes the owner's Gmail through six host tools:
`brain_google_gmail_search`, `brain_google_gmail_read`,
`brain_google_gmail_modify`, `brain_google_gmail_draft`,
`brain_google_gmail_send` and `brain_google_gmail_trash`. The host holds the
credential and calls Google's Gmail MCP server itself. Workers never get a
Google credential, the token file or its key, so nothing a turn runs in its
shell can act as you on Google. Calendar tools come later; this page covers
Gmail.

The tools serve the brain's owner only: an owner login in `password` mode, or
the host's single user in `tailscale` and `none` modes. A delegated agent, a
system principal and an upstream user of `proxy` mode are not the Google owner,
and the tools refuse them (`googlePrincipalKind`,
`packages/ui-server/src/google/authority.ts`).

The rules behind this page are in [the decision record](../decisions/google-workspace.md).
The exact behaviour is in the integration contract:
[the tools](../integration-contract/mcp.md#host-gmail-tools-additive-0460-4207),
[disconnect](../integration-contract/http.md#google-disconnect) and
[the `brain google` commands](../integration-contract/cli.md#google-commands-additive-0460-4208).

You need:

- one Google account whose Gmail the brain may use (one account per host);
- a Google Cloud project you control;
- a shell on the host, as the user the server runs as, with the `brain` CLI
  your content repo pins;
- the brain's governance policy, `context/policies/governance.md`.

Setting up takes the shell. After that, the owner runs Google from the app's
**Settings › Accounts › Google** (on a phone, under External services): the
connected account and its scopes, the endpoint check, the policy controls,
the remembered approvals, the training confirmations and disconnect. The
section shows only to the Google owner (`GoogleSection`,
`packages/ui-react/src/components/settings/google-section.tsx`).

## Google Cloud: project, services and OAuth client

1. **A project.** Use a Google Cloud project you own. Google's personal-mode
   onboarding turns on the services in step 2 itself; otherwise do step 2 by
   hand.
2. **The services.** The project enables Google's Gmail and Calendar MCP
   services and the product APIs behind them:

   ```sh
   gcloud services enable gmailmcp.googleapis.com calendarmcp.googleapis.com \
     gmail.googleapis.com calendar-json.googleapis.com --project=PROJECT_ID
   ```

   brain-kit calls only the Gmail server today. The Calendar services are
   listed so that the Calendar tools need no change here when they ship.
3. **A Desktop OAuth client, flagged for an agent.** Create an OAuth client of
   type **Desktop app** and tick **Use this client for an AI-powered agent**.
   Without the flag, Google refuses the client's requests with a generic
   `invalid token` error
   ([configuration guide](https://developers.google.com/workspace/guides/configure-mcp-servers)),
   which looks like a bad token rather than a missing flag. A client created
   in personal mode works only for your own Google account and, by that guide,
   needs no app verification or separate consent-screen setup. Download the
   client's JSON file.
4. **The consent screen and how long a grant lasts.** A consent screen in
   **Testing** status issues refresh tokens that expire seven days after
   consent ([Google Cloud help](https://support.google.com/cloud/answer/15549945)).
   Whether that rule applies to a personal-mode client has not been checked,
   and neither has how long a personal-mode refresh token lives: read Google's
   rule and assume it can apply. If your client has its own consent screen,
   move it to **In production**. Gmail's scopes are restricted scopes, so what
   Google asks of a production app that uses them is Google's to say. A Google
   Workspace owner can make the client **Internal** instead, which only
   accounts of that Workspace organisation can use.

When a refresh token expires, Google refuses its refresh the way it refuses
revoked access, and brain-kit cannot tell the two apart: the account is
restricted until you connect again ([Revocation](#revocation-and-an-expired-grant)).

## The host: the credential home and its key

1. **Create the Google home.** It holds the token file. It must exist before
   the server starts, as a directory with mode 0700 owned by the user the
   server runs as, below directories only that user or root can change, and
   outside the brain, the database directory, the temp areas (`/tmp`,
   `/var/tmp`, `/dev/shm`, `TMPDIR`), the server user's `HOME` and the system
   paths workers see:

   ```sh
   sudo install -d -m 0700 -o SERVER_USER -g SERVER_USER /var/lib/brain-google
   ```

2. **Generate the key** the token file is encrypted with (at least 32
   characters), and keep it in your secret store:

   ```sh
   openssl rand -base64 32
   ```

3. **Set both** in the server's environment:
   `BRAIN_UI_GOOGLE_HOME=/var/lib/brain-google` and
   `BRAIN_UI_GOOGLE_TOKEN_KEY` set to the key. The Google ledger, which keeps
   remembered approvals and sent-message digests, lives beside the UI database
   unless you set `BRAIN_GOOGLE_LEDGER` to another absolute path outside every
   brain. Restart the server (recreate its container).

In a container, the home must be on a persistent volume mounted where the
server sees it, or a recreated container loses the token.

The server checks the home on first use and on every use after that, never at
boot. A home that fails a check, a missing key or one shorter than 32
characters makes the Google tools answer `unavailable` with the reason, and the
server boots and serves chats as usual. A home created, replaced or moved after
the server started is refused until a restart. The
[server's environment reference](../../packages/ui-server/README.md#environment)
lists every placement rule.

What keeps the credential on the host:

- **The token file** (`token.enc`) holds the refresh token, the OAuth client and
  the connected account's identity, encrypted with AES-256-GCM under a key
  scrypt derives from `BRAIN_UI_GOOGLE_TOKEN_KEY` (`sealGoogleToken`,
  `packages/common/src/google/token/envelope.ts`). It is mode 0600 and written
  atomically. The access token stays in the server's memory and lasts about an
  hour.
- **Host-only settings.** `BRAIN_UI_GOOGLE_HOME`, `BRAIN_UI_GOOGLE_TOKEN_KEY`
  and `BRAIN_GOOGLE_LEDGER` never reach a subprocess, and every
  `BRAIN_UI_GOOGLE_*` and `BRAIN_GOOGLE_*` name is stripped from every
  subprocess audience (`HOST_ONLY_SECRET_ENV`,
  `packages/ui-sdk/src/server/subprocess-env.ts`). No operator setting can pass
  one to an agent, a cron job or the brain CLI the server runs.
- **Worker views.** Every worker's filesystem view masks the home
  (`checkGoogleHome`, `packages/ui-server/src/google/home.ts`). A worker that
  reaches Google's hosts directly holds no token, so it reaches them
  unauthenticated, and only if a Network card allows the connection.

Encryption protects a copied file, not a running host: anyone who can read the
token file and the key can act within the granted scopes. Keep the key out of
the home and out of any backup of the home.

## The policy

Google is off until the brain's governance policy turns it on. Add a top-level
`google` block to the YAML frontmatter of `context/policies/governance.md`,
beside the keys already there:

```yaml
schema_version: 1
google:
  enabled: true
  account: odysseus@example.com # the account you connect
  services: [gmail]
  modes:
    read: allow # deny | allow
    reversible: ask # deny | ask | allow
    irreversible: ask # deny | ask
  gmail:
    send_to: [self, "*@ithaca.example"] # who a send may reach
    max_recipients: 10
    hidden_labels: [] # label ids no tool may see or touch
  standalone:
    reversible: deny # what `brain google` may change without a card
```

With no `send_to` entry, nothing can be sent. `hidden_labels` keeps the threads
carrying those labels out of every result and every write; any other mail a
turn reads reaches the model provider. The
[policy reference](../supported-inputs.md#governance-policy) lists every key,
mode, override and limit.

Write the block by hand the first time: Settings cannot turn Google on or name
the account. After that, **Settings › Accounts › Google** changes the three
class modes, the per-operation overrides, `send_to` and `hidden_labels`.
Each change opens the policy-change review with the exact diff, and only
**Approve and write** writes the file (`createGooglePolicyEdits`,
`packages/ui-server/src/google/settings.ts`). The other keys stay hand-edited,
and a policy file that does not validate makes the controls read-only until you
repair it.

## Connect

`brain google connect` runs the OAuth flow from a shell where the server runs
(inside its container, when it has one). Run it as the user the server runs
as, with the server's two Google settings, so that the token lands in the
server's home under the server's key:

```sh
export BRAIN_UI_GOOGLE_HOME=/var/lib/brain-google
read -rs BRAIN_UI_GOOGLE_TOKEN_KEY && export BRAIN_UI_GOOGLE_TOKEN_KEY
brain google connect odysseus@example.com --credentials ./client.json --remote --write
```

It prints an authorization URL. Open it in a browser on any machine, sign in as
the account and consent. The browser then fails to load an
`http://127.0.0.1:…` address: copy that whole address from the address bar and
finish within ten minutes, with the same command plus `--auth-url`:

```sh
read -r url
brain google connect odysseus@example.com --credentials ./client.json --remote --write --auth-url "$url"
rm ./client.json
```

The token file keeps the client, so a later reconnect needs no
`--credentials`. Leave out `--write` for a read-only connection; every Gmail
write then refuses `write_scope_missing` until you connect again with it. A
running server picks up a new connection on its next call, with no restart. The
address must be the policy's `account`; one home holds one account.

**The scopes.** Connect asks for exactly these, and stores nothing when Google
grants fewer or more (`googleConnectScopes`,
`packages/core/src/lib/google/oauth.ts`):

| Scope | Asked | What brain-kit uses it for |
| --- | --- | --- |
| `https://www.googleapis.com/auth/gmail.readonly` | always | Searching and reading mail, drafts and labels. |
| `openid`, `email` | always | Naming the connected account, so the host can tell a reconnect to another account. |
| `https://www.googleapis.com/auth/gmail.modify` | with `--write` | Every Gmail write: labels, drafts, send and trash. It allows no permanent delete. |

Connect never asks for `gmail.settings.basic`, so the grant never reaches
filters, forwarding or delegates.

**What the host token can and cannot do.** The host calls ten tools of Google's
Gmail MCP server and no other, each with a strict input schema (`readCatalog`,
`packages/common/src/google/mcp/tools.ts`): the reads `search_threads`,
`get_thread`, `get_message`, `get_draft` and `list_labels`, and the writes
`update_message_labels`, `create_draft`, `update_draft`, `send_message` and
`trash_message`. The policy, Google's own approval requests and brain-kit's
cards decide each call. The token itself is not limited to those tools: Google
honours it for whatever the granted scopes allow. Whoever gets the token file
and its key off the host can use the scopes directly, outside the policy and
the cards, which is why the home and the key are host-only.

**Check it.** **Settings › Accounts › Google** shows the connected account,
every scope the grant holds against what the policy needs, and whether the
grant allows Gmail writes, from the server's own check, without contacting
Google. `brain google status --json` reports the home, the token, the account,
the granted scopes and the write scope from the shell, also without contacting
Google. For the server's home it says `hostCheck: "not_checked"`: only the
server checks its worker masks, so the server's own status is the one to trust.
A client other than the app reads it from `GET /api/status`, which carries
`google: { state, reason, revocation, disconnect }` for the owner
([availability](../integration-contract/http.md#google-availability)); `state`
is `available` once the server can use the account.

## What a turn can do

- **Reads.** Google can ask for approval before a search and before a read of a
  thread or a message, and usually does. The owner answers on a card that shows
  every choice Google offers; the thread reads a search makes for itself are
  answered under that search. An **Always** choice is saved on your Google account,
  not by brain-kit, and stops Google asking for that tool, mail or owner;
  whether it stops later prompts has not been checked. brain-kit adds **Allow
  for this session**: it answers that operation's requests in that chat for at
  most 24 hours and 100 requests, never past the host process, and ends on a
  policy change, on disconnect and when the owner ends it. A read in the
  `structured` view returns only values the host validates (ids, label names,
  timestamps, counts). Any other read marks the session as having read
  untrusted Google content: from then on every Google write asks, unless you
  allow it on its card for the rest of the session.
- **Reversible writes**: changing labels (archive, read, star, user labels)
  and creating, replying to or updating a draft brain-kit created. Each asks on
  a card unless the policy's `allow` or a remembered approval admits it in a
  session that has read no untrusted content, or the owner allowed it on an
  earlier card for the rest of a session that has. A label change or a draft
  update can be undone from the chat's journal for seven days. A new draft
  cannot: Google's server has no tool that deletes a draft, so delete it in
  Gmail. An update of a draft brain-kit did not create asks every time.
  Remembered approvals are listed and revoked in **Settings › Accounts ›
  Google**, which keeps them revocable while Google is restricted.
- **Send and trash** show their card every time, with no standing choice, and
  run only with the card unedited. A send goes from the connected account with
  Gmail's signature off, and the card shows exactly the recipients, subject and
  text it sends. The ledger keeps a digest of every approved send and refuses
  the same input a second time. **A trash cannot be undone by brain-kit**: it
  records no inverse, because restoring a message exactly is unproven. Treat it
  as irreversible.
- **Voice never grants.** A call that needs a card refuses in a voice
  conversation; one the policy or an earlier on-screen choice already admits
  runs.
- **Notes.** A note takes facts, a summary in your words, short quotes and a
  source line naming the mail, which may end with Gmail's web link to the
  message when the read carried one; a link that holds an address is never
  carried or written. A write that would copy 40 or more words in a row from a
  mail in the chat asks first, on a card that says the full text will be
  committed and pushed and that disconnect cannot remove it
  (`createGoogleNoteGuard`, `packages/ui-server/src/google/note-guard.ts`).
  The check covers every write that would put text into the brain, on both
  backends, a module's own tools included. Where the host cannot check,
  because the chat has read more mail than its record holds or the record is
  missing or damaged, every write of 40 or more words asks.
- **Who receives the results**: the turn's model provider, after a warning the
  owner confirms ([below](#who-receives-google-data)).

The standalone `brain google` never sends or trashes, and a hosted turn's shell
has no credential to do either.

## The standalone boundary

`brain google` also runs on your own machine, outside any server. It keeps its
own home: `BRAIN_GOOGLE_HOME`, by default `$XDG_DATA_HOME/brain/google` (or
`~/.local/share/brain/google`), encrypted with `BRAIN_GOOGLE_TOKEN_KEY`.
`brain doctor` fails when that home lies inside a brain.

**That boundary is advisory.** A local coding agent running as you can read the
token file and its key, and with both it can act within the granted scopes;
nothing brain-kit does can stop it. The policy binds only calls made through
`brain google`. `brain google status` says so, and so does this page: on a
machine where an agent runs as you, connect without `--write` and keep
`standalone.reversible: deny`.

Standalone has no session, so no card: Google's read approvals appear on the
controlling terminal, and without one the CLI declines. Under
`standalone.reversible: allow`, label changes and new drafts run where their
mode is also `allow`, with their undo records in `BRAIN_GOOGLE_LEDGER`.
`brain google` refuses the server's home for these writes (`host_home`), so no
undo record lands where neither disconnect reaches it.

## When Google changes its MCP server

Google can change its tools at any time. When a host client starts, and again
at least once a day while it runs, it reads Google's live tool list and checks
each of the ten tools above against the input the host sends. The list is held
in memory only. A tool that is missing, or whose schema no longer accepts the
host's arguments, makes the operations it serves answer
`transport_incompatible` (`catalog_mismatch`); every other operation keeps
working.

After Google announces a change:

1. Restart the server (recreate its container), so the host reads the live
   list at once.
2. In **Settings › Accounts › Google**, press **Check again**. It lists each
   endpoint's tools once through a fresh client, never reads mail or calls a
   tool, and says whether each endpoint answered, did not answer or refused,
   with the host's reason code (`createGoogleEndpointCheck`,
   `packages/ui-server/src/google/settings.ts`). An answer means the endpoint
   returned a well-formed tool list; it does not compare each of the ten tools
   with what the host sends, which the next call does.
3. Run a read that needs no Google approval from the host's shell, with the
   settings from [Connect](#connect):

   ```sh
   brain google gmail labels --json
   ```

4. Watch tool results for `transport_incompatible`, and upgrade to a brain-kit
   release whose notes cover the change.

## Revocation and an expired grant

When Google refuses to refresh the stored grant (access revoked at Google, or a
refresh token that expired), the account is restricted: no Google call runs
with that grant, and everything the host holds for it stays. The restriction is
kept beside the token file (`revocation.json`), so it survives a restart.
**Settings › Accounts › Google** shows the account as restricted, with the
cause and the date, and offers only **Purge and disconnect…** beside the
remembered approvals; `brain google status` and the owner's `/api/status`
report it as `revoked` with its cause. Connecting again clears it;
[disconnecting](#disconnect) purges the account's data.

## Backups

- **The Google home.** A backup of it is one more copy of a live grant, and
  disconnect cannot reach it. You can leave the home out of backups: after a
  restore, `brain google connect` makes a new grant. If you back it up, back the
  key up separately and never restore a home over a disconnect. A token file
  opens only with the key it was sealed with (`token_key_mismatch` otherwise).
- **The Google ledger** (`BRAIN_GOOGLE_LEDGER`) keeps remembered approvals and
  the digests of sent messages. Restoring an older copy brings back approvals
  you revoked since and forgets digests recorded since, so a send you already
  made could be approved and sent again. Back it up with the UI database and
  restore them together; afterwards, review the remembered approvals in
  **Settings › Accounts › Google**.
- **The UI database and the agents' session history** hold the chats, every
  Google result in them and the host's Google stores. A backup made before a
  disconnect keeps them until it leaves your backup retention.

## Where Google data is kept

The host keeps Google data in the stores below, all on its own disk; encrypt
the volume as [the hosting guide](README.md#encryption-honestly) describes. A
model that read your mail can also write it wherever a turn can write: a note,
a scratch file, another tool's input. The chat's own records are not the only
place mail can end up.

| Store | What it holds | How long | On disconnect |
| --- | --- | --- | --- |
| Chats (the UI database and the agent backend's session history) | Every Google result the model received, in full, and whatever the model wrote from it | No expiry: until the chat is deleted | Deleted, unless you keep the chat; a kept chat still holds its Google data |
| Chat marks | Which chats hold Google data, for which account; no content. A handoff copies its source's marks to the new chat | The chat's life | Deleted with the chat; a kept chat keeps its mark |
| Activity | No Google tool input or output, only a byte count and a marker; in a chat that holds Google data, no subagent transcript and no runtime failure text; the turn's lifecycle and the last auth failure `/api/status` reports keep none either. Other tools' input and output are kept, and a model can write mail into them | Google tool spans at most 30 days (`GOOGLE_SPAN_RETENTION_MS`, `packages/ui-server/src/activity/google-spans.ts`); everything else by your Activity retention | Nothing to purge: no Google tool record holds mail; other tools' records stay |
| Governance log | Audit lines of each Google call, with no mail content; receipts of each Gmail write decision, which keep the operation and the Gmail message and draft ids it acted on, and a send's digest | Kept with the governance log; deleting a chat keeps them | The audit lines go; the write receipts stay |
| Answered reads and named mail | Google's approval dialog for each read the host answered without a card; the subject, sender and date of up to 1,000 mails per chat, so a later card can name them | The chat's life | Deleted, except a kept chat's |
| The note rule's record | Hashes of the Gmail ids each result or write answer returned and of each run of 40 words in its bodies; no text. At most 1,000 ids and 1,000 bodies per chat (`GOOGLE_NOTE_RECORD_LIMITS`, `packages/ui-server/src/google/note-prints.ts`). A handoff copies its source's record to the new chat | The chat's life | Deleted, except a kept chat's |
| Session read grants and write allowances | What you allowed for the rest of a session | At most 24 hours and 100 uses, never past the host process | Deleted |
| Undo records | How to undo each reversible write; a draft update's record holds the draft's previous text | Seven days, pruned every hour; a record whose outcome is unknown stays until disconnect, and one whose write or undo is still running until it settles | The account's deleted, a kept chat's included |
| Send locks | The draft a send card is waiting on | While the card is open | The account's deleted |
| Remembered approvals (Google ledger) | The operation and target you allowed for good | Until you revoke it | The account's deleted |
| Sent digests (Google ledger) | A SHA-256 digest of each approved send, so it is never sent twice | No expiry | The account's deleted |
| Training confirmations | Which model provider (on its warning card) or voice provider (in Settings) you confirmed, for which account, and when | Until you withdraw it | The account's deleted |
| The Google home | The encrypted token file; the connection marker; the revocation record; a pending connect attempt (ten minutes) | Until disconnect | Removed, even when revocation at Google fails |
| Server memory | The access token, the decrypted token record, the label list (five minutes), search cursors (30 minutes), Google's tool list (a day at most) | The server process | Forgotten |
| Notes in the brain | Your own notes: facts, a summary, short quotes, a source line; a whole mail only when you approved its card | Your git history | Left alone: disconnect cannot reach them |

Session-keyed stores (the marks, answered reads, named mail, the note rule's
record, read grants, allowances, undo records and send locks) are also deleted
when their chat is deleted (`PROJECTION_TABLES`,
`packages/ui-server/src/ws/chat-store-cleanup.ts`).

## Who receives Google data

Google returns results to the host. Besides your own screen, the host passes
them only to these recipients:

| Recipient | How brain-kit names it | When it receives Google data |
| --- | --- | --- |
| The turn's model provider | The `backend` (for example `claude` or `pi`), the exact `origin` its requests go to and the `billing` class of the credential they carry (`subscription` or `api`) | Each Google result of either view, and the chat's history, holding earlier results, on every later turn |
| OpenAI GPT-Live | voice provider `gpt-live` | A voice conversation in a chat that holds Google results |
| Google Gemini Live | voice provider `gemini-live` | The same |

A recipient receives Google data only under your confirmation that it does not
train on your data, for that recipient and that Google account
(`createGoogleTrainingGate`, `packages/ui-server/src/google/training.ts`).
Google's terms forbid training on it, and the ban covers every recipient.
brain-kit cannot see a provider's own training setting: it records your
statement and checks it before every call.

- **A model provider.** The first time a Google result would reach a provider
  with no confirmation for that combination, an interactive turn shows a
  warning card naming the provider and the account. **Proceed** records the
  confirmation, dated, and later calls of the same combination run without a
  warning; another backend, origin, billing class or account warns again. A
  Gmail write passes the same check before its first request, its pre-reads
  included. The model a turn lends to pi's web search is the turn's own
  provider and passes the same check. A turn no owner can see is refused, and
  nothing reaches Google. A model provider is confirmed only on that card.
- **A voice provider.** Voice never shows the warning, so a voice provider is
  confirmed only in **Settings › Accounts › Google**, which lists the voice
  providers this host offers. **Confirm…** asks whether to send your Gmail
  results to that provider and records the same confirmation a warning card
  records. It binds to the account your policy names and to no other, and
  records only while the server's credential is available and connected to
  that account. It records nothing, and says why, for a model provider, for an
  account that is not the policy's (or a policy that names none, or a
  connected account that differs), and while the account is restricted,
  disconnected or otherwise unavailable
  ([the rules](../integration-contract/http.md#google-training-confirmations-additive-5127)).
  Until you confirm a voice provider, it receives no Google text: in a chat
  that holds Google results, its history keeps your own messages and leaves
  out the assistant's messages and task results that may hold one, and each
  task result it would get is a fixed notice that the result was withheld;
  the chat itself keeps them.
- **Before every turn** of a chat that already holds Google results, the same
  check runs for the turn's provider, so a provider you withdraw stops
  receiving that chat's history. A chat marked with an account the host did not
  record (one that held Google results before the marks existed, or a handoff
  whose link was never recorded) cannot be confirmed, so no model provider
  receives its history and no voice provider its Google text.
- **No other model.** A handoff does not summarize a chat that holds Google
  results, and the extraction judge is sent nothing from one
  ([the rules](../integration-contract/mcp.md#host-gmail-tools-additive-0460-4207)).

**Settings › Accounts › Google** lists every confirmation with its date, and
**Withdraw** applies to the next call. Disconnect deletes the account's
confirmations, so a reconnect warns again. While Google is restricted the list
is not shown; the purge deletes the account's confirmations with the rest.

## Disconnect

Disconnect revokes brain-kit's grant at Google and removes what the host holds
for the account. On a host, the owner runs it from **Settings › Accounts ›
Google** with **Disconnect…** (**Purge and disconnect…** while the account is
restricted):

1. **Review.** It lists every chat that holds Google data, oldest first, each
   with a **Keep** switch that is off: a chat is deleted unless you keep it. It
   says what Brain removes and what it cannot reach.
2. **Confirm.** **Continue** restates what happens with the exact counts, and
   only that step's **Disconnect** runs it. If a chat received Google data
   since the review, nothing changes and Settings reads the preview again for
   you to review the new list.
3. **The answer.** Complete; partial, naming what did not finish, where
   **Preview again** and a new confirmation continue it; or revocation failed,
   where everything on the host finished but the grant may still stand at
   Google, with the page where you remove brain-kit's access yourself.

Settings sends exactly the chats it listed and the ones you kept to the
server's disconnect action (`GET` and `POST /api/google/disconnect`), which is
a stable route.

**Without the app.** A client other than the app (a script, or a host that does
not serve the app) sends the same two requests as the owner: in `password` mode
with the `brain_ui_session` cookie of a browser session signed in as the owner,
and in the other modes the way your browser reaches the server.

```sh
HOST=https://brain.ithaca.example
read -rs COOKIE
curl -sS -b "brain_ui_session=$COOKIE" "$HOST/api/google/disconnect" > preview.json
jq '{credential, chats, unfinished, purges, unreachable}' preview.json
```

`chats` lists every chat that holds Google data. To delete them all, confirm
with every listed id reviewed and none kept; to keep one, name it in `keep`:

```sh
jq '{reviewed: [.chats[].sessionId], keep: []}' preview.json > confirm.json
# or: jq --arg id SESSION_ID '{reviewed: [.chats[].sessionId], keep: [$id]}' preview.json > confirm.json
curl -sS -b "brain_ui_session=$COOKIE" -H 'content-type: application/json' \
  --data @confirm.json "$HOST/api/google/disconnect"
```

A chat that received Google data after your preview makes the confirmation
refuse with 409 and change nothing: preview again. The answer's `status` is
`complete`; `revocation_failed`, where everything on the host finished but the
grant may still stand at Google, and `revocation.manualStep` names the page
where you remove brain-kit's access yourself; or `partial`, where a step did
not finish: preview and confirm again, and it continues. `unrecordedWrites`
counts the Gmail writes the disconnect cancelled after a request of theirs may
have reached Google and that still ran when the purge began: whether Gmail made
each is unknown, and none keeps an audit line
([the answer](../integration-contract/http.md#google-disconnect)).

On a standalone machine, `brain google disconnect` asks on the terminal (or
takes `--yes`), revokes the grant, deletes the home's Google files and, with
`BRAIN_GOOGLE_LEDGER` set, the account's undo records in that ledger. It refuses
the server's home (`host_home`), because the server holds chats and stores the
CLI cannot reach.

### What disconnect deletes

In this order (`createGoogleDisconnect`,
`packages/ui-server/src/google/disconnect.ts`):

1. **It closes Google on the host.** Every new Gmail call refuses
   `disconnected` and sends Google nothing. Every running call is cancelled,
   its waiting card withdrawn and its result withheld. A Gmail write whose
   request may already have reached Google answers that its outcome is
   unknown, and the answer's `unrecordedWrites` counts it when it was still
   running as the purge began. An undo you started and a running endpoint
   check stop the same way. The disconnect is kept in the Google home
   (`disconnect.json`), so Google stays closed across restarts until a
   connect completes.
2. **It revokes the grant at Google**, unless Google already refused it.
3. **It removes the token file** and the home's other Google files, even when
   the revocation failed or the key is missing, and forgets what the server
   holds in memory for the account.
4. **It empties the host's Google stores** (`GOOGLE_HOST_STORES`,
   `packages/ui-server/src/google/disconnect-store.ts`): every read grant and
   every Google audit line; the answered reads, named mail and note-rule record
   of every chat you do not keep; the account's training confirmations; and the
   account's undo records with their snapshots, session allowances, send locks,
   remembered approvals and sent digests, a kept chat's included.
5. **It deletes every chat that holds Google data** and that you reviewed and
   did not keep, through the
   [chat-deletion lifecycle](../http-api.md#explicit-chat-deletion-additive-3230).

### What disconnect cannot reach

- **Chats you keep.** A kept chat is never rewritten: it still holds its Google
  data, its answered reads, named mail and note-rule record, and the answer
  lists it with `holdsGoogleData: true`. You choose this per chat.
- **Notes and their git history.** Notes hold your own content and stay. A
  whole mail body you approved on its card is committed and pushed, and stays
  in git history.
- **Copies a provider holds**: what a model provider or a voice provider
  received.
- **Backups and exports**, including backups of the UI database, the Google
  home and the ledger.
- **Records a chat deletion keeps**: Activity's records of other tools, whose
  input a model may have written from mail, the Gmail write receipts in the
  governance log, with the message and draft ids they name, and turn journals.
- **Copies on your devices**: a browser may hold a deleted chat's text until it
  reconnects.
- **Google's side**: an **Always** approval choice saved on your Google account,
  and the grant itself when revocation failed. Remove brain-kit's access from
  your Google account's connections page.
- **Output you saved** from `brain google`.

## The Limited Use statement

Google's terms ask a host that connects Gmail to publish a privacy policy and
this statement, in the app or on a website that belongs to it:

> The use of information received from Google Workspace scopes will adhere to
> the Google User Data Policy, including the Limited Use requirements.

The hosting template adds a page you fill in with your host's details, built
from this page's stores, recipients and disconnect
([brain-hosting-template#47](https://github.com/schlessera/brain-hosting-template/issues/47)).
