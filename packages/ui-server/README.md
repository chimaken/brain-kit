# @schlessera/brain-ui-server

The brain-kit chat-UI backend as a library: a Hono app factory that serves the
REST API, the authenticated WebSocket, and the agent turn coordinator. The
deployment shell owns the process — port, `Bun.serve()` wiring, SIGTERM, the
built client bundle, and the optional PNG/PDF renderer — and injects those
pieces through `createApp()`.

**Bun-only** (`bun:sqlite`, `hono/bun`). See `engines`.

## Usage

```ts
import { createApp, MAX_ARCHIVE_BYTES, MARKUP_UPLOAD_MAX_BODY_BYTES } from "@schlessera/brain-ui-server";
import { SHARE_MAX_TOTAL_BYTES } from "@schlessera/brain-ui-sdk/protocol";
import { MAX_CLIENT_FRAME_BYTES } from "@schlessera/brain-ui-sdk/schemas";
import { renderPng, renderPdf, shutdownRenderer } from "./renderer.js";

const app = await createApp({
  staticRoot: "./client/dist",        // optional: serve a built SPA + fallback
  staticImmutablePrefix: "/assets/",  // optional: the build's content-hashed files; the rest is no-cache
  renderer: { renderPng, renderPdf }, // optional
  appName: "Brain UI",                // branding in status copy
  // config: resolveServerConfig(env) // optional: explicit configuration;
  //                                  // omitted = resolved from process.env once
});

// Fail startup while it is still visible if a lazy backend cannot construct.
await app.wsHost.registry.getBackends();

// A deployment need not pre-start its Puppeteer browser. For deployments
// where first-render latency matters, this is a recommended
// optional warm-up probe before Bun.serve(); let a failure abort startup:
// await renderPng({ html: "<!doctype html><title>renderer warm-up</title>" });

const MULTIPART_HEADROOM_BYTES = 1_000_000;
Bun.serve({
  port: 3000,
  hostname: "0.0.0.0",
  // Leave multipart framing room above the largest upload accepted by any
  // route: currently skill archives (100 MiB), ahead of shares (50 MB) and
  // markup layers (50 MiB plus their own framing).
  maxRequestBodySize:
    Math.max(MAX_ARCHIVE_BYTES, SHARE_MAX_TOTAL_BYTES, MARKUP_UPLOAD_MAX_BODY_BYTES) +
    MULTIPART_HEADROOM_BYTES,
  // SSE sync streams may be quiet while nested processes work. This
  // is Bun's maximum idle timeout.
  idleTimeout: 255,
  fetch: app.fetch,
  websocket: {
    ...app.websocket,
    // Let the SDK parser normally produce the application-level frame error.
    maxPayloadLength: MAX_CLIENT_FRAME_BYTES + 64 * 1024,
  },
});

process.on("SIGTERM", async () => {
  const hadActiveTurns = app.cancelActiveTurns();
  if (hadActiveTurns) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  await shutdownRenderer();
  app.close();
  process.exit(0);
});
```

The values and shutdown order above are the reference deployment's. The
commented renderer warm-up is optional: without it, the first real render pays
the headless Chrome cold-start cost.

Apps are self-contained: each `createApp()` call builds its own WebSocket
coordinator, SQLite handle and backend registry from its (resolved or
injected) configuration, so two differently-configured apps coexist in one
process. The returned handle carries `config`, `db`, `wsHost`,
`isTurnActive()`, `cancelActiveTurns()` and `close()` for the deployment
shell's lifecycle wiring.

`db` is read-only once `createApp` resolves: the app commits every write on
its write worker's own connection, and the handle has `PRAGMA query_only = ON`,
so a write through it fails with `SQLITE_READONLY`. Read through it as before.
A host that writes to the UI database must open its own connection to the
file. With `DB_PATH=":memory:"` there is no worker and `db` stays writable.

## Migrating asynchronous startup

`createApp(options): Promise<BrainUiApp>` must be awaited before wiring the
handle to a server. Replace `const app = createApp(options)` with
`const app = await createApp(options)`, make a containing startup function
`async`, and catch startup refusals around that awaited call. Tests assert
rejected promises instead of synchronous throws.

Configuration validation keeps its ordering. Active first-party runtime
probes and the brain CLI version check finish before SQLite or background
services open. An injected registry still bypasses first-party probes.
Each built-in probe has a five-second deadline plus at most 250 ms of cleanup;
its group killer runs at the deadline, with a 200 ms helper budget. A hung
helper, child or inherited output pipe cannot hold the returned promise open.
Warnings distinguish unconfirmed cleanup from a process observed to exit.
A timed-out Claude probe rejects startup; an unreadable brain version warns
and continues by default; a known incompatible brain version rejects startup.

## Live conversation guidance

Live conversation startup also receives a bounded projection of brain purpose,
selected interaction/capture rules and identity/current-focus context after
explicit disclosed Start. Background task acceptance/running feedback stays
separate from completion and permission. See the
[guidance source mapping](../../docs/live-conversation-guidance.md) for what is
inherited, omitted and fetched through the ordinary host.

## Installing core for the graph and voice vocabulary

The knowledge graph and the index-derived voice vocabulary read the brain
index through core's supported query entry, `@schlessera/brain/queries`.
`@schlessera/brain` is an **optional peer**: install it explicitly, at the
same lockstep version as this package (any release `>=0.40.0 <1.0.0` ships
the operations), when the host wants either feature:

```sh
bun add @schlessera/brain-ui-server @schlessera/brain
```

A host upgrading from a release that read `brain.db` itself must add this
dependency; nothing installs it automatically. Without it every other
feature boots and works unchanged:

- all five `/api/graph/*` endpoints, meta included, answer
  `503 { "error": "graph_unavailable", "reason": "core_unavailable" }`;
- voice keyterms degrade to an empty vocabulary while pronunciation
  overrides keep working, and the degraded result is never cached;
- one warning per feature names the failed check (`not_installed`,
  `identity_mismatch`, `version_unsupported`, `operation_missing` or
  `load_failed`) and the required range.

The server resolves the peer lazily, once per app, and checks that it is the
real package, in the supported range, with every operation it calls. It never
falls back to a `brain` binary on `PATH`, SQL or a subprocess. Restart the
server after installing or upgrading core. Typechecking this package's
declarations does not require core.

## Host version minima

`CreateAppOptions.versionRequirements?: HostVersionRequirements` lets a host
declare full SemVer minima for the content checkout's CLI and active backends:

```ts
const app = await createApp({
  versionRequirements: {
    brainCli: "0.45.0",
    backends: { claude: { sdk: "0.3.283", runtime: "2.1.283" } },
  },
});
```

Values must be full ASCII versions such as `1.2.3`, `1.2.3-beta.1` or
`1.2.3+build.8`; ranges, prefixes, partial versions and blanks are refused.
The whole configuration is validated before probes or app resources open.
Unknown/inactive backend ids and requested identities a descriptor cannot
report are errors. An injected registry cannot verify explicit backend
requirements and is refused; injection remains supported without them, and
can still use a verified `brainCli` minimum.

The server refuses to boot against a content CLI older than 0.45.0, the first release
with media hygiene review (`hygiene next --defer`). 0.44.0 moved the index to
`.brain-index/`, the directory the server reads and retains for provider folder turns. Optional Storage packing separately probes core 0.44.0 before
dispatch and refuses older/unknown versions independently of the boot-time check.
The CLI always retains this package floor. An explicit `brainCli`
minimum makes a failed or unknown version an error and rechecks the selected
executable before each client invocation, including streaming sync. Direct
`createBrainClient({ brainPath, minimumVersion, log })` consumers get the same
explicit check. The packaged executable or legacy script, wrapper, environment
and working directory are shared by the probe and invocation. A probe cannot
eliminate a replacement race; keep the executable installation immutable.

Backend minima are checked against the descriptor's actual SDK/runtime
reports at startup and registry construction, and forwarded unchanged as
`BackendModuleContext.versionRequirements`. Backend package range enforcement
and checks before releasing a chat prompt are separate backend work tracked in
[#643](https://github.com/schlessera/brain-kit/issues/643). Compatibility and the
pair a backend was measured against stay distinct; this option does not add
fields to health/status reports or promise every allowed version was measured.

## Interactive search

Search has a 15-second deadline and returns HTTP 504 with a readable error on
expiry. The route propagates the incoming request's abort signal to its
read-only CLI subprocess, so a disconnected or superseded browser request stops
that work. Keep the original `Request` when forwarding to `app.fetch` in a
Bun deployment. Mutating commands retain their existing lifecycle.

## Cron bin

The package also ships `brain-ui-inbox export` and `brain-ui-inbox restore`
for a complete operational database/staging backup. Both take explicit
`--db`, `--brain-root` and `--file` paths and support `--json`.
See [recovery commands and the 24-hour objective](../../docs/inbox-recovery.md).

The package ships the Bun-only `brain-ui-cron` executable for the container
crontab. The deployment shell calls this bin instead of carrying loose cron
scripts:

```sh
brain-ui-cron run <job-name> -- <command...>
brain-ui-cron digest
brain-ui-cron crontab \
  [--wrapper-command <command>] \
  [--digest-command <command>] \
  [--path-line <line>] \
  [--user <user>]
brain-ui-cron environment
```

`run` spawns the command directly as argv (never through a shell), with
`BRAIN_PATH` as its working directory, tees stdout and stderr unchanged,
records the run in `cron_runs` and the activity store, and returns the
command's exit code. Database tracking is fail-open: an unavailable UI
database produces a warning but does not suppress the job. Where the
`governed` profile can run, a repository job runs in a maintenance worker
instead of a host process and holds the brain's writer gate, exclusively for
a credentialed job; such a job refuses rather than run without the UI
database that holds the gate. Before the job, `run` reconciles any governed
turn a dead server left behind
([maintenance workers](../../docs/hosting/agent-workers.md#maintenance-workers-the-server-never-runs-the-brains-code-1648)).

`digest` generates and persists the daily activity digest. Unlike run
tracking, digest generation fails loud with a non-zero exit because a stalled
covered-until marker would block normal activity-detail retention.

`crontab` writes a complete system crontab to stdout. It runs `brain module
list --json` from `BRAIN_PATH` (default `/data/brain`), re-validates every
module cron field before placing it in a system crontab line, and keeps the
legacy `scripts/jobs/scrape-all.ts` fallback when that file exists and no
enabled module exposes the `jobs` command. A discovery that yields nothing is
retried twice, after 5 and then 15 seconds, and each failed attempt names its
cause on stderr. When every attempt fails, the crontab carries core jobs only
and the skip is recorded as a failed `modules` job in `cron_runs` and
Activity, so `/api/status` shows it; a later successful start records a
success. Its deployment parameters default to the historical shell values:

| Flag | Default |
| --- | --- |
| `--wrapper-command` | `bun /opt/brain-ui/server/scripts/cron-run.ts` |
| `--digest-command` | `bun /opt/brain-ui/server/scripts/brain-digest.ts` |
| `--path-line` | `PATH=/root/.local/bin:/root/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` |
| `--user` | `root` |

Every line starts with `cd /`, outside the brain: the runner is a Bun
process, and the brain's `bunfig.toml` and `.env` must never load into it
(#1648). For the packaged-bin cutover, pass the bin by absolute path, so
`PATH` alone never decides which executable runs:

```sh
brain-ui-cron crontab \
  --wrapper-command "/opt/brain-ui/server/node_modules/.bin/brain-ui-cron run" \
  --digest-command "/opt/brain-ui/server/node_modules/.bin/brain-ui-cron digest" \
  --user root
```

`environment` writes `/etc/environment` content to stdout. Its fixed-order
allowlist comes from the SDK's `SUBPROCESS_ENV` `cron` audience. `NODE_ENV` is
the one explicit compatibility exclusion: scheduled jobs historically did not
receive it, so adding it would change Bun's `.env.<mode>` selection in the
brain repository.

## What it owns

- **`await createApp(options)`** — route mounting order, CORS (split topology via
  `ALLOWED_ORIGINS`), the auth guard, and the `/ws` upgrade (CSWSH origin check
  + cookie/IP auth). Refuses to boot on an unsafe auth configuration.
- **Auth** (`AUTH_MODE`): `password` (+ passkeys/WebAuthn), `tailscale`,
  `proxy`, `none` (loopback-only unless explicitly overridden).
- **Principal access** (password mode only): `GET /api/auth/principals` lists
  active devices and agents, `POST /api/auth/principals` mints an agent
  credential, and `DELETE /api/auth/principals/:id` revokes one. These routes
  are disabled in every other `AUTH_MODE`.
- **WebSocket turn coordinator** — parallel sessions with per-session turn
  slots, follow-up queueing, host-owned per-turn timeout/cancellation, and the
  approval / ask-user / location round-trips. Decomposed into explicit host
  objects (`WsHost`, `TurnCoordinator`, `SessionCatalog`) under `src/ws/`.
- **Session catalog** — SQLite (WAL) with bundled migrations, applied on first
  open.
- **Durable Queue and Action storage** — internal transactional operational
  state, immutable provenance, checkpoints and recovery records. Authenticated
  Queue/Actions subscriptions on `/ws` send bounded snapshots and frozen deltas,
  including writes from other database connections; revocation and socket/app
  close stop delivery. See
  [storage invariants and ownership](../../docs/inbox-storage.md).
- **Queue lifecycle and internal poke** — 60-second recovery/heartbeat,
  protected local HTTP poke and atomic boot token rotation. See the
  [runtime contract and provisioning](../../docs/inbox-runtime.md).
  Production autonomous dispatch remains gated by the complete v1 proof.
- **Autonomous admission budgets** — atomic spend/operation reservations,
  terminal settlement and conservative crash recovery. The default is $5/day
  with zero admitted operations until configured. See
  [accounting and configuration](../../docs/inbox-budget.md).
- **Brain routes** — search/briefing/stats/list/add plus SSE sync,
  spawning the `brain` CLI from `BRAIN_PATH`.
- **Activity routes** (`/api/activity/*`, behind the auth guard) — the run
  list and drill-in, per-day/job/session rollups, the digest, the inbox, and
  `GET /api/activity/stats?days=N`: the runtime half of a stats page —
  lifetime session figures, a windowed rollup summary labelled with the days
  it covers and where detail pruning starts, and the server database's size.
  `GET /api/brain/stats` stays the corpus half; the two are merged by the
  caller. Shape: `ActivityRuntimeStats` in `@schlessera/brain-ui-sdk/protocol`,
  documented in [docs/integration-contract.md](../../docs/integration-contract.md).
  Rollup responses round both cost sums to four decimal places after grouping;
  stored costs, run detail and runtime stats keep their original precision.
- **Voice** — Deepgram token minting and keyterm-cache building from the brain
  index (through the optional core peer; see below).
- **Knowledge graph** (`/api/graph/*`) — the graph view's five reads, served
  from core's supported query results (see below).
- **Render seam** — `POST /api/render` answers 501 unless the deployment
  injects a renderer (see `@schlessera/brain-render-puppeteer`).
- **Model catalog** — Anthropic model discovery (via
  `@schlessera/brain-backend-claude`) behind `GET /api/models`, with a
  server-side hidden set (`PUT /api/models/hidden`) and a manual
  `POST /api/models/refresh`. `/api/providers` serves the same roster minus the
  hidden entries; hidden profiles still resolve for sessions pinned to them.
- **Backend registry** — iterates `BackendModule` descriptors
  (`@schlessera/brain-ui-sdk/server`) rather than knowing any backend by name.
  Each backend owns its own profile parsing, billing rule, settings hooks and
  optional model source. `AGENT_BACKEND` selects among the FIRST-PARTY ids only
  (`claude`, `pi`) — it is not a package specifier, and there is no runtime
  discovery. A third-party backend is imported and passed by value:
  `await createApp({ registry: createStaticBackendRegistry({ ... }) })`, which keeps
  the descriptor's hooks and model source. See
  [docs/extending/agent-backends.md](../../docs/extending/agent-backends.md).
  A session whose stored `backend_id` names a backend this deployment does not
  have fails explicitly instead of silently running on the default.

## Environment

Every variable this package reads, and what happens when it is unset.
`createApp()` configuration wins over the environment where both exist.

Map geometry uses the shared concrete geo client. `BRAIN_GEO_CONFIG_JSON` accepts
the [canonical configuration](../../docs/configuration.md#geo), overriding legacy
Overpass service settings; malformed input refuses startup. Relative response-cache
paths resolve from `BRAIN_PATH`. An explicit `config.coastline.geo` also supplies
canonical settings. `BRAIN_UI_COASTLINE=false` remains the request privacy switch,
and `COASTLINE_CACHE_DIR` still controls the separate permanent geometry cache.
An unset canonical configuration retains the legacy Overpass settings and default
timeout. Caching reduces traffic but does not establish eligibility or permission
under the [service terms](../geo/README.md#configuration).

<!-- env:begin -->

| Variable | What it controls | Unset |
| --- | --- | --- |
| `AGENT_BACKEND` | Primary agent backend: "claude" (default) or "pi". | claude |
| `ALLOWED_ORIGINS` | Comma-separated cross-origin allowlist for a split client/API topology; empty means same-origin only. | (empty) |
| `ANTHROPIC_API_KEY` | Never used by a Claude profile without its own credential: those run on the subscription, with this cleared before Claude Code starts. The Claude backend uses it for model discovery only when no CLAUDE_CODE_OAUTH_TOKEN is set. | — |
| `APIFY_TOKEN` | Apify API token, read only by the host. It authenticates nothing until the governance policy sets apify.enabled: true; the host then binds the account the fixed Apify API reports. Never passed to any subprocess, worker, prompt, log or response. | — |
| `AUTH_MODE` | Authentication mode: password \| tailscale \| proxy \| none. Unset auto-detects (password when a hash is set, else tailscale). | (auto-detect) |
| `BRAIN_APIFY_LEDGER` | Absolute path of the shared Apify ledger (#3161, #3162): reservations, run handles and request counts, private to the host user and outside every brain. A standalone `brain apify` or `brain mcp` process that sets the same path shares the account's day limit and concurrency bound with the server. Never passed to a worker. | DB_PATH.apify-ledger.sqlite (server); unset, which refuses Apify as accounting_unavailable (standalone CLI and MCP) |
| `BRAIN_GEO_CONFIG_JSON` | Canonical geo configuration as JSON. Overrides legacy Overpass service settings; BRAIN_UI_COASTLINE=false still prevents requests. Relative response-cache paths resolve from BRAIN_PATH. Invalid JSON/configuration refuses startup. | — |
| `BRAIN_GOOGLE_LEDGER` | Absolute path of the shared Google ledger, private to the host user and outside every brain. Read once at boot and kept host-only. It retains remembered Google approvals and the Gmail send digests: a sent or pending digest refuses to send the same input again, so deleting or restoring it changes which sends refuse. Standalone approval management (`brain google approvals` / `revoke`) requires this same absolute path explicitly. The file is private (0600) in a host-owned directory that is not group- or other-writable. An in-memory database requires an explicit absolute BRAIN_GOOGLE_LEDGER, otherwise remembered approvals are unavailable. Never passed to a worker. | DB_PATH.google-ledger.sqlite; unset with an in-memory database |
| `BRAIN_PATH` | Path to the brain repo the server operates on. | $HOME/brain |
| `BRAIN_UI_ALLOW_LOOPBACK_ORIGIN` | Set "1" to accept loopback Origins for WebAuthn regardless of Host (dev-only, for the vite proxy). | 0 |
| `BRAIN_UI_ALLOW_PASSWORD` | Set "1" to keep password login enabled after a passkey exists for the RP (break-glass recovery). | 0 |
| `BRAIN_UI_ASK_USER_FORM_MAX_DEPTH` | Conditional form maximum depth (roots count as one). Invalid values fail startup. | 3 |
| `BRAIN_UI_ASK_USER_FORM_MAX_NODES` | Conditional form maximum node count. Invalid values fail startup. | 12 |
| `BRAIN_UI_ASK_USER_FORM_MAX_OPTIONS` | Conditional form maximum options per choice or scale node. Invalid values fail startup. | 8 |
| `BRAIN_UI_ATTACHMENT_POOL_BYTES` | Host attachment pool in bytes: every composer original kept for drafts, sent messages, pending uploads and the seven-day grace period, plus in-flight reservations and legacy draft images. Positive integer; a value that is not one falls back to the default. At capacity new uploads are refused and nothing is purged early. | 1073741824 (1 GiB) |
| `BRAIN_UI_AUTONOMOUS_EMERGENCY_SPEND_USD` | Bounded daily emergency spend reserve for explicitly eligible server-selected work. Invalid values fail startup. | 0 |
| `BRAIN_UI_AUTONOMOUS_EMERGENCY_TURNS` | Bounded daily emergency autonomous operation reserve. Invalid values fail startup. | 0 |
| `BRAIN_UI_AUTONOMOUS_SPEND_USD_PER_DAY` | Admission cap for non-subscription autonomous spend, including active reservations. Invalid values fail startup. | 5 |
| `BRAIN_UI_AUTONOMOUS_TIMEZONE` | IANA timezone for autonomous admission days; each reservation keeps its admission day. Invalid values fail startup. | UTC |
| `BRAIN_UI_AUTONOMOUS_TURNS_PER_DAY` | Daily model-bearing autonomous operation cap. Zero pauses admission until explicitly configured. Invalid values fail startup. | 0 |
| `BRAIN_UI_AUTONOMOUS_UNPRICED_USD_PER_TOKEN` | Positive pessimistic rate for unpriced autonomous API tokens; missing usage retains the reservation. Invalid values fail startup. | 0.01 |
| `BRAIN_UI_AUTONOMOUS_YIELD_AFTER_MS` | Continuous same-target interactive wait before an autonomous holder checkpoints and yields. Positive integer below 30000. | 20000 |
| `BRAIN_UI_BUILD_REVISION` | Optional build revision token, 1–64 ASCII letters, digits, dot, underscore, plus or hyphen. Invalid values are absent. | — |
| `BRAIN_UI_CLAUDE_DEFAULT_MODEL` | Model the built-in default Claude profile is pinned to. | claude-opus-5-5 |
| `BRAIN_UI_CLAUDE_DEFAULT_THINKING_LEVEL` | Default Claude reasoning effort (off, minimal, low, medium, high, xhigh, max). Unsupported levels resolve to a supported choice. | medium |
| `BRAIN_UI_CLAUDE_PROFILES` | JSON array of extra Anthropic-compatible inference profiles ({id,label,model?,baseUrl?,authTokenEnv?,apiKeyEnv?,modelAliases?}). | (none) |
| `BRAIN_UI_CLAUDE_TOKEN_MINTED_AT` | The date CLAUDE_CODE_OAUTH_TOKEN was minted (ISO 8601, e.g. 2026-09-23), set next to the token in the same redeploy. The server counts the token's one-year lifetime from it and warns 30 days before expiry. An invalid date keeps serving with an explicit unknown-expiry warning in owner status and logs. Server-only. | no expiry warning (one WARN at boot says so) |
| `BRAIN_UI_CLI_PROVIDER_ORIGINS` | Extra recipients for the brain CLI's relayed provider keys: KEY=origin[,origin], separated by semicolons. Each origin is an exact https origin (http only for a loopback host). By default the relay sends GEMINI_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY and TYPESAFE_API_KEY only to their own first-party origins; a custom endpoint or a custom key variable is refused unless listed here. A malformed value stops the server. | (unset; first-party origins only) |
| `BRAIN_UI_COASTLINE` | "0"/"off"/"false" stops the server fetching map geometry. Maps then draw their graticule, pins and scale bar with no coastline, which is still an accurate locator. | enabled |
| `BRAIN_UI_COMPUTE_KEYS` | External compute credentials the host may use for hosted jobs (#3108), by built-in provider: semicolon-separated `provider=NAME[,NAME...]` entries, such as `boat=BOAT_CI_KEY,BOAT_HEAVY_KEY`. A listed provider's own default variable is bound too; list it alone (`boat`) to bind only that. A brain.config instance whose apiKeyEnv is not bound here is refused as provider_unavailable. Values are read on the host only and never reach a worker; a bound name that BRAIN_UI_SUBPROCESS_ENV_EXTRA or a profile would forward disables hosted compute. Unset: hosted compute has no credential, not even a provider's default variable. | (empty) |
| `BRAIN_UI_COMPUTE_STATE_DIR` | Where hosted external compute keeps job records, leases, reservations and artifacts (#3108). Host operational state, masked from workers. Slots and budgets are shared per directory: point BRAIN_COMPUTE_STATE_DIR of a shell `brain compute` at the same directory to share one pool with it. | <DB_PATH>.compute |
| `BRAIN_UI_CONFIRM_BASH` | JSON array of regex sources, or {"pattern", "effect"} objects whose effect (what the command does, in words) is shown on the card; a Bash command matching any of them raises a confirmation card before it runs. Unset uses the shipped defaults (brain archive, rm -r, git push --force, git reset --hard, git clean -f, git checkout -- ). An empty array [] disables the confirmation. A nonempty list with no compilable regex fails backend initialization; repair it or explicitly use []. Mixed lists report invalid entries and keep valid ones. Not a security boundary — an agent with Bash can reach the same effect another way; it stops a destructive command you did not intend, not one that is trying to get past you. | the shipped pattern set |
| `BRAIN_UI_CRON_HYGIENE` | Whether the generated crontab schedules the weekly `hygiene` job (Mondays 06:00), which runs `brain hygiene reconcile` through the cron wrapper: it refreshes the content-hygiene log's backlog and last-run date and edits no content. Set to a false token (0, false, off, no) to leave the job out. | on |
| `BRAIN_UI_CRON_PROPAGATION` | Opt into the daily 05:45 credentialed hygiene-propagation prepass. It runs brain hygiene propagation through the exclusive maintenance boundary; core also requires hygiene.propagation.enabled. Interactive hygiene remains credential-free. | off |
| `BRAIN_UI_DANGEROUSLY_DISABLE_AUTH` | Set "1" to allow AUTH_MODE=none on a non-loopback host. Every network peer gets full agent access. | 0 |
| `BRAIN_UI_EXEC_KILLER` | Absolute path to an authorised helper that cancels a wrapped process group, invoked as `<killer> <pgid> <TERM\|KILL\|INT>`. Needed only when the wrapper changes uid: signalling then fails with EPERM however the group is arranged, and an aborted request would keep running. | (none — signal the group directly) |
| `BRAIN_UI_EXEC_WRAPPER` | Absolute path to an executable every agent and brain-CLI subprocess is launched through, as `<wrapper> <program> <args…>`. Lets a host run those children as another user without this package knowing how. It is an argv[0], never a command line: no shell parses it. Unset, spawns are exactly what they were. | (none — spawn the program directly) |
| `BRAIN_UI_GITHUB_TOOLS_TOKEN` | GitHub token for the host GitHub tools (brain_github_issue_read, brain_github_issue_search, brain_github_issue_create, brain_github_issue_comment), read only by the host. Use a fine-grained token limited to the repositories a turn may use, with Issues, Pull requests, Checks and Commit statuses read access, and Issues write only if outward.github.repositories admits writes. No fallback: GITHUB_TOKEN and the other GitHub tokens are never used for these tools, and without this one they answer unavailable. Never passed to any subprocess, worker, prompt, log or response. | — |
| `BRAIN_UI_GOOGLE_HOME` | Absolute path of the Google home the host's Google tools use: it holds token.enc, the connected account's refresh token, OAuth client and identity, encrypted with BRAIN_UI_GOOGLE_TOKEN_KEY. `brain google connect` writes it from the host's shell, run with the same BRAIN_UI_GOOGLE_TOKEN_KEY as the server; connect never creates the home. It must exist before the server starts, as a directory with mode 0700 owned by the user the server runs as, neither inside nor holding the brain, the database directory, a host path workers see (the server's HOME, the Bun runtime, the system directories and the /etc files workers bind, /proc, /dev) or a temp area (/tmp, /var/tmp, /dev/shm, TMPDIR). It is checked at first use and on every later use, never at boot: a home that fails a check makes Google reads answer unavailable with the reason, and the server boots and serves chats as usual. Every worker's view covers it as it resolved at boot, a cron job's included (the cron runner reads it from the emitted environment for that alone), but only where a mask is safe for every launcher to lay: an existing directory neither inside nor holding the brain, holding none of the other areas, inside no host path workers see except the server's HOME, and below none of /tmp, /proc and /dev, so a misplaced setting never stops a worker from starting. A home strictly inside the server's HOME (but not inside what the SSH sync transport binds, which no mask reaches), the database directory or another temp area is still covered while its check refuses it; with a separate worker identity (BRAIN_UI_WORKER_IDENTITY_HELPER), a home behind a directory that identity cannot search gets no mask, because no worker can reach it. A home created, replaced or moved after the server started is refused until a restart. The standalone `brain google` default home under the server's HOME (~/.local/share/brain/google) is covered by the same rules, where it exists at boot. Never passed to any subprocess or worker. | (unset — Google reads answer unavailable) |
| `BRAIN_UI_GOOGLE_TOKEN_KEY` | The secret the token file in BRAIN_UI_GOOGLE_HOME is encrypted with (scrypt, then AES-256-GCM), used verbatim; at least 32 characters. Generate one with `openssl rand -base64 32`, and keep it: a token file sealed with another key does not open, and the account must be connected again. Read once at boot and handed only to the host's Google credential; never passed to any subprocess, worker, prompt, log or response. Unset or shorter than 32 characters, while BRAIN_UI_GOOGLE_HOME is set, Google reads answer unavailable with the reason and the server boots as usual. | (unset — Google reads answer unavailable) |
| `BRAIN_UI_INBOX_POKE_TOKEN_FILE` | Absolute runtime token-file path for the protected internal inbox poke; must resolve outside the brain. Provision a private directory under /run for this app instance. The server atomically writes a new 0600 boot token; unset disables poke authorization. Does not enable autonomous dispatch. | (unset; poke unavailable) |
| `BRAIN_UI_LOG_LEVEL` | Minimum severity the console log consumer emits: TRACE, DEBUG, INFO, WARN, ERROR or FATAL. Case-insensitive; an unrecognised value falls back to the default rather than silencing the server. | INFO |
| `BRAIN_UI_MAINTENANCE_TEMP_BUDGET_BYTES` | Separate aggregate maintenance temporary-write budget, shared atomically by server and cron processes. Positive page-aligned integer covering at least one command allowance. Busy admission refuses with worker_state_busy before execution. Not derived from agent session concurrency. | 268435456 |
| `BRAIN_UI_MAINTENANCE_TEMP_BYTES` | Per-maintenance-command temporary-write allowance in bytes, covering its private /tmp, scratch and XDG directories. Positive page-aligned integer. Separate from agent turn temp, runtime state and output staging; overflow is ENOSPC. | 268435456 |
| `BRAIN_UI_MODEL_DISCOVERY` | Model discovery against the Anthropic Models API; "0"/"off"/"false" disables. Defaults ON, except under a test runner (NODE_ENV=test) where it defaults OFF. | on (off under NODE_ENV=test) |
| `BRAIN_UI_MODEL_TTL_HOURS` | How long a model-discovery result stays fresh, in hours. | 24 |
| `BRAIN_UI_MODULE_GITHUB_TOKEN` | GitHub token for the module GitHub relay (#4259): the GitHub API calls a module cron job makes to the repositories it was granted (the module's `repositories` and BRAIN_UI_MODULE_REPOSITORIES). Use a fine-grained token limited to those repositories (it is the read boundary for data a GraphQL query reaches through them), with Issues read and, only where BRAIN_UI_MODULE_GITHUB_WRITES enables a write, Issues write. No fallback: GITHUB_TOKEN, the sync token and BRAIN_UI_GITHUB_TOOLS_TOKEN are never used, and without this one every relayed call is refused. Read by the cron runner only, never forwarded to a job or worker, and covered in every worker's view of /etc/environment. The relay exists only where jobs run in maintenance workers: on a host without the worker boundary, repository jobs run as host processes with the runner's own access, like any other runner credential. | — |
| `BRAIN_UI_MODULE_GITHUB_WRITES` | Operator list of the GitHub writes a module cron job may make through the module GitHub relay (#4259), comma or whitespace separated, each `https://github.com/<owner>/<repo>#<operation>` with operation `issue_comment` or `issue_state`. A repository must also be granted to the job. Read by the cron runner only. Empty enables no write. | (empty — no write) |
| `BRAIN_UI_MODULE_REPOSITORIES` | Operator allow-list of repository URLs (comma or whitespace separated, HTTPS) a module cron job may read. The host fetches a repository a module's `repositories` config asks for only when this list names it too, using the sync transport's credential (BRAIN_UI_SYNC_GITHUB_TOKEN, else GITHUB_TOKEN); the job's worker reads a host mirror and never holds the credential. Read by the cron runner only, never forwarded to a job. Empty refuses every request. | (empty — no module repository is fetched) |
| `BRAIN_UI_NATIVE_BRAIN_DELTA_BYTES` | Positive bound for one native metadata delta stream; exceeding it refuses the observation explicitly. Content and retained-history capacities are separate. | 67108864 (64 MiB) |
| `BRAIN_UI_NATIVE_BRAIN_LEASE_PATH` | Persistent native checkpoint ownership ledger outside the brain. Defaults beside DB_PATH; required explicitly when the UI database is ephemeral. Keep this path across restarts so dead-owner checkpoints can be reclaimed. | DB_PATH.native-leases.sqlite |
| `BRAIN_UI_NATIVE_BRAIN_SOCKET` | Absolute host-only Unix socket for the managed Btrfs brain service. Hosted workers require this qualified store; unsupported storage has no full-copy fallback. | **required** — Hosted native storage |
| `BRAIN_UI_NATIVE_BRAIN_TIMEOUT_MS` | Positive native manager transport operation deadline in milliseconds; interrupted mutations retain an identity for recovery. This is not an undo retention quota. | 30000 |
| `BRAIN_UI_OUTPUT_STAGING_BUDGET_BYTES` | Aggregate output-staging admission in the shared worker ledger, in bytes (a positive multiple of 4096, at least one allowance). Busy admission refuses as worker_state_busy with Retry; invalid values refuse boot. | BRAIN_UI_OUTPUT_STAGING_BYTES × MAX_CONCURRENT_SESSIONS |
| `BRAIN_UI_OUTPUT_STAGING_BYTES` | Each snapshot consumer's writable copy-on-write output uses a separate bounded tmpfs, excluding immutable starting inputs, in bytes (a positive multiple of 4096). Writes past it fail with ENOSPC; invalid values refuse boot. | 268435456 (256 MiB) |
| `BRAIN_UI_PASSWORD_HASH` | Bun.password argon2id hash of the shared password. | **required** — AUTH_MODE=password |
| `BRAIN_UI_PI_EXTENSIONS` | "curated" runs pi turns on the host's curated tools and leaves installed pi extensions inactive (reported at startup). "discover" turns pi extension discovery on; managed input-safety collection does not support loaded extensions, so with any installed extension pi reports its profiles as unavailable and refuses its turns before admission, while other backends keep running. In either mode a configured pi package that is not installed, or configuration that cannot be inspected, does the same. Any other value refuses boot. | curated |
| `BRAIN_UI_PI_PROFILES` | JSON array of pi-backend model profiles ({id,label,vendor,model,thinkingLevel?}). When set (and AGENT_BACKEND is claude), the pi backend runs ALONGSIDE the Claude backend and these profiles join the picker — e.g. OpenAI models under a ChatGPT subscription via vendor "openai-codex". | (none) |
| `BRAIN_UI_PRICING_DISCOVERY` | Remote model-pricing refresh (LiteLLM + OpenRouter catalogs); "0"/"off"/"false" disables, and runs then roll up with unknown effective cost. Defaults ON, except under a test runner (NODE_ENV=test) where it defaults OFF. | on (off under NODE_ENV=test) |
| `BRAIN_UI_PRICING_TTL_HOURS` | How long a fetched model-pricing table stays fresh, in hours. | 24 |
| `BRAIN_UI_PROVIDER_RECIPIENT_ORIGINS` | Trusted gateway origins a provider policy may name (#2695): `name=origin[,origin];name=origin`, for example `anthropic=https://gateway.ithaca.invalid`. A hosted turn whose inference relay forwards to a listed origin counts as that recipient for the governance policy's `providers` rules. Built-in vendor origins need no entry; every other origin, including one listed only to receive a credential, is an unknown recipient that sees no provider folder. A malformed entry, or one naming a built-in origin another name, refuses the boot. | (empty) |
| `BRAIN_UI_REFERENCE_ACQUISITIONS` | Host-wide reference acquisitions and refreshes that may run at once (#2429). Requests for the same source join one operation; readers are not limited. | 2 |
| `BRAIN_UI_REFERENCE_REFRESH_SECONDS` | Minimum time since a reference source's last successful refresh before a request fetches again (#2429). Refresh only ever happens on request. | 300 |
| `BRAIN_UI_REFERENCE_VALIDATION_SECONDS` | Lifetime of a successful reference-source authority check of one exact commit (#2429). After it, a new mount needs a fresh check; failure refuses. Independent of refresh. | 300 |
| `BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS` | Comma-separated HTTPS origins (at most 16) of the model connection scheduled work would use. Operators review this audience with every schedule; unset refuses schedule proposals (unsupported_capability). Does not enable dispatch. | (unset; schedule proposals refused) |
| `BRAIN_UI_SKILLS_GITHUB_TOKEN` | GitHub token used when installing skills from a private repository (Settings → Skills) — typically read-only Contents on the skill repos. Falls back to GITHUB_TOKEN. | $GITHUB_TOKEN |
| `BRAIN_UI_STORAGE_BACKUP_ROOTS` | JSON array of at most four absolute operator-approved local backup directories. Metadata only; no remote stores or automatic cleanup. | [] |
| `BRAIN_UI_STORAGE_GIT_ROOTS` | JSON array of at most sixteen absolute approved external Git directories for human-only Storage inventory. | [] |
| `BRAIN_UI_SUBPROCESS_ENV_EXTRA` | Comma-separated environment variable names to admit to every child audience when an operator integration needs a variable outside the shipped allowlist. Names are trimmed; malformed entries are ignored; the control variable itself is never forwarded. | (empty) |
| `BRAIN_UI_SYNC_GITHUB_TOKEN` | GitHub HTTPS credential for the host-owned sync mirror transport. Never passed to a maintenance worker that evaluates the brain. Falls back to GITHUB_TOKEN. | $GITHUB_TOKEN |
| `BRAIN_UI_TURN_TEMP_BUDGET_BYTES` | What all running agent workers' turn-temp allowances may add up to, in bytes (a positive multiple of 4096, at least one allowance). A turn that would pass it is refused as worker_state_busy. Logical admission, not reserved RAM; invalid values refuse the boot. | BRAIN_UI_TURN_TEMP_BYTES × MAX_CONCURRENT_SESSIONS |
| `BRAIN_UI_TURN_TEMP_BYTES` | Each agent worker's private /tmp, its turn temp, in bytes (a positive multiple of 4096): $BRAIN_WORKER_SCRATCH, the per-turn XDG directories and whatever the turn writes to /tmp. Reserved in full against the turn-temp budget before the worker launches; invalid values refuse the boot. | 268435456 (256 MiB) |
| `BRAIN_UI_TURN_TIMEOUT_MS` | Hard per-turn timeout in ms; the host aborts a turn that runs past it. Raise for agent-heavy research work (e.g. 1800000 for 30 minutes). | 600000 (10 minutes) |
| `BRAIN_UI_WORKER_STATE_BUDGET_BYTES` | What all running Claude workers' runtime-state allowances may add up to, in bytes (a positive multiple of 4096, at least one allowance). A turn that would pass it is refused as worker_state_busy. Logical admission, not reserved RAM; invalid values refuse the boot. | BRAIN_UI_WORKER_STATE_BYTES × MAX_CONCURRENT_SESSIONS |
| `BRAIN_UI_WORKER_STATE_BYTES` | Each Claude worker's private runtime-state tmpfs, in bytes (a positive multiple of 4096): its session files, settings and auto-memory. Reserved in full against the budget before the worker launches; invalid values refuse the boot. | 67108864 (64 MiB) |
| `BRAIN_UI_WS_BURST` | Inbound WebSocket frames absorbable in one burst before the sustained rate applies. Opening the app legitimately fires several at once. | 60 |
| `BRAIN_UI_WS_MAX_CONNECTIONS` | Maximum number of WebSocket connections accepted by one server process. | 32 |
| `BRAIN_UI_WS_RATE` | Sustained inbound WebSocket frames per second per connection. 0 disables metering entirely. | 20 |
| `BRAIN_WORKER_DATA_ROOT` | Internal application-maintenance output root supplied by the trusted launch. Not an operator configuration input. | unset outside maintenance |
| `CLAUDE_CODE_OAUTH_TOKEN` | Subscription token from `claude setup-token`: authenticates every Claude profile without its own credential, and model discovery. The Claude backend consumes it; this package reads only whether it is set, for /api/status. Minted off the host and rotated by redeploy (docs/hosting, "Claude subscription login"). | — |
| `CLAUDE_CODE_PATH` | Path to a Claude Code binary to run instead of the Agent SDK's built-in one. Unset runs the built-in binary, the version the lockfile pins. | — |
| `COASTLINE_CACHE_DIR` | Directory holding fetched map geometry. Cached forever; coastlines do not move. | $BRAIN_PATH/.brain-ui/geo |
| `COOKIE_SECRET` | Secret signing the session cookie. | **required** — AUTH_MODE=password |
| `DB_PATH` | SQLite file for the UI's own database (sessions, passkeys, settings). The turn journal keeps its own database beside it, DB_PATH.journal.db, with the same permissions. Must resolve outside the brain; an in-brain operational-state layout refuses boot with migration guidance. The server factory defaults to ./brain-ui.db; brain-ui-cron defaults to the container path /data/db/brain-ui.db. | ./brain-ui.db (server); /data/db/brain-ui.db (brain-ui-cron) |
| `DEEPGRAM_API_KEY` | Deepgram API key for streaming ASR (short-lived tokens are minted from it). | **required** — When registering built-in Deepgram dictation |
| `GEMINI_API_KEY` | Google Gemini API key. For dictation it registers the gemini-3.5-transcribe-live provider (id gemini): the server mints a single-use constrained token from it per take, so the key itself never reaches the browser. A configured key makes Gemini a selectable dictation provider; it becomes the default only through VOICE_PROVIDER=gemini, a saved choice, or as the only registered provider. | **required** — When registering built-in Gemini dictation |
| `GITHUB_TOKEN` | Generic GitHub token fallback. Used for skill installs when BRAIN_UI_SKILLS_GITHUB_TOKEN is unset; the host sync mirror transport falls back to it when BRAIN_UI_SYNC_GITHUB_TOKEN is unset. These GitHub tokens never reach brain maintenance workers. | — |
| `HOME` | Fallback anchor for the BRAIN_PATH default and the pi config dir (~/.pi). | /root |
| `HOST` | Bind host; consulted by the auth validation to decide whether AUTH_MODE=none is loopback-safe. | (empty) |
| `MAX_AUTONOMOUS_RUNS` | Maximum in-flight autonomous operations. Interactive sessions retain their separate capacity; this does not enable dispatch. | 2 |
| `MAX_CONCURRENT_SESSIONS` | Cap on concurrently RUNNING agent sessions. | 3 |
| `NODE_ENV` | Only consulted for test-runner detection: flips the model-discovery and pricing-discovery defaults to off under bun test. Never gates any security behavior. | (unset) |
| `OVERPASS_URL` | Overpass endpoint the map geometry is fetched from. | https://overpass-api.de/api/interpreter |
| `OVERPASS_USER_AGENT` | Identifying User-Agent for Overpass (usage-policy requirement). | brain-kit-ui/1.0 |
| `PI_CODING_AGENT_DIR` | pi config dir override — where the web-search settings write the pi-web-access extension's web-search.json (same precedence the extension itself uses). | $XDG_CONFIG_HOME/pi, else $HOME/.pi |
| `PROXY_AUTH_HEADER` | Header a fronting auth proxy sets for AUTH_MODE=proxy. | x-forwarded-user |
| `SOURCE_COMMIT` | Git SHA reported by /api/status (baked at image build time). | dev |
| `TRUST_PROXY` | Set "1" to trust x-forwarded-for/x-real-ip and the proxy auth header; only safe behind a trusted reverse proxy. | **required** — AUTH_MODE=proxy |
| `TRUST_PROXY_HOPS` | How many trusted proxies front the app (x-forwarded-for parse depth). | 1 |
| `TYPESAFE_API_KEY` | TypeSafe AI key for the classification pass that draws markdown the model typed as kit blocks (D42). Absent = pass disabled; the answer renders as markdown either way. | — |
| `VOICE_CACHE_DIR` | Directory holding the keyterm cache JSON. | $BRAIN_PATH/.brain-ui |
| `VOICE_KEYTERM_LIMIT` | Maximum custom-vocabulary terms built from the brain database. | 500 |
| `VOICE_PROVIDER` | Host default dictation provider: "deepgram", "gemini", "webspeech" (explicit opt-in; Chromium streams audio to Google), or a registered by-value id. createApp({ defaultSpeechProviderId }) takes precedence. A legacy speechProvider replaces built-ins and must match this name. Unset prefers that value, otherwise registered deepgram. A configured GEMINI_API_KEY only adds a choice. A saved dictation choice overrides the host default; an unavailable saved choice never falls back. | (auto-detect) |
| `WEBAUTHN_ORIGINS` | Comma-separated extra origins allowed for WebAuthn ceremonies. | (empty) |
| `WEBAUTHN_RP_ID` | Relying-party id override for proxies that rewrite Host. | (derived from the request origin) |
| `WEBAUTHN_RP_NAME` | Relying-party display name shown by authenticators. | Brain UI |
| `WEBAUTHN_USER_ID` | Stable WebAuthn user handle (wire contract — burned into every resident credential; max 64 bytes; never change it after the first passkey). | brain-ui-owner |
| `WEBAUTHN_USER_NAME` | WebAuthn user name shown by authenticators. | owner |
| `XDG_CONFIG_HOME` | Second-precedence anchor for the pi config dir ($XDG_CONFIG_HOME/pi). | — |

Reads whose variable *name* is configuration rather than code:

| Name comes from | What the value is used for |
| --- | --- |
| filtered environment snapshot (`subprocessEnv`) | At call time, filters by the requested SDK agent, brainCli or cron audience (agent when omitted), admitting valid operator names from BRAIN_UI_SUBPROCESS_ENV_EXTRA and explicit per-spawn extraNames. Explicit extra overrides merge last; the control variable is excluded from the filtered snapshot. Internal transport does not make every inherited variable supported server configuration. |
| web-search provider catalog (`WEB_SEARCH_PROVIDERS`) | Presence checks for catalog-declared API-key names when reporting web-search provider availability, and the values handed to the host web executor's own environment (#3686). Credentials are not returned over the API, logged, given to workers or copied into web-search.json. |

Generated from `packages/ui-server/src/config/env.ts` by `bun run env-docs`. Edit the descriptor, not this table.
<!-- env:end -->

Model discovery is on by default and needs no configuration beyond the Claude
credential the agent already uses (`CLAUDE_CODE_OAUTH_TOKEN` or
`ANTHROPIC_API_KEY`). `BRAIN_UI_MODEL_DISCOVERY=0` turns it off — leaving the
picker to `BRAIN_UI_CLAUDE_PROFILES` alone — and `BRAIN_UI_MODEL_TTL_HOURS`
(default 24) sets how long a discovered roster is served before a background
refresh. It defaults to OFF under a test runner (`NODE_ENV=test`) so suites
don't depend on network access; set the var explicitly to opt in.


### The classification pass

With `TYPESAFE_API_KEY` set, the server runs one classification pass over
each finished turn's assistant text (D42): a deterministic walk finds the
markdown constructs that might be one of the kit's answer blocks, and a
single call to TypeSafe AI's Jev decides which shape each one is. The result
rides one additive `message_blocks` frame after the turn's `result`, and is
persisted per text part so history replays the same blocks without a second
call.

The pass is progressive enhancement and nothing else. The whole call, one
retry on 429/529 included, runs inside a 2 s budget; a timeout, an error, a
missing key, or an answer below the confidence threshold all mean the
markdown stays exactly as it streamed. No turn waits on the pass and no
answer can render worse for it having been asked. Outcomes are counted
(`classification.passes` by outcome, `classification.latency_ms`) so a slow
or failing classifier shows up in the server's record, not in the reader's
experience. A classifier that keeps failing is not asked: after three
consecutive failures (timeouts, rate limits, errors, malformed answers) a
breaker opens and every pass is skipped without a call for 30 s; each
failed probe after that doubles the wait, up to 30 minutes; one answered
probe closes it and resets the backoff. Openings and closings are logged.

## Versioning

Versions in lockstep with all `@schlessera/brain-*` packages.

### Capture recovery and concurrent requests

`POST /api/brain/add` preserves the CLI capture outcome alongside `success`:
`action`, `path`, `title`, `type`, `indexed`, and optional `indexError`.
A saved file with `indexed: false` is a partial success; retry indexing with
`POST /api/brain/index` (JSON media type) instead of submitting the content
again. Concurrent index retries share one run.

WebSocket session starts reserve their session id before backend routing.
Messages received during routing join the bounded follow-up queue; cancellation
before routing completes drops that queue and prevents the backend from starting.
New-conversation frames retain the client's `draftId` for reply correlation.

Interactive requests pass the existing collision checks and register their
pending response before the host emits a card or waiting status. A refused
duplicate leaves the original request pending for its answer or cancellation.

Wikilink scans visit each canonical directory once, including when directories
have symlink aliases or cycles. Concurrent refresh requests share a rebuild.

## Software status

Authenticated `GET /api/status` includes `software: { release, sourceCommit }`.
`release` is the running `brain-ui-server` package version; `sourceCommit` is
its configured application `SOURCE_COMMIT` (or `dev` when unset). The existing
`version` field retains its source-commit meaning. This metadata is diagnostic,
not proof of protocol compatibility or a check against the latest npm release.
Public `/api/health` deliberately exposes neither release nor commit.

### Explicit Storage maintenance

The [owner-only maintenance API](../../docs/http-api.md#storage-maintenance-additive-2011)
exposes existing Git packing, pin-protected scratch pruning and settled inbox
staging cleanup. Stable caller IDs retain restart-readable receipts; retries
read the same operation. Cancellation and crashes preserve uncertainty about
committed effects. Before/after store measurements and capacity observations are
independent and never promise reclaimed bytes. No retention default or automatic
cleanup schedule changes. The initial Storage pane is delivered separately.

### Recoverable attachment operations

The [human-owner removal API](../../docs/http-api.md#recoverable-attachment-removal-additive-2012)
reviews exact canonical attachments, retains and verifies originals through the
existing native journal, and records per-item intent before removal. Interrupted
work remains readable without replay. Undo is a fresh checked operation that
refuses replacements and disappears when retained detail expires. Ignored,
protected, linked, executable or unsupported targets remain ineligible. Review
runs Git inside a disposable worker; the existing Markdown application stays
narrow. The complete Storage pane is a separate UI delivery.
