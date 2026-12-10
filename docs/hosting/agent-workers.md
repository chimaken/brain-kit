# Agent worker host boundary

The [all-writer decision](../decisions/policy-write-boundary.md) introduced
isolated workers before an agent writer initializes (#1035). The later
[governed-worker decision](../decisions/governed-writable-workers.md) makes
`governed` the 0.42.0 default for interactive and voice turns: ordinary brain
files are writable, while the resolved protected paths remain protected.
`strict` is opt-in and keeps an immutable read-only brain view; autonomous
turns retain their restricted envelope. The shared launcher and actual host
probe enforce the selected profile, with no host-execution fallback.

The server checks the actual configured brain before each interactive, voice,
queued, autonomous and handoff-summary turn. A failed check refuses before
`startTurn`, session/transcript writes or activity-runtime creation. Its visible
message names the missing requirement and the Linux/qualifying WSL2 route;
ordinary error frames carry `failure.errorClass = worker_host_unsupported`.
There is no flag, environment override, weaker profile or unsandboxed fallback.
Standalone autonomous callers default their brain path to the working directory;
hosts with another brain must supply `brainPath`.

The probe uses the real launcher, a disposable nonempty sentinel on the
configured brain filesystem and a nonempty scratch write/read control. It
observes the sentinel from the host, bounds launch execution to five seconds,
and removes its sentinel directory on either outcome. The host must be able to
create and remove that owned fixture. Checks are repeated, not cached from a
version string or an earlier turn.

The server also runs the probe at boot (#1632): the ordinary mode always, and
the restricted mode while autonomous work is enabled. While the Claude backend
is active, both also mount the Claude worker's runtime-state tmpfs at its
configured allowance (#1625). A failure is logged once
with its requirement and does not refuse the boot, because everything except
agent turns still works. `/api/status` reports the latest probe per mode as
`runtime.workerHost`, and each turn's own probe and each "Check again" update
it ([contract](../integration-contract/http.md#worker-host-status-additive-1632)).
While it says the host is unavailable, the app shows a notice above the
composer with the requirement and a link here. The status never admits or
refuses a turn; only that turn's own probe does.

## Separate worker identity

`BRAIN_UI_WORKER_IDENTITY_HELPER` optionally names one absolute, root-owned
executable that is not group/world writable. The server remains non-root;
the host supplies a different nonzero worker UID and a shared group. The
public hosting template owns production helper binaries and installation,
fixed numeric identities, ownership and migration. The kit ships a protocol
and test fixtures, not a production setuid executable. A missing or invalid
configured helper refuses execution; there is no same-UID fallback.

The unchanged descriptor-filtering bootstrap starts one unprivileged external
coordinator before the filesystem filter or bubblewrap. Its control socket is
server-private and authenticates the server identity and a launch secret.
Short-lived helpers receive bounded version-1 JSON packets over a private
`AF_UNIX/SOCK_SEQPACKET` descriptor and authenticate the original launch,
server/supervisor PID start identities and operation. Helper argv is exactly
`<helper> --brain-worker-identity-v1 <operation> <control-fd>`; no shell prefix
or repository-selected executable is accepted. Operations cover launch,
authorized mount acquisition, the gated brain view, verified-tree signalling,
fixed worker-UID raw reading and owned cleanup. SCM_RIGHTS transfers only explicitly expected
descriptors; unexpected handles, substituted roots, wrong filesystem/size,
malformed status, stale identities and unrelated targets refuse.

The coordinator's gate pipe is not the payload's only gate. bubblewrap starts
its sandbox when that pipe reads end-of-file, which happens when the
coordinator dies. So every separate-identity payload also runs behind the
trusted stdin gate: an absolute `/bin/sh` that needs one complete `go` line
before it becomes the command. The server writes that line only after the
coordinator confirms the release. A coordinator or server that dies before
release never starts the payload. Helpers see no protocol change, because the
gate is part of the command after `--`
([the ruling](../decisions/policy-write-boundary.md#the-identity-helpers-start-gate-fails-closed-too--2026-11-03)).

Before releasing bubblewrap's private start gate, the coordinator retains
verified runtime-state and turn-temp directory handles. Their tmpfs
superblocks must represent both outside UIDs: creating them in a user
namespace that maps only the worker UID prevents server-side population.
The qualified helper creates the exact bounded mounts in its private mount
namespace before dropping identity, binds them into the final sandbox and
masks the helper-side source paths. Runtime directories use group access
`0770` (setgid where needed), populated files `0660`, relay directories
`0750` and relay/proxy sockets `0660`. Shared brain/scratch/workspace
directories require the host's setgid ownership arrangement.

A governed launch that retains provider folders also names one `view` path in
its launch request. The helper accepts it only as that launch's own
`--bind <path> <path>` and records it. After the coordinator has acquired the
mounts, the `view` operation (no request descriptors) opens that path inside
the authenticated worker's root as the worker UID. It replies with
`{ dev, ino }` and exactly one directory descriptor. The coordinator holds it
for the server, which qualifies the worker's folder mounts through it and
returns it. Release refuses while it is held. A helper that refuses `view`
keeps these launches from starting; other launches never request it
([the brain view](../decisions/governed-writable-workers.md#data-to-provider-routing-g2)).

The explicitly prepared ordinary egress proxy follows that same helper
selection. Its directory and socket remain owned by the server and use its
shared primary group, with exact `0750`/`0660` modes; a setgid temporary parent
cannot choose another IPC group (`const separateIdentity`,
`packages/host-runtime/src/server/egress-proxy.ts`). Without a helper they retain
owner-only `0700`/`0600` modes. Before mounting the proxy, the launcher checks
canonical paths, server ownership, the expected helper group, exact modes and
socket type. Missing entries, symlinks and widened permissions refuse before
the payload starts (`if (input.egress)`,
`packages/host-runtime/src/server/worker-launcher.ts`). This does not select
the ordinary inference route or enable the proxy by default.

Native output stages use the existing manager's active stage identity. The
manager transfers a root-owned sealed metadata descriptor containing the
keeper PID/start identity, mount namespace identity, authorized merged and
checkpoint roots, and allowance. The broker accepts exactly that descriptor,
rechecks live identities, and joins only the mount namespace before dropping
to the worker UID. A same-UID keeper PID or arbitrary host path alone grants
no stage authority. The ticket is closed before the payload executes.
The native manager's fixed `workerUid` configuration must match the UID from
the successful host probe. Its checkpoint and active-stage readers authorize
an owned ID and relative path, then transfer a bounded output pipe from fixed
worker-UID code. Privileged parents exchange control and descriptors only;
they never stream file bytes. Private strict-area outputs use this reader for
hashing and publication, with the existing stale-target checks and copy
reservations. Missing permission or an unverifiable live destination remains
an explicit publication refusal. Journal capture preserves unreadable file
metadata without inventing a hash, and unreadable directory inventory remains
incomplete and retryable.
Trusted interpreter-based helpers restore catchable signal dispositions after
the interpreter and immediately before the filter/bubblewrap chain.

The actual probe verifies a nonzero distinct outside worker UID, denial of a
server-owned `0600` sentinel under `0700` outside the masks, scratch/temp and
runtime-state writes, relay connection, and the selected brain-write profile.
The host status and capability note report a separate UID only after that
qualification succeeds. Without a helper they disclose shared UID and mask-only
server-state protection, including the configured database mask.

TERM/KILL/INT retain their meaning; STOP/CONT operate on the verified worker
tree, including nested PID namespaces, with completion receipts. Host hold
timing records the existing worker control's stop/resume acknowledgements,
including broker completion. It does not independently inspect kernel process
state, add `/proc` or cgroup reads, or recheck stop evidence. A false or void
control return leaves that clock unknown. Diagnostic failures cannot change
freeze/thaw/kill behavior. An explicit false result from every freeze control
ends the scope as stopped; it never offers Continue. Supervisor
death has an independent kernel-bound termination path established after UID
transition. Control loss, server death, cancellation and setup failure also
terminate owned workers. Recovery never begins while a known owned writer
survives. Retained storage keeps its existing allowance reserved until final
handles and bounded recovery close; cleanup is idempotent and launch-scoped.
Known fixed-reader operations must also finish before cleanup is confirmed.
Recovery copies reserve the existing aggregate output-staging budget in
addition to retained source storage. Closing a handle aborts its pending copy;
the copy reservation remains until that work drains and owned cleanup is
confirmed. An unconfirmed cleanup retains ownership and reservations for
reconciliation rather than reporting successful reclamation. For
end-of-turn cleanup, both backends keep retrying with capped backoff
and release the reservation only once a close is confirmed. Pi initialization
failures and post-launch callback refusals retain the same retry owner. A Claude
launch whose supervisor cleanup is unconfirmed transfers its original retryable
close to that owner too, even though no worker handle reached the backend.
Required native output and checkpoint cleanup must confirm before the failed
launch's reservation is released. Retries do not keep the process alive; shutdown
cancels them and releases no uncertain allowance, including a close that confirms
after shutdown begins. If a legacy or malformed cleanup-unconfirmed error has no
retryable close, both backends keep its charge and emit one structured
`worker_cleanup_stranded` diagnostic with the backend, cause and retained
allowances; they do not schedule an operation they cannot retry. The original turn's Activity events
record the cleanup cause, retained allowances and eventual confirmation,
including confirmation after the turn has ended. After five failed retries a
host diagnostic reports slow reconciliation; retries continue without a restart.

Files made private are read by fixed, uncredentialed worker-UID code through
authorized retained roots: no repository imports/evaluation, path escapes,
symlink aliases, special files or unbounded reads. Runtime copy-out and linked
temp preparation use cancellable bounded packets before publication. A still
unreadable file remains an explicit recovery/governance failure, rather than
fabricated contents or a successful turn.

Recovery is best effort over observed bytes, not an atomic snapshot of mutable
tmpfs. Handles, mappings or operations held outside the supervised tree can
outlive it, mutate source bytes or delay physical reclamation. Closed owned
handles and an empty verified tree do not prove global quiescence or reclaimed
host memory. Configured bounds and known retained/recovery reservations remain
accounted for; external references have the explicit accounting limitation
selected in option E of the [worker identity decision](../decisions/governed-writable-workers.md#external-worker-broker-and-best-effort-recovery--2026-10-15).

## Process and filesystem coverage

`launchAgentWorker` (first-party internal SDK sharing) starts a trusted bootstrap
with three owned FIFO channels. Bun 1.4.2's `"pipe"` channels are Unix sockets,
so the launcher uses `mkfifo`, opens the two ends, and unlinks the private FIFO
paths before launch. The bootstrap validates actual pipe descriptors 0–2 and
refuses unexpected inheritable descriptors. It explicitly closes descriptors
above 2 before `process.execve`; runtime CLOEXEC descriptors are discarded at
exec too. Bun's read-only `/dev/urandom` descriptor is explicitly closed. A
refusal reports only on a validated pipe, so policy-backed stderr cannot be
modified even by the diagnostic itself.

Before bubblewrap executes, the bootstrap runs GNU coreutils `env` from
`/usr/bin/env` or `/bin/env` with `--default-signal`. It restores every
catchable signal disposition to its default, including Bun's inherited
SIGPIPE and SIGXFSZ ignores (#1690). SIGKILL and SIGSTOP cannot be reset.
This option changes dispositions only; it adds no signal-mask policy. The
requested runtime remains free to install its own handlers. A host needs
GNU `env` with this option; a missing or unsupported binary fails the real
worker probe and refuses agent turns.

On Btrfs, the trusted Python filesystem filter runs after that bootstrap
reset. After installing its seccomp rules it restores every catchable signal
disposition again, preserving the signal mask, before executing the worker.
This removes Python's own SIGPIPE and SIGXFSZ ignores without weakening the
Btrfs management ioctl denial (#2066).

Bubblewrap establishes user, PID, IPC, UTS and mount namespaces, drops all
capabilities, mounts the host root read-only, and replaces `/proc` and `/dev`.
The brain mount follows the resolved profile: governed permits direct writes
except to protected paths; strict executes from an immutable read-only startup
view. Restricted autonomous turns keep their existing read-only envelope.
When the server runs as root, the worker's whole `/proc` is read-only as well (#1629, see [running as root](#running-the-server-as-root)).
`/tmp` is a private tmpfs of a fixed size, the worker's
[turn temp](#turn-temp-allowance-and-the-turn_temp-tool), and holds the
per-turn scratch location, which cannot overlap the brain or its ancestors.
Governed turns use the verified scratch and workspace areas at their canonical
paths. Strict turns write private area copies through `/tmp/brain-worker-areas/`
aliases, with validated publication after exit. Host home remains read-only
and may be hidden by the resolved profile masks; per-turn XDG directories are
in turn temp. Non-envelope Claude's `HOME` is a fresh empty read-only mount,
separate from its writable runtime state at `CLAUDE_CONFIG_DIR`. The shell
snapshot and login-shell fallback cannot import operator rc/profile files,
and writes to `~` fail with `EROFS` without consuming transcript storage. The host's Claude config and credentials are resolved before that HOME
override, with the same projection and persistence as before.
`BASH_ENV`, `ENV`, `ZDOTDIR`, `SHELLOPTS`, `BASHOPTS` and exported
`BASH_FUNC_*%%` functions are withheld from non-envelope Claude workers even
when admitted as environment extras. Existing-file rc masks were tried first:
a host-side profile creation after enumeration still reaches the CLI through
the live read-only home, while an absent mask mount point cannot be created
there. The [measured decision](../decisions/worker-writable-areas.md#home-startup-masking)
therefore keeps the approved empty-HOME fallback. Startup symlinks are not
followed in that empty home; the original home and its profile masks are
unchanged. The login shell still reads the image's `/etc/profile`, which may
source `/etc/bash.bashrc`; image startup configuration remains out of scope. See
[what a turn can write](#what-a-turn-can-write-and-where-outputs-go). The
worker receives only explicit environment entries and `BRAIN_WORKER_SCRATCH`.
Turn temp is sized with bubblewrap's `--size`, so every worker needs
bubblewrap 0.7 or later; 0.9 is eligible.
A Claude worker's runtime state is a private tmpfs that bubblewrap sizes with
`--size`, so Claude needs bubblewrap 0.7 or later; the per-turn probe mounts it
and checks its size.
The worker and its descendants are inside the boundary. PID-namespace ownership,
`--die-with-parent` and the returned process handle support cancellation.
The caller owns the returned stdin/stdout/stderr streams and closes or destroys
them when cancelling a worker.

The privileged server, its validated application route and code loaded before
the bootstrap are outside this boundary. #1037 and #1038 moved Claude and pi
SDK/extension initialization into these workers. The integrated
adapter/application proof is `tests/policy-write-boundary.test.ts` (#1039);
the [decision record](../decisions/policy-write-boundary.md#the-integrated-proof--1039)
lists its cases. A passing host probe alone still does not establish that proof.
Interactive and voice workers share the host network namespace and see a
read-only host root. Autonomous turns use the restricted envelope below.

## Claude runtime state and transcript archival

Each Claude worker gets its own **private, size-limited tmpfs** for its runtime
state (#1625): the session files, settings, credentials, the account file and
the project's auto-memory notes (`memory/`). The worker sees it as
`CLAUDE_CONFIG_DIR`; no other worker and no host path can see it. Transcript
state is session-scoped: a resume copies only that session's JSONL and
companion folder; a new conversation copies no transcripts. The server copies
the snapshot in before the runtime starts and, after the worker and its whole
PID namespace are gone, copies back only changed JSONL files for the resumed or
newly created sessions, plus new or changed `memory/*.md` notes directly in the
memory folder. Other saved sessions are untouched. Copy-out refuses links,
hardlinks, special files and anything past the allowance; a memory note another
conversation changed during the turn is not overwritten and is named in the
error, the other notes still persist, and nothing is deleted. An autonomous
turn copies nothing in and writes nothing back. A turn whose provider rules
mask a folder (#2726) copies no `memory/` notes in and saves none back, new or
replacing; its transcript still saves, and the saved notes stay as they were. If the server process dies, its
workers and their tmpfs mounts go with it; nothing is left to clean up.

The allowance does not cover the worker's other writable places (`/tmp` and
`$BRAIN_WORKER_SCRATCH`, which have
[their own allowance](#turn-temp-allowance-and-the-turn_temp-tool), and
workspaces) or its process memory. It is
not a worker memory limit. Where the worker has a cgroup memory limit
([resource limits](#resource-limits)), the tmpfs pages the worker writes count
toward it like its other memory; the pages the server copies in before the
worker starts do not.

### Configuring the allowance and the budget

| Setting | Default | Meaning |
| --- | --- | --- |
| `BRAIN_UI_WORKER_STATE_BYTES` | `67108864` (64 MiB) | Each worker's runtime-state tmpfs, in bytes. |
| `BRAIN_UI_WORKER_STATE_BUDGET_BYTES` | allowance × `MAX_CONCURRENT_SESSIONS` (192 MiB at the defaults) | What all running workers' allowances may add up to. |

Both are whole numbers of bytes, digits only, multiples of 4096; the budget must
hold at least one allowance. An invalid value stops the server at boot with a
message naming the variable. They are host configuration: nothing in the brain
can change them, and a worker keeps the allowance it was admitted with until it
exits, whatever the configuration says later.

Before a worker launches, the server reserves its **whole allowance** against
the budget. Effective capacity is therefore
`floor(budget / allowance)` workers at once, and never more than
`MAX_CONCURRENT_SESSIONS` sessions. A lower budget deliberately admits fewer
workers than the session cap. Autonomous turns and handoff summaries run
workers too and reserve the same allowance, so size the budget for every kind
of turn you run at once (for example allowance × (`MAX_CONCURRENT_SESSIONS` +
`MAX_AUTONOMOUS_RUNS`)). The budget is admission accounting, not reserved RAM:
tmpfs pages are used only as they are written. Leave the host memory for the
server, the agent processes, browsers, other tmpfs mounts and caches beside
it. The budget is per server process; if you run several, split the headroom
between them.

Turns are refused or stopped with these classes, never with a raw `ENOSPC`:

| Class | When |
| --- | --- |
| `session_too_large` | The conversation's settings, memory and resumed history do not fit the allowance. Nothing is copied. The error card offers **Continue in a new conversation** through the existing reviewed handoff flow. |
| `worker_state_busy` | The budget cannot take another allowance while the running workers hold theirs. Refused before launch: nothing is copied or sent. The card offers **Retry**; nothing waits or retries by itself. |
| `worker_state_exceeded` | The running turn filled its allowance. Writes past it failed in that worker only. The runtime may still finish its answer, but the turn ends as this failure, because the part written after the limit was not saved. What was written before it is persisted with the usual checks. |
| `worker_host_unsupported` | Settings, credentials and memory alone exceed the allowance (raise `BRAIN_UI_WORKER_STATE_BYTES`), the host's bubblewrap is older than 0.7 (no `--size`), or the server cannot reach its worker's tmpfs through `/proc` (bubblewrap installed setuid, or `/proc` mounted with `hidepid`). |

The agent reads a note, generated from the same allowance, saying how large its
runtime state is and that it is not for files it makes.

A resumed ordinary conversation also reports one timestamped measurement of
the state actually admitted. At the existing 75% threshold, the agent context
and a dismissible composer notice show the same MiB and percentage. The notice
offers the [reviewed continuation](../decisions/session-handoff.md#measured-saved-state-warning-1679),
without starting work itself. Its age says `As of the last turn`; unknown state
invents no percentage. Dismissal persists for that session/allowance, and a
known allowance change waits for fresh measurement. A size refusal takes
precedence, and busy admission does not imply oversized history.

Pi's corresponding measurement is its existing UTF-8 session-initialization
payload plus growth reserve against the existing 16 MiB pipe bound. It is not
Claude's private-state capacity or the worker's separate turn-temp allowance.

Legacy `brain-claude-state-*` directories are retained. Released historical
writers did not record ownership, so neither a directory name nor a guessed
PID can prove that its owner is dead. The
[2026-10-12 acceptance ruling](https://github.com/schlessera/brain-kit/issues/1679#issuecomment-6129069373)
preserves those unknown leftovers. Current creation, failed-start cleanup and
normal cleanup use the descriptor-held private mount and create no new legacy
host directory; there is no new ownership-marker format or automatic deletion.

## Turn temp allowance and the `turn_temp` tool

Every agent worker, Claude and pi, interactive, voice and autonomous, gets a
**private, size-limited tmpfs at `/tmp`** (#1703). It holds
`$BRAIN_WORKER_SCRATCH`, the per-turn `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` and
`XDG_DATA_HOME` under `/tmp/brain-worker-home`, a pi worker's session state,
and whatever the turn writes to `/tmp`. bubblewrap mounts it with `--size`,
so one worker filling its turn temp gets `ENOSPC` in that worker only: no
other worker's turn temp, no host directory and no shared tmpfs such as
`/dev/shm` takes the bytes. Claude's runtime state is a separate tmpfs below
it with its own allowance, and is never turn temp.

| Setting | Default | Meaning |
| --- | --- | --- |
| `BRAIN_UI_TURN_TEMP_BYTES` | `268435456` (256 MiB) | Each worker's `/tmp`, in bytes. |
| `BRAIN_UI_TURN_TEMP_BUDGET_BYTES` | allowance × `MAX_CONCURRENT_SESSIONS` (768 MiB at the defaults) | What all running workers' turn-temp allowances may add up to. |

The rules are those of the runtime-state settings above: digits only,
multiples of 4096, a budget of at least one allowance, a boot refusal naming
the variable, and an allowance fixed for each worker's lifetime. Before a
worker launches, the server reserves its whole turn-temp allowance against
this budget, in the same admission as runtime state: a worker gets both
reservations or neither. A turn that cannot reserve it is refused at once as
`worker_state_busy`, before anything is sent, and the card offers **Retry**.
Like the runtime-state budget, this is admission accounting, not reserved
RAM, and autonomous turns and handoff summaries reserve it too.

The server reaches each worker's `/tmp` through a directory descriptor it opens
from outside the sandbox before the worker's command starts, and keeps until
the turn's files are dealt with. Every read through it is descriptor-relative
and never follows a link or crosses into another mount, so a worker cannot
redirect it to a host file. This is how linked files are promoted after the
worker exits (below), and how the `turn_temp` tool works while it runs.

**The `turn_temp` tool** (`mcp__brain-ui__turn_temp` for Claude, `turn_temp`
for pi) lets the agent manage its own turn temp without an approval:

- `action: "usage"` returns the bytes used, the limit, the bytes free and the
  ten largest files and directories.
- `action: "purge"` removes the named `paths`, relative to `/tmp`, or
  everything with `all: true`. A path outside turn temp, a link on the way to
  it and runtime state are refused, and a named link is removed, never its
  target. Files the turn's answer already links are kept, because they are
  promoted at turn end; `force: true` removes them anyway, for named paths
  only. The directories the worker was given (`$BRAIN_WORKER_SCRATCH`, the XDG
  directories) are emptied, not removed.

Each purge is a `turn_temp_purge` governance event. After any step that takes
turn temp past 80% of its allowance, the agent is told once, and again
whenever it fills up, in a message that names the tool. The agent's note
states the allowance next to the tool. Autonomous turns have no `turn_temp`
tool: their note states the allowance alone.

After a non-autonomous turn, the Claude backend checks at most once per 24 hours
for sessions idle more than 30 days, using the newest modification time across
their JSONL and companion folder. Running sessions are excluded. It gzip-archives
old sessions under `<config>/transcript-archive/<project>/<id>/` and keeps their
SDK title and timestamps in `index.json`. Durable archive files and the atomic
index precede removal of live files; interrupted moves retain recoverable copies.
Archive failures are logged and never fail the turn.

Archived conversations remain in history. Reading or resuming one restores its
original bytes to the live project folder, refreshes its modification time,
and removes the archive entry. Autonomous state stays empty and nonpersistent.

Pi also bounds each session's serialized initialization and snapshots to 16 MiB,
reserving the larger of 1 MiB or 25% of initialization bytes before launch;
an oversized session or mid-turn snapshot fails with `session_too_large`.

## What a turn can write and where outputs go

An interactive or voice turn has three places a file can be. The
[writable-areas decision](../decisions/worker-writable-areas.md) records their
checks; the [governed-worker decision](../decisions/governed-writable-workers.md)
sets the shipped 0.42.0 profiles. Governed turns write canonical ordinary brain
paths directly. Strict turns keep the canonical execution view read-only and
write verified scratch/workspace copies through the aliases below.

| Place | Paths | Lifetime | Link it for the reader? |
| --- | --- | --- | --- |
| Turn temp | `$BRAIN_WORKER_SCRATCH`, `/tmp` and the XDG directories in it | Deleted when the turn ends | Never: the reader cannot open it. A file the answer links there anyway is copied into `.brain/scratch/turns/<turnId>/` and a host-owned display mapping makes history show the promoted link; runtime transcript bytes stay unchanged. |
| Persistent scratch/workspaces | Governed: `.brain/scratch/` and `workspaces/`; strict: `/tmp/brain-worker-areas/scratch` and `/tmp/brain-worker-areas/workspaces` | Existing workspace writes require the session code-changes switch. Governed writes persist directly; strict writes persist after validated publication. Scratch is pruned after 7 days, oldest first past 1 GB | Yes: link the canonical brain destinations, not the strict aliases |
| The brain | Everything else | Canonical | Yes, as documents |

- **The brain** is writable under `governed`, except the resolved protected
  paths. Native and shell writes are journaled at the documented observation
  points; the server refreshes the index after the turn. Under `strict`, the
  execution view stays read-only and ordinary Markdown changes use the server's
  validated write/edit tools. Direct writes outside its selected area aliases
  fail. Autonomous turns retain their restricted permissions.
- **The turn's data tree** (`/tmp/brain-worker-data`, read-only) is what a
  strict, voice or autonomous worker's brain tools read: the documents as the
  turn started plus every change the turn's own applications and image masks
  committed, with a search index the server brings up to date before the next
  search. The
  `brain` CLI in a shell, Claude's `brain` MCP server and pi's brain tools use
  it as their data root (`BRAIN_ROOT`); configuration still loads from the
  frozen view at the brain path. Claude's `Read`, `Grep` and `Glob` and shell
  commands that name the brain path see the turn-start bytes; a Claude `Read`
  of a path the turn changed is refused and points to `mcp__brain__brain_read`, and
  Claude's file tools do not read the tree itself.
  Admission copies the startup view's documents into it (O(brain): about
  0.05 s for 2,000 notes and 0.25 s for 10,000 on the native fixture) and
  seeds its index, on the server's temporary directory.
  Under a provider rule the tree leaves out the masked folders, and only
  changes that pass the provenance rule enter it; the turn's private index is
  read-only to the agent.
- **`.brain/scratch/`** is created when missing and made writable when every
  segment is a real directory (no symlink), no mount point sits at or below
  it, and, in a git repository, git ignores it (`brain doctor --fix` adds the
  line). Governed exposes its canonical path; strict exposes a private copy at
  `/tmp/brain-worker-areas/scratch` and validates publication after exit.
  A scratch name whose file also has a name outside scratch is
  unlinked before the turn. `brain render --scratch`, `brain image --scratch`
  and `brain scratch prune` work inside a turn, and the reader opens the path
  the command prints. The server never follows a symlink under `.brain/` when
  it serves, previews or lists a scratch path.
- **`workspaces/`** is read-only in default governed and strict turns when present at admission. An absent optional area leaves governed note writes live, creates no mountpoint, and any content created beneath that name is retained and charged as ordinary content for that turn. The next default turn seals it. Core
  always excludes it from the index. The host checks its root, symlinks and
  mount topology but skips the writable-alias walk. Inspecting source does
  not capture checkout content, read checkout ignore policy, retain workspace
  change rows or charge workspace bytes to that turn. A write, install or
  build needs the session's code-changes switch or a managed worktree; the
  worker's note names both alternatives. The preference is per session,
  survives resume and applies at the next admission, leaving a running
  worker unchanged. When enabled, the existing real directory gets the
  previous writable mount, alias scan and byte bounds. Ordinary workspace files
  keep per-file journaling; covered Git checkouts retain one endpoint receipt
  per checkout (see the [history contract](../integration-contract/http.md#checkout-change-receipts-4297)):
  governed uses its canonical path; strict uses a private copy at
  `/tmp/brain-worker-areas/workspaces` with validated publication after exit.
  Writable qualification still refuses outside hard links, mount points,
  unreadable directories or more than 200 000 entries. Contained links are
  allowed. An overlapping default turn never inherits that writer's workspace
  rows or byte charge.
- **The real host home** is not a writable host escape. The resolved profile may mask its
  contents; only the selected runtime inputs restored by that layout are
  available. A write into a read-only home fails and is retained as a roadblock.
  `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` and
  `XDG_DATA_HOME` point at per-turn directories under
  `/tmp/brain-worker-home`, which is what headless Chromium needs to start,
  and the agent's note says to point a tool there. There is no per-turn home
  overlay: bubblewrap keeps an overlay's writes in a host directory, which no
  size-limited mount can hold. Non-envelope Claude uses a separate empty
  read-only `HOME` to exclude operator shell startup files; its prepared
  writable `CLAUDE_CONFIG_DIR` is unchanged. The real home retains its original
  read-only path and masks. A tool that needs configuration there must name
  its path explicitly where the profile exposes it, including configuration
  previously read as `~/.gitconfig`, `~/.npmrc` or `~/.netrc`. HOME-derived defaults such as core's `~/.local/bin`
  and geo cache/admission see the empty read-only home; a geo cache miss
  refuses before a request instead of creating private per-worker admission.
- **Turn temp** is the worker's own size-limited `/tmp`
  ([above](#turn-temp-allowance-and-the-turn_temp-tool)). When the worker
  exits, files its answer linked there are copied into
  `.brain/scratch/turns/<turnId>/` (128 MiB per file, 256 MiB and 64 files per
  turn) through the server's held descriptor, the saved answer links the
  copies, and the tmpfs is released. A symlink anywhere on the path, a
  hard-linked file, a directory, runtime state or anything over the bounds is
  not copied, and its link stays as written. Each copy or refusal is a
  governance event (`GET /api/governance/events`).
- **Restricted (autonomous) turns** bind no area and have no host home:
  `$BRAIN_WORKER_SCRATCH` and `/tmp`, sized like every worker's turn temp, are
  the only writable places, and nothing in them is promoted.

Every turn's agent reads a note generated from the same resolved layout that
builds the mounts, so it is told exactly which of these it has this turn,
and to put anything it links into `.brain/scratch/`, never into turn temp.
When a `brain` CLI write hits the read-only brain, the error names the rule
and the route: `brain render` and `brain image` say to use `--scratch`.

## Maintenance workers: the server never runs the brain's code (#1648)

Maintenance commands have a separate **256 MiB** temporary-write allowance,
reserved in full against a separate **256 MiB** aggregate budget before any
repository code executes (#1708). `BRAIN_UI_MAINTENANCE_TEMP_BYTES` and
`BRAIN_UI_MAINTENANCE_TEMP_BUDGET_BYTES` override them with positive, safe,
4096-byte-aligned counts; the aggregate must cover one allowance. Raise the
aggregate explicitly for parallel maintenance. Neither value derives from
agent-session concurrency or uses agent turn temp, runtime state or the
separately bounded startup/publication storage.

Admission is immediate: a command that does not fit is refused with
`worker_state_busy` before anything runs. The refusal names what holds the
budget by kind only (`index`, `scratch query`, `git`, `sync`, `probe` or
`command`), never a path or a process. At the defaults one allowance fills the
budget, so the automatic index and a turn's scratch check cannot overlap
(#3461). An automatic index that loses that race stays pending and runs as
soon as the budget frees; it is not reported as a failure, and close
discards it. A turn whose scratch check loses keeps `.brain/scratch/`
read-only for that turn, as before. An index you request still reports busy
at once.

Each command's sized private `/tmp` contains scratch and fresh XDG config,
cache, data and state directories. Credential-free HOME is also in that
filesystem. Credentialed HOME is readable but read-only; writes requiring a
writable HOME refuse honestly. Host masks and `/dev`, including `/dev/shm`,
are read-only. The transport worker's empty root and device mount are also
read-only, while its bounded `/tmp` and selected mirror mounts remain writable.
Authoritative brain/publication outputs, the host-owned Git
mirror and explicitly selected span sinks retain their existing ownership and
storage boundaries; they are not temporary overflow destinations.

The maintenance-only nested-usernamespace restriction was explicitly approved
on [#1708](https://github.com/schlessera/brain-kit/issues/1708#issuecomment-6128047037).
Both repository-evaluating maintenance and its separate host-owned Git
transport receive `--disable-userns` and `--assert-userns-disabled`;
an implementation unable to enforce them refuses at startup through the
existing worker-host requirement. A maintenance command needing another user
namespace is unsupported. Outer worker namespaces, credentials, egress,
command membership and agent-turn profiles are unchanged.

Server and cron select their admission ledger from the canonical configured
UI database identity, beside that existing host operational state. This
shares the budget across authorized server/cron users and different launcher
temporary directories. Ledger creation follows the state's existing owner,
group and access; it grants no new access and changes no UI-state permissions.
The ledger can admit the boot probe without prematurely creating the UI
database. Backend recreation and configuration changes retain live rows.

A host check that cannot reserve its allowance reports the actual busy reason
without claiming the uncompleted qualification passed. It retries once capacity
is released and keeps repository execution on the worker path. Independent
clients may reuse a completed successful qualification for the same brain,
state identity and resolved limits, so probing does not race their serialized
output lifecycle. Other commands still obtain their own full reservations.

Standalone SDK calls without persistent UI state keep a private per-uid
ledger under `/tmp/brain-maintenance-budget-<uid>/`. Separate private `/tmp`
views have independent standalone domains. An in-memory UI database provides
no shared persistent state identity and uses that standalone domain.

Both domains record full allowances, boot, PID-namespace and process-start
identities, and attach the bootstrap before exec. A live attached worker
remains counted if its launcher dies; positively dead ownership is recovered
on the next admission. Sharing state across different PID namespaces does
not establish globally recoverable process ownership: unverified foreign
ownership remains held. Actual shared-state admission, release and crash
recovery are qualified with distinct server/cron uids in the same PID
namespace. Reservations are released idempotently after worker exit. This is
logical capacity accounting, not reserved RAM. Busy admission refuses with
`worker_state_busy`; no code ran and no agent runtime state was lost. Temporary
filesystem exhaustion is `ENOSPC`; it does not authorize a host-backed fallback.

Once a turn can write the brain (the `governed` profile), every file the
brain supplies is agent-writable input: `brain.config.ts` and whatever it
imports, a `bunfig.toml` preload, an `.env`, git's includes, filters and
refs. A host process that evaluates any of them runs what an agent wrote. So
while the host execution boundary holds, the server evaluates none of them
itself. It runs that work in a **maintenance worker**: the same bubblewrap
launcher, with the brain bound read-write, the host root read-only, and
`/run`, all of `/var`, `/home`, `/root`, `/mnt`, `/media`, `/srv`
and the UI database's directory masked by empty private tmpfs mounts. Required
private regular files, including the native loop backing file, are covered by
read-only `/dev/null` binds after permitted runtime and HOME binds. Their
original bytes remain inaccessible even when the backing file is outside a
masked directory. No host
Unix socket below them is reachable. The all-`/var` mask includes `/var/tmp`,
`/var/spool`, `/var/snap` and future layouts; it has no `/var/tmp` exception
([the October 22 ruling](../decisions/governed-writable-workers.md#network-egress)).
Governed and strict workers use the same host masks, with their existing
private `/tmp` behavior. The server's Bun and its explicit runtime inputs are
bound back read-only: regular files and required package/dependency
directories, rather than the whole masked ancestor. A runtime installed
under `/var` or a home keeps working while neighboring host sockets stay
hidden; nothing the brain names is a runtime exception.

Google credential homes are also hidden: the configured `BRAIN_UI_GOOGLE_HOME`
and the standalone default `.local/share/brain/google` under the server's
`HOME`, wherever an existing directory is safe to mask. A separate worker
identity needs no mask behind an ancestor it cannot search, on a filesystem
whose kernel enforces that (see below). Every maintenance
launch that runs as the server receives exact masks for those homes, including
behind server-owned `0700` ancestors. This includes synchronous readers,
credentialed maintenance, and asynchronous maintenance without a separate
identity. These masks do not widen over a neighboring brain. Masks inside
`HOME`, or inside any read path bound back over a host mask (such as a parent
Git repository holding the brain), are laid again after that read-only bind. At
these safe-to-mask homes, sandboxed workers see an empty tmpfs, an absent path,
or (under the separate identity) `EACCES` behind an unsearchable ancestor; the
host directory and `token.enc` stay out of reach (`googleWorkerMasks`,
`packages/ui-server/src/google/home.ts`; `maintenanceMounts` and
`runtimeMaskOverlays`, called from `workerCommand`,
`packages/host-runtime/src/server/worker-launcher.ts`). A read path that is
one of those homes, or lies inside one, would show the home itself. So a
maintenance launch refuses when an operator-configured read path, the exec
wrapper (`BRAIN_UI_EXEC_WRAPPER`) or a module repository's host mirror
(`BRAIN_UI_MODULE_REPOSITORIES`), resolves there; its cause names the setting
and the home, never the path. The check runs at every launch, as the path
resolves then; only that launch refuses, and correcting the setting clears it
(`googleHomeRead`, `packages/ui-server/src/brain/host-boundary.ts`).

Every other launch is checked in the launcher itself, so whatever a backend,
an injected backend registry or a later envelope binds is covered. The host
registers the homes it masked, by name, for its brain, with the operator
settings whose paths a worker may bind: the exec wrapper and killer,
`CLAUDE_CODE_PATH` and `PI_CODING_AGENT_DIR`. Every launch in the process,
whichever brain it serves, is checked against the homes every brain
registered; a refusal names only the launching brain's own settings. The
launcher refuses any launch whose finished mount plan binds one of those
homes, or a path inside one. The refusal names the setting, or the bind's
role when no setting explains it, and the home, never the path, and only that
launch refuses. A bind that holds a home shows it at the home's place inside
the bind, so the launcher reads the finished mount table
(`privateHomeMasks`, `packages/host-runtime/src/server/worker-private-homes.ts`):

- A later mount that lands on that place or above it (a mask, or a bind the
  launcher checks in turn) hides the home there. A `--*-try` bind whose
  source is missing is never laid, so it hides nothing and refuses nothing.
  One whose source the server may not look at is judged for a refusal, but
  hides nothing.
- Otherwise, in an agent or maintenance view (the restricted agent
  included), the launcher lays the home's mask there after every other
  mount: an empty read-only tmpfs over a directory, `/dev/null` over any
  other file. The root bind of a full view therefore keeps launching.
- A Git transport gets no mask. One inside a local remote or the mirror
  could hide the remote's hooks or storage and change what the push does,
  so a transport bind that holds a home the plan leaves in view refuses the
  launch instead.
- A home whose path now passes through a symbolic link (the home itself, or a
  directory above it, replaced since boot) refuses every launch with a bind
  that is, lies inside or holds its registered place or any path it now
  resolves to, whatever mounts follow, the root bind of a full view
  included. A mask at the link's place would land on whatever the link
  points to, and one at the target could hide anything, so nothing
  establishes what a worker sees there. Putting a directory back in place of
  the link clears it on the next launch.
- A bind whose source the server cannot look at, for any reason but a
  missing source (a directory on the way it may not search, a loop), is
  uncertain, optional or not: another identity might see what it shows. One
  whose path holds a home's place or where that home now resolves refuses
  the launch, whatever mounts follow; one whose path holds no home and lies
  inside none refuses nothing. Its path is judged as written, and where a
  symbolic link on it leads as far as the server can follow it: each link up
  to the first component the server cannot examine is resolved, and the rest
  taken as written (`partialResolution`,
  `packages/host-runtime/src/server/worker-private-homes.ts`). A link that
  leads through a directory the server may not search into a home, or into a
  place holding one, is refused like the home's own path. A home the server can no
  longer look at (a directory on its path it may not search) is uncertain
  too: every launch with a bind that holds its place refuses, whatever mounts
  follow, the root bind of a full view included, since no mask there
  establishes what is behind it. Either refusal names the setting or role and
  the home, never a path; letting the server look at both again clears it on
  the next launch.

Every bind is judged by the paths it resolves to, against where each home
resolves now, so a path a planner canonicalized before planning is judged
as well: a restricted worker's read path, or a sync's local remote, that
names a home's old place or leads to where it moved.

Under the separate worker identity, a directory between the bind's root
(included) and the home that the identity cannot search leaves the home
behind it, as boot does for a home it left unmasked. A server-owned
directory counts when its mode bits give neither the server's shared group
nor others search. Another user's directory counts only when a real probe
verified the identity's uid (`verifiedWorkerIdentity`,
`packages/host-runtime/src/server/worker-launcher.ts`), that uid does not own
it, and its mode bits give neither the shared group (the only group the
identity keeps) nor others search. A barrier above the bind's root does not
count: a bind below it rebuilds the path without it and gets the mask.

Either way, the mode bits must tell the whole story. When a directory's
group-class search bit is set, that bit may be an access ACL's mask standing
for a grant the mode bits do not show. The launcher then reads the ACL itself
(`aclDenies`, `packages/host-runtime/src/server/worker-private-homes.ts`),
and the directory counts only when the ACL also denies the identity search:

- the identity's own named entry decides, when a probe verified its uid;
  with none verified, any named user's grant may be the identity's;
- a named group's grant counts whichever group it names, since no probe
  verifies the identity's groups;
- otherwise the owning group decides when it is the shared group, and
  others decide when it is not.

A directory with no ACL keeps its mode bits' answer. One whose ACL cannot be
read is no barrier, and the home's mask is laid.

Mode bits and an ACL say who may search a directory only where the kernel
enforces them itself. So a directory counts as a barrier only on a
filesystem whose kernel driver does, known by the type `statfs(2)` reports
for the directory (`kernelEnforcesPermissions`,
`packages/host-runtime/src/server/worker-private-homes.ts`):

- ext2, ext3 and ext4, XFS, Btrfs, tmpfs, F2FS and overlayfs;
- a ZFS dataset (whose type OpenZFS defines outside the kernel's own list)
  whose super options, as the process's mount table (`/proc/self/mountinfo`)
  lists them for the mount that holds the directory, name exactly one ACL
  type, POSIX or none (`posixacl` or `noacl`). A dataset with NFSv4 ACLs
  (`nfs4acl`) keeps entries the POSIX ACL read sees as no ACL at all, so one
  granting the identity search would be missed; it, a dataset whose options
  name no ACL type or more than one (`posixacl,noacl` included), and one
  whose mount cannot be read count as unverified (#5612);
- a FUSE mount whose super options, read the same way, include
  `default_permissions`: the kernel then checks mode bits itself before the
  daemon sees a request.

The mount that holds a directory is the one the kernel's walk through the
mount table reaches by mount and parent ids: a mount stacked on another at
one place sits on it, and a mount over a directory above an earlier one
hides that one, though both stay listed. It must be a mount of the
directory's own filesystem, the device `stat(2)` reports for the directory
(the table's `major:minor`), and every row of that device at or above the
directory must agree. Where the rows do not determine one mount, or the
mount they reach is of another device, the directory is unverified (#5612).

Any other directory that the mode bits and ACL say the identity cannot
search is unverified: on FUSE without `default_permissions` (whose daemon
decides), NFS, CIFS, 9p or a type the launcher does not know, or where the
type or a FUSE mount's options cannot be read, the identity may or may not
pass it. bubblewrap itself runs as the separate identity, since the identity
helper drops to it before starting bubblewrap, and lays each mask through
the directories the bind shows, an unverified one included. So no mask
behind it is known to be layable, and without one a worker might reach the
home. A launch whose bind holds a home behind an unverified directory, with
no later mount over the home's place, therefore refuses
(`unverified_barrier`) instead of handing bubblewrap a mask it may not be
able to lay. Its cause names the setting, or the bind's role, and the home,
never a path, and is recorded as every other refusal here is. Only launches
whose binds hold that home refuse, and every launch is checked again.

Boot judges a home by the same rule (`reachable`,
`packages/ui-server/src/google/home.ts`). It leaves a home unmasked behind a
directory the identity cannot search only where that directory is credited.
Behind an unverified one it masks the home, and the launcher widens that mask
to the directory (`workerMaskCover`,
`packages/host-runtime/src/server/worker-launcher.ts`), where the identity
can lay it, so the root bind of a full view keeps launching. Where that wider
mask would hold the brain or a directory workers must see, boot lays none,
and every launch whose bind holds the home, the root bind of a full view
included, refuses as above; the home's own check refuses with them
(`home_unverified_barrier`, #5612), so Google stays unavailable until the
directory is credited again or the home moves. A home boot left unmasked
behind a credited directory fails its check once that directory is no longer
credited, as launches that hold it refuse: `home_moved` where the widened
mask could have been laid, until the server restarts, and
`home_unverified_barrier` where it could not.

To clear an `unverified_barrier` refusal, an owner can:

- keep the home on a credited filesystem, or mount the FUSE filesystem with
  `default_permissions`;
- move the home, or the path the named setting points at, apart from each
  other;
- or, where boot could lay no mask, move the home out of the directory that
  also holds the brain or what workers need, and restart the server.

A helper is therefore refused only for the backend that binds it: an agent
worker binds the exec wrapper, a pi worker the exec killer
(`BRAIN_UI_EXEC_KILLER`) as well, and Claude's restricted envelope neither.
Claude also binds its runtime and the scripts it runs, and pi its prepared
npm resources from its agent directory. A Git transport binds a local remote
(an absolute or `file:` URL) writable, at the path it resolves to, so a sync
whose remote is a home, lies inside one or holds one there, or reaches a home
now behind a symbolic link, is refused before the transport starts. An
autonomous inbox run refused this way records the cause on its run and in
one structured log line, as an interactive turn does.

A hosted sync binds its mirror, which the host keeps in the UI database's
directory, so a sync run whose mirror is one of those homes, lies inside one
or holds one is refused before it creates or binds anything. The mirror is
judged by its place against the homes boot masked, not only by what is there
now: after a home moved away, its place stays masked until the server
restarts, so the sync stays refused rather than recreating the mirror there
(`syncMirror`, `packages/ui-server/src/brain/host-boundary.ts`). The Git
transport uses an explicit mount list without the host root or complete
`HOME`; its read paths remain excluded from valid Google-home locations.

An owned installed runtime may also live beneath `/tmp` (#1844/#1901).
Private temp is mounted first; only its resolved executable/package/dependency
closure is then retained read-only, including required installation aliases.
Unrelated host-temp files stay hidden, and explicit private files/directories
inside the closure stay masked through those aliases. The temp allowance,
other workers' isolation and the profile's brain permissions stay intact.

Use a location separate from reserved worker scratch, runtime state,
writable-area aliases, XDG directories, maintenance HOME/state/output, relays,
proxies, `/proc` and `/dev`. A runtime path or alias overlapping one of these,
including an ancestor or descendant, is refused before dispatch with the
offending path. Install the owned runtime in a noncolliding directory; this
restriction does not reject ordinary `/tmp` installations. It never falls back
to running outside the worker or exposing the host's entire temp directory.

What runs there, and how it meets the brain's **writer gate**:

| Work | Credentials and network | Writer gate |
| --- | --- | --- |
| Application route planning (`brain_add`) and its index refresh | None | Shared |
| Interactive `brain hygiene` (excluding the explicit propagation prepass), `skills sync`, `scratch prune`, module settings, enable and disable | None | Shared |
| Explicit `brain hygiene propagation` and opted-in `hygiene-propagation` cron job | Yes | Exclusive |
| `brain briefing`, `stats`, `list`, `read`, `validate`, `module list`, `--version` | None | Shared |
| `brain search` | Yes (the query embedding) | Shared |
| Hosted `brain sync` (client, streamed route and generated sync cron job) | None in the brain; Git credentials only in the host mirror transport | Exclusive |
| `brain index`, `add`, module actions, `maintain`, module and hand-written cron jobs | Yes | Exclusive |
| `git check-ignore` and `rev-parse` against the brain | None | None |

Every maintenance worker binds the brain read-write and runs code the brain
supplies, so even a reader takes the gate shared: nothing runs beside an
exclusive holder. Search is the one credentialed command held shared, so a
search never waits for every running turn. Git's ignore checks run a fixed
git command with no gate; for a brain inside a parent repository the worker
sees that repository read-only, and where no worker can run the check
refuses rather than run git on the host.

- **Credential-free** means only plain settings (`PATH`, `TZ`, locale,
  `BRAIN_PATH`) reach the command, a private empty `$HOME`, no network
  beyond loopback, every `.env*` file at the brain root (or the file an
  `.env*` link leads to) replaced by one that cannot be opened, and
  `BUN_OPTIONS=--no-env-file`, so no Bun process in the worker loads an
  `.env` at all. The index refresh after an application is
  credential-free because the turn waits for it, so new chunks get their
  vectors from a keyed `brain index` the server queues to run once the gate
  is free.
- **Credentialed** work receives the credentials it was always given
  (the `brainCli` or `cron` audience), the host network, and the server's
  `$HOME` read-only, with temporary tool writes in private bounded XDG directories. That is the interim
  exposure the [decision record](../decisions/governed-writable-workers.md#the-host-execution-boundary)
  names until the metered relays land: code the agent can
  write, such as a helper the config imports, could read those credentials.
- **Hosted Git sync** keeps a private bare mirror beside `DB_PATH` (a private
  temporary directory for an in-memory database or standalone client).
  Commit, pull, merge, judgment and indexing run without credentials or host
  network access, using complete immutable startup inputs and a separate
  validated output workspace. Judgment there is the deterministic strategies
  only: no agent can log in, so the worker's launcher sets
  `BRAIN_AGENT_RUNNER_UNAVAILABLE=1` and a conflict no strategy resolves ends
  `needs-judgment` (exit `3`, nothing pushed) with a "judgment unavailable;
  resolve manually" notice, instead of launching an agent CLI that can only
  fail (#3243). Local outputs publish before the next credentialed
  transport phase. They fetch and push over the local file transport; only
  mirror objects and refs are writable, while its configuration, hooks and
  root remain read-only. Maintenance completion awaits both the outer
  bubblewrap monitor and EOF on the output pipes retained by namespace init.
  A descendant can leave files between CLI exit and namespace teardown;
  file presence alone does not show a surviving process. Before admitting
  another transport, the host rejects linked storage and object alternates
  and runs `git fsck --full --strict` before pushing. The transport has an explicit
  system/mirror mount list and never mounts the brain or its `.git`.
  It uses the literal protected `remote.origin.url`, without loading includes;
  writable Git includes cannot choose the credential's destination.
  GitHub HTTPS uses `BRAIN_UI_SYNC_GITHUB_TOKEN`, falling back to
  `GITHUB_TOKEN`; these tokens never enter brain maintenance workers. SSH
  transport sees only the host's `.ssh` directory and optional admitted
  `SSH_AUTH_SOCK`, with no complete home mount. The mirror stores no token or
  credential helper. A remote push race retries the existing deterministic
  re-pull flow up to three times. Terminal `brain sync --json` is unchanged.
- **The writer gate** lives in the UI database, because the cron runner is a
  separate process. Turns and credential-free maintenance hold it shared;
  credentialed work waits until no shared holder remains and then holds it
  exclusively. A holder whose process died is cleared by the next request.
- **The brain's CLI must be installed in the brain** (`bun install`, so
  `node_modules/.bin/brain` is a real package inside it). A CLI linked to a
  path below a masked directory is not visible in the worker. Governed and
  strict interactive workers prepend the brain's `node_modules/.bin` to the
  inherited `PATH`, as maintenance workers do. Other entries keep their order;
  restricted autonomous workers retain `/usr/bin:/bin`. If the packaged `brain`
  is absent, the sandbox note asks for `@schlessera/brain` to be installed in
  the brain repository with `bun install`. This adds no host-directory access.
- **Cron** lines now start with `cd /`, outside the brain: the runner is a Bun
  process and must not load the brain's `bunfig.toml` or `.env`. The runner
  starts each repository job in the brain itself, in a maintenance worker,
  and reconciles any governed turn a dead server left behind first.
- **A module job's repositories** are fetched by the host, never by the job
  (#3380). Before a module job, the runner reads `brain module list --json`
  in a credential-free worker. It fetches each repository the job's module
  asks for only if `BRAIN_UI_MODULE_REPOSITORIES`, the operator's allow-list,
  names it too, and refuses the job otherwise. The sync transport fetches
  into a private mirror beside the sync mirror, using the sync credential.
  The job's worker reads that mirror through a Git URL rewrite and holds no
  Git credential. Leave the setting empty to fetch nothing.
- **A module job's GitHub API calls** to those granted GitHub repositories go
  through a per-run host relay socket (#4259), never a token in the worker. The
  relay adds `BRAIN_UI_MODULE_GITHUB_TOKEN` (no fallback) and allows writes only
  where `BRAIN_UI_MODULE_GITHUB_WRITES` enables them per repository. Leave the
  token unset to refuse every call.

**When the boundary holds.** `governed` is the default profile, so the
boundary holds wherever `governed` can run, and from then on for good: once
a governed turn has started on a brain (a fact kept in the UI database), or a
real probe has proven the worker boundary in this process, a later failure
never hands the brain's code back to the host. `governed` cannot run, turns
run under `strict`, and the brain's code stays on the host only when:

- the server's working directory is inside the brain (`server_cwd_in_brain`;
  start it from a directory outside the brain), or
- the host cannot run the worker boundary at all, or cannot start a
  credential-free maintenance worker with its private network namespace
  (`worker_host_unavailable`). The worker host probe starts outside the brain
  and loads no `.env`, so nothing the brain holds can fail it.

`GET /api/status` reports this as `runtime.workerHost.governed`, with
`hostExecution` `"worker"` or `"host"`, and the boot log says it once.

**No host execution under a provider folder policy.** If
`context/policies/governance.md` names a provider folder (`<root>/**`), or
cannot be read or parsed, a `"host"` server refuses every command that would
run the brain's code on the host. Removing the folders from the policy does
not release a folder that a running turn still retains, and that turn keeps
refusing host commands until it ends. The command fails before any process
starts, with `HostFallbackRefusedError` or, beside a running turn, the
existing peer refusal. Nothing can prove that
every descendant of a host process has exited, and one that survives could
replace a folder a later governed worker relies on. Run the server where the
worker boundary is available, or remove the provider folders from the policy.
If the server ran host commands before a folder policy was added, make sure
none of the processes they started is still running before you rely on that
policy. Restarting the server does not stop a detached one
([decision](../decisions/governed-writable-workers.md#the-host-execution-boundary)).

**Queued work under a provider folder policy.** Once a policy names provider
folders, autonomous queued work runs only on inbox threads whose every item
the server can show was written without those folders: arrivals people made
through the share or queue routes, server notices, and autonomous runs that
already had the folders masked. Work queued before the policy, or added by a
conversation, is refused with `provider_masked` before any provider is
reached; it stays in the inbox, retries with backoff and then appears as a
dead-lettered decision for the user to handle in the app. Expect that for
existing queued work when you first add a provider rule
([decision](../decisions/governed-writable-workers.md#data-to-provider-routing-g2)).

**Operational state must live outside the brain, in every hosted profile.**
Before opening SQLite, provisioning the private poke token, reconciling turns or
executing brain code, the server resolves `DB_PATH` and
`BRAIN_UI_INBOX_POKE_TOKEN_FILE` through symlinks, including existing parents of
new paths and the derived quarantine sibling. Database, WAL/SHM and private-state aliases through hardlinks or bind mounts inside
the brain refuse too, including new database paths beneath a mounted state parent.
Aliases wholly outside remain valid. Masks cover configured directories and
resolved database, token and quarantine targets. For an in-memory database, private quarantine storage under `TMPDIR`
(or the system temp directory) is checked too. A database or private state file or directory inside the brain refuses
boot as `OperationalStateInBrainError`. The same resolver reports
`database_in_brain` or `private_state_in_brain` with migration guidance on the
host boundary status surface. The thrown boot error carries that diagnostic as
`status`, and the boot log records it; a refused server opens no HTTP listener.

Stop the server, move its state directory outside the brain (keep the database,
WAL/SHM siblings and `brain-ui-quarantine/` together), set `DB_PATH` to the moved
database, and restart. Keep the poke token in a private directory outside the
brain, such as `/run`, and update `BRAIN_UI_INBOX_POKE_TOKEN_FILE` if necessary;
the server provisions a fresh token at boot. Choose a dedicated state directory
beside the brain, so masking it does not cover brain inputs. There are no strict
private-state exclusions; the worker masks retain their existing strength.

**Crash recovery.** Before a governed turn's worker launches, the server
records which protected paths exist (the decision's tier A and B, with
identity and bytes) in the UI database. At boot, and in the cron runner
before any job, every turn with a record and no end whose server is gone is
reconciled first: a protected file that appeared during it (a
`brain.config.ts`, a `bunfig.toml`, an `.mcp.json`, a new `.env*`) and any
protected ancestor swapped for a link are moved into `brain-ui-quarantine/`
beside the UI database, byte for byte, and logged. Nothing evaluates the
brain before that. A path that cannot be moved keeps the turn's record open,
and the server refuses to start (and cron jobs refuse to run), naming it,
until it is removed from the brain.

**Policy selection.** At each interactive/voice admission the host reads
`context/policies/governance.md` as data, never loading the brain's config.
Its [schema and defaults](../supported-inputs.md#governance-policy) select the
profile and add/release eligible protection. A known invalid edit records a
notice and retains the process's last valid effective policy/hash, or built-in
defaults before any valid input. A missing file selects defaults. An explicit
host `strict` override stays stronger. The exact captured policy/hash and
selected profile are immutable for the turn and retained in host operational
state for the journal; later edits apply to later turns. Actual voice uses the
voice profile; dictation remains interactive. Autonomous turns do not load this
policy. Check an edit with `brain policy check --json`; a valid check does not
imply budget, scope, network, outward or provider enforcement is active.

## Per-turn scope caps (#1670)

Hosted interactive turns use the frozen admitted policy's scope fields. Built-in
caps are 500 tool calls, 120 wall minutes, 1,000 distinct observed changed paths
and 4 GiB of captured changed regular-file versions. Calls/time derive from the
recorded distribution; file/byte defaults are provisional maintainer choices,
not measurements. Explicit policy values override them. The existing independent
host timeout, resource limits and bounded storage still apply, including paused
time; the picker and capabilities note state the actual enforced inputs.

The shared raw journal observes each tool completion and every 15 seconds,
including brain and scratch, plus workspaces for sessions with code changes
enabled, and the monitor reads `statfs` at each
observation. It freezes a running worker on a reached cap or below free space
max(5% of filesystem capacity, 2 GiB). A delegated cgroup confirms its freezer;
otherwise the parent verifies the worker PID namespace and stops its process
tree. The trusted namespace reaper remains alive to handle host death; agent
processes and descendants stop. No host execution fallback or unrelated signals
are used. A final frozen snapshot records the observed count and overshoot.
Snapshots cannot capture intermediate writes overwritten before observation;
missing data remains unknown and overlapping writers share attribution.

Interactive work waits on the existing in-turn Continue/Stop card. Continue
adds exactly the original cap once for that dimension in this turn; the exact
new ceiling is displayed first. A second hit for that dimension permits Stop
only. Other dimensions retain independent grants. The disk floor permits Stop
only, including when another writer crosses the floor during an existing pause.
The newest floor pause replaces the active Continue control without granting it.
True voice stops without granting; dictation remains interactive. Pi
continues to refuse true voice admission because it declares no voice posture.
Autonomous Queue limits are unchanged.

A paused worker stays paused while an authorized client that can answer for its
session is connected. After 30 minutes with none connected it stops; independent
hard limits can end it sooner. Reconnection never resumes it automatically.
Restart ends the worker and records an interrupted receipt, preserving partial
work and retained journal observations. Decisions/readback require current
approval authority and exact event/turn/session identities; retries have one
effect and another device's answer is reported. Scope facts use the same single
turn disclosure as changes and cost, without a new destination or control cache.

## The restricted envelope for autonomous turns (#676)

`runAutonomousTurn` sends every autonomous turn with
`autonomous.containment: "restricted"`, and dispatches only to a backend that
advertises `capabilities.restrictedAutonomous`; both first-party backends do.
A handoff summary is nonpersistent and toolless but not restricted, and is
unchanged. A restricted turn's worker is launched in the launcher's
`restricted` mode.
It adds a network namespace that holds only loopback, so no host interface,
host TCP/UDP listener, resolver or abstract Unix socket is reachable. The host
root is not mounted. The worker sees only `/usr` and the system library and
binary directories, a fixed list of dynamic-linker and name-service files from
`/etc`, the read-only brain, the installed runtime it runs, a fresh tmpfs
`/tmp`, scratch and runtime state. The installed runtime is the executable for
Claude, and for pi the Bun binary, each `node_modules` on the entry's path and
the linked workspace packages in them. The launcher refuses a read path that is
the host root, `/home`, `/etc`, `/run`, `/var`, `/tmp` or an ancestor of the
brain. No host home, stored login or `/run` socket is visible.

The worker's only route out is the server-owned inference relay
(`export function startInferenceRelay(`, `packages/host-runtime/src/server/inference-relay.ts`).
It is a Unix socket in a private `0700` directory, bind-mounted read-only at
`/run/brain-inference`. It forwards only `POST` to the provider's inference
routes, such as `/v1/messages` and `/v1/messages/count_tokens` for Anthropic,
to the upstream the profile selects. It removes every inbound credential,
cookie, host and forwarding header, sets the server-held credential, and
refuses redirects and bodies over 32 MiB. The worker holds the placeholder
`brain-inference-relay-placeholder` where its credential would be.

- **Claude** reaches the relay through the CLI's `ANTHROPIC_UNIX_SOCKET`, with
  `ANTHROPIC_BASE_URL=http://localhost`. Flag settings pin both. The environment
  is `PATH`, `LANG`, the pinned route and placeholder, and the non-essential-traffic
  and auto-update switches. Runtime state is an empty tmpfs directory: no stored
  login, settings, account file or transcript enters or leaves it. The turn sets
  `settingSources: []` and `strictMcpConfig: true`. Tool membership stays the
  enforced roster, so an out-of-roster call escalates rather than disappears. A subscription turn needs `CLAUDE_CODE_OAUTH_TOKEN`; a stored
  `claude login` is never copied into the envelope, so such a turn refuses.
- **pi** runs its SDK in process, so its trusted worker entry binds a loopback
  port before pi initializes and forwards it to the relay socket. pi's provider
  points at that port with the placeholder key. No `auth.json`, `models.json` or
  settings file is copied in. The resource loader loads no extension, skill,
  prompt template, theme, context file, `SYSTEM.md` or project setting; the
  inline permission gate remains. The relay supports the `anthropic-messages`,
  `openai-completions` and `openai-responses` provider APIs with an API key from
  `auth.json`, the server environment or a `models.json` override. OAuth logins,
  command-sourced keys and other provider APIs refuse.

Before an autonomous turn, the per-turn probe launches this restricted mode
and checks that only loopback exists and the relay mount is present. A host that
cannot create the network namespace refuses before any worker or inference.

The brain's `.git` is masked in restricted mode: a directory becomes an empty
read-only tmpfs, a gitlink file cannot be opened, and a `.git` symlink refuses
the turn. That hides git's fsmonitor socket, hooks and configuration.

One residual is accepted under the maintainer's ruling 1A on #676: any other
Unix socket file inside the read envelope stays reachable, because a read-only
mount does not prevent `connect()`. The envelope contains only the brain,
system directories and installed packages, so this needs a host process that
listens inside one of them. Hostile content cannot create such a listener. Keep
host daemons' sockets out of the brain directory on a hosted install.

## Output-staging allowance

Strict, restricted and maintenance configuration consumers use immutable startup
inputs. Strict persistent areas and maintenance results use private copy-on-write outputs,
validated against the authoritative brain before publication. Each consumer
reserves a separate **256 MiB** allowance in the same admission ledger as runtime
state and turn temp. Newly created or copied-up output bytes, Git adapter data,
and writable filesystem overhead occupy that bounded tmpfs. Turn temp is separate.
Complete immutable input bytes retain their existing 4 GiB logical copy bound
in a private snapshot in host temporary storage under `/tmp`, outside the
output allowance. A trusted cleanup
keeper removes that snapshot even after abrupt server exit.

| Host setting | Default | Meaning |
| --- | --- | --- |
| `BRAIN_UI_OUTPUT_STAGING_BYTES` | `268435456` (256 MiB) | The private writable output capacity for one consumer; immutable input bytes are separate. |
| `BRAIN_UI_OUTPUT_STAGING_BUDGET_BYTES` | allowance × `MAX_CONCURRENT_SESSIONS` (768 MiB at defaults) | Aggregate admitted output-staging capacity. |

Both values must be positive multiples of 4096, with the budget at least one
allowance; invalid values refuse server startup. A consumer unable to reserve
its whole allowance refuses immediately with `worker_state_busy` and Retry.
Complete starting inputs must fit their own 4 GiB logical copy bound and the
host's free snapshot storage before repository code runs. A named
`worker_state_exceeded` refusal reports input capacity separately from output
staging; boot and status remain available without host execution fallback.
New output writes that fill the upper filesystem fail with `ENOSPC` (`No space
left on device`). Copying up a modified existing file consumes its full copied
bytes. Deleting a lower-only baseline file does not free writable capacity.
No host-backed output overflow fallback exists. The agent's limits note states
the same resolved output allowance.

Git packing preflights the raw object/ref sizing rule
`roundUpTo4096(3 * (sum(raw object bytes + 128 per object) + ref text bytes + 128 per ref) + 16 MiB)`.
Insufficient or unknown capacity produces the named `packing_headroom` skip
before Git maintenance starts. Hosted maintenance keeps its existing bounded
output stage; dedicated disk-backed packing is tracked separately in #4288.
Routine maintain uses the existing `--json` flag for its host-side result;
other commands retain their existing execution and publication behavior.

A failed or incomplete pack publishes **nothing under `.git`**. Newly created
temporary pack files are removed from the failed stage; outside a declared
private stage, new names are conservatively left alone because another Git
writer may own them. Historical garbage is
never removed. For routine `brain maintain`, the host selects Git output only
when the command exits zero and its complete JSON result contains a successful
Git step. The host explicitly requests machine output, preserving JSON callers
and reproducing the CLI formatter for explicit `--human` callers. The shipped
`brain maintain` cron argv therefore needs no flag change. Streaming launch
drains stdout independently of its caller into one fixed 1 MiB buffer. It waits
for EOF after process exit, allowing up to five seconds for that barrier; neither
exit-time scheduling nor an unread display stream decides publication. Oversized,
unreadable, malformed, incomplete, skipped or nonzero reports discard the whole
Git portion while other validated output publishes. Cron durably records the
host-owned `git_publication` event and `maintenance.git_publication` span
attribute. Discards carry a named reason; a missing/unusable report also marks
the maintenance Activity result as error and prints the named diagnostic, while
the command exit code stays unchanged. No report body or new enum value is put
in an existing parsed field.
Successful output uses the existing publisher; this guard adds no pack exchange,
transaction directory or writable-stage receipt. Pack/index/loose ordering and
crash safety of successful publication are separate follow-up work.
`brain maintain`'s git result and
`brain storage pack --json` report existing garbage count and bytes from
`git count-objects -v`. Cleanup of existing garbage requires a separate backed-up
owner operation. The CLI's standalone packing preflight uses the same conservative
need and skips when it cannot establish enough space, without reserving it.

The existing idle host-maintenance schedule also scrubs the journal object
store, never admission or finish. Its optional quarantine schema is created on
first scrub through an accounted FULL write, rather than by a boot migration.
Admission reserves eight additional pages plus their WAL allowance and checks
the actual allocation before commit. Table and permanent capacity guards commit
together, protecting connections that predate the schema; backups retain its
canonical definitions and all quarantine charges. A near-cap journal keeps its existing
writes usable and skips before listing or quarantine-directory work: `state: "skipped"`, existing
`reason: "quarantine_pending"`, and optional
`schemaSkipReason: "quarantine_schema_not_admitted"`. A later idle pass retries
when capacity is available; missing schema contributes zero quarantine bytes.
Each pass lists at most 32 new directory entries
and reads at most 4 KiB of directory records per pass through Linux `getdents64`
(the qualified Linux host libc), retaining only a fixed 4 KiB buffer and its
directory descriptor across passes. Bun 1.4.4 eagerly enumerates a whole
directory through `Dir.readSync`, so it cannot supply this I/O bound. A process
restart starts a fresh sweep. A full batch remains partial until the cursor reaches
its end. Up to 32 pending reservations are retried separately with a rotating
cursor, sharing the combined 64-entry/row work bound and leaving half
for new entries; missing old candidates cannot starve newly discovered files. Each
physical copy gets a separate destination name and durable byte charge. Under the journal writer lock it excludes hashes with
any object row, reference or reservation, verifies remaining bytes against the
SHA-256 filename, commits their quota charge, then moves verified orphans to
`<objects-root>/quarantine`. Quarantined bytes stay charged until an explicit
owner action removes them. Interrupted moves retain their charge and reconcile
on the next pass, retrying both directory fsyncs even when the move already
exists. Collection syncs each unlink before deleting its accounting row,
including retries after a prior unlink. Persisted reservation names are validated
before path use; nonregular entries stay in place without starving valid files.
Unresolved reservations report `quarantine_pending` with
pending counts and bytes rather than a clean pass. A quota-refused batch retries
its bounded candidates individually, so an oversized orphan cannot block small
siblings. Optional `capacityBlocked` counts candidates left for a future sweep; their
verified counts and bytes still appear in `unaccounted` / `unaccountedBytes`
for that pass. Individual stat/open/read errors stay local, retain the file,
and produce optional `readFailures` diagnostics (relative path, error class
and message), with `partial` / `quarantine_pending`; an I/O refusal is not
proof of corruption. Corrupt files stay in place and are reported separately.
Idle maintenance also retries interrupted-producer recovery and refreshes its
status, including directory sync barriers previously refused at startup. A
crash between content link and pending unlink is recovered by removing and
syncing the dead producer’s pending alias before validating the hash inode.
A busy journal records `journal_busy` without waiting for the turn to end.
Counts, bytes, skips and failure causes appear in the existing maintenance
Activity record as `journal_scrub` / `journal_scrub_failed` events under the
`journal-scrub` host-maintenance job. Its results cannot reset the scheduled
`maintain` job's failure streak. A scrub failure records its cause and still
allows independent idle observation and retention expiry to run. Quarantine
is inside the registered private journal root and ephemeral shutdown removes it
with that root.

A fixed trusted helper uses util-linux `unshare` and `mount` to create a
copy-on-write overlay with immutable input as its lower layer and upper/work
on the size-limited tmpfs. This is the separate private publication workspace,
not a writable mount over the brain's configuration execution path. The
launcher uses `nsenter --user --mount --preserve-credentials` to start
bubblewrap inside that completed helper namespace; bubblewrap still creates
the worker's own namespaces, fresh `/proc`, masks and private turn temp, and
drops its capabilities. No added host/container capabilities are needed.

The host needs kernel support for overlayfs in an unprivileged user namespace
with `userxattr`, util-linux `unshare`, `mount` and `nsenter`, and `python3`
for the isolated literal input-cleanup helper (`-I -S`, no brain imports).
The maintenance qualification performs a real private output write before
claiming availability. Missing tools or unsupported mounts produce the existing
host-requirement refusal; no live-input or host-execution fallback is selected.
Keep `setns`, namespace creation and mount calls allowed in the namespace
seccomp profile. Both the private output namespace and immutable input copy
are released after abrupt server exit.

## Running the server in a Docker container

Docker's defaults stop the worker at three separate launcher steps. Each needs
its own option, and the probe refuses at the first step that fails, quoting
bubblewrap. The measurements, the alternatives to a fresh `/proc` and why
each was rejected are in the
[container fresh-/proc decision](../decisions/container-fresh-proc.md).

| Launcher step | Refusal without the option | What the container needs |
| --- | --- | --- |
| util-linux namespace entry is installed | `nsenter` is missing or namespace entry fails | util-linux `nsenter` in the image and `setns` allowed in the namespace seccomp profile for bounded staging. |
| bubblewrap is installed | `bubblewrap is missing` | bubblewrap in the image. 0.9 is eligible. |
| Create the user and PID namespaces | `bwrap: No permissions to create new namespace…` | A seccomp profile that allows `clone`, `unshare`, `mount` and `umount2` without `CAP_SYS_ADMIN`. Docker's default profile allows them only with that capability. |
| Switch to the worker's root | `bwrap: pivot_root: Operation not permitted` | The same profile also allows `pivot_root`, which Docker's default profile never allows. |
| Mount the worker's fresh `/proc` | "the kernel refused the worker a fresh /proc because the parent /proc has masked or covered paths; in Docker, run the container with --security-opt systempaths=unconfined" | `--security-opt systempaths=unconfined`. Inside a user namespace the kernel mounts a new procfs only when the parent `/proc` has no covered paths, and Docker covers several by default. No other option fixes this step. |
| (AppArmor hosts) namespace setup | Docker's default profile denies mounts and the quota write used by maintenance's `--disable-userns`. | `--security-opt apparmor=unconfined`, or a derived profile that permits the worker's mounts, `pivot_root` and namespace-local quota setup at `/proc/sys/user/max_user_namespaces`. |

Derive the seccomp profile from Docker's default profile for your Docker
version, adding one rule:

```sh
jq '.syscalls += [{"names":["clone","mount","umount2","unshare","setns","pivot_root"],"action":"SCMP_ACT_ALLOW"}]' \
  default.json > worker-seccomp.json
docker run --user 1000:1000 \
  --security-opt seccomp=worker-seccomp.json \
  --security-opt systempaths=unconfined …
```

`--security-opt seccomp=unconfined` also passes, but it disables every
syscall filter rather than the listed namespace calls. Do not add `--cap-add SYS_ADMIN` or
`--privileged`: neither is needed once seccomp allows these calls, and adding
`SYS_ADMIN` did not fix the `/proc` step in any measured combination.

**What these options cost.** The seccomp rule lets processes in the container
create user namespaces and mount inside them. That is the kernel surface any
bare-metal host that allows unprivileged user namespaces already exposes, and
the boundary requires it. `systempaths=unconfined` costs more. It removes
Docker's covers over `/proc/kcore`, `/proc/keys`, `/proc/timer_list`,
`/proc/sched_debug`, `/proc/acpi`, `/proc/scsi`, `/sys/firmware` and others.
It also removes the read-only remounts of `/proc/sys`, `/proc/sysrq-trigger`,
`/proc/irq`, `/proc/bus` and `/proc/fs`. The worker gets its own procfs
either way, so its boundary does not change. What widens is what the server and anything else in the
container can reach. As container root, `/proc/sysrq-trigger` and `/proc/sys`
pass the write check once unmasked. A worker of a root-run server can no
longer write them (#1629), but the server itself and anything else running as
container root still can. **Run the server as a non-root user.** A non-root
container user could read only its own `/proc/keys` entries and could write
none of these files.

Qualify the container on the host that will run it, with the real probe.
Kernels and container runtimes differ in what they mount over `/proc`. The
report behind #1622 failed on one Docker host and passed with the same options
on a WSL2 host.

## Running the server as root

The worker runs as the server's kernel uid with no capabilities. For uid 0
that is not enough on its own: most host-global `/proc` files check only the
file mode, so a root worker could write sysctls such as `kernel.core_pattern`,
`/proc/acpi/wakeup` or `/proc/dynamic_debug/control` through its fresh procfs.
A root-run server's worker therefore gets its whole `/proc` read-only
(`--remount-ro /proc`). Its sysctl writes fail with `EROFS`, and no file under
its `/proc` passes a write check. Workers of any other uid keep a writable
`/proc`. They reach no host-global file through it, and nested user
namespaces, such as Chromium's sandbox, need `/proc/self/uid_map`. A root
worker cannot use them. Chromium refuses to run as root without
`--no-sandbox` either way.

Running the server as root still qualifies, but it is not recommended. The
worker keeps root's authority over everything it can reach without writing.
It can read root-only `/proc` files, such as `/proc/slabinfo` and
`/proc/timer_list`. Interactive and voice turns see the host root read-only
and share its network namespace. There the worker can also read every
root-owned file on that root, such as `/etc/shadow`, SSH host keys and
root's stored credentials. It can also connect to the Unix sockets a
root-owned daemon listens on, because connecting is not a write the read-only
mount refuses. Abstract Unix sockets have no file to check at all: the
worker reaches them through the shared network namespace, and their peers
see it as uid 0. The measurements are in
[the container fresh-/proc decision](../decisions/container-fresh-proc.md#what-systempathsunconfined-costs).

**The full worker boundary needs a non-root server.** The read-only `/proc`
above is a second layer, not a substitute: it stops a root worker's writes,
not its reads or its socket connections. Run the server as a dedicated
non-root user. The hosting template's
[container privilege model](https://github.com/schlessera/brain-hosting-template/blob/main/docs/decisions/container-privilege.md)
is one way to do it: a `brain` uid for the server and a separate `agent` uid.

A root-run server still boots and serves turns, but it says so (#1638). It
logs a warning once at boot, `/api/status` keeps it as
`runtime.workerHost.rootServer`
([contract](../integration-contract/http.md#root-server-warning-additive-1638)),
and the app shows a standing notice above the composer that links this
section. The warning names what a root-run worker keeps: it can read
root-owned files and connect to root-owned and abstract Unix sockets.

Native storage accepts the server's fixed UID/GID, including UID 0 under this
same warning (`validateNativeBrainManagerConfig`,
`packages/host-runtime/src/server/native-brain-manager.ts`). This does not give
the worker capabilities or remove its masks, filesystem filter or read-only
root `/proc`. The host still has to qualify for user namespaces. Since Linux
5.12, mapping a child namespace to parent UID 0 requires `CAP_SETFCAP` at the
namespace setup boundary; see the
[Linux user-namespace mapping rules](https://man7.org/linux/man-pages/man7/user_namespaces.7.html).
An unqualified root context remains a named worker-host refusal.

## Resource limits

Every agent worker runs under resource limits (#1660), so one runaway turn
cannot exhaust the host. The defaults are far above what normal work uses.
The design is in the
[governed-workers decision](../decisions/governed-writable-workers.md#resource-limits-g1).

**rlimits, always.** `prlimit` from util-linux is the first program inside the
worker's namespaces. It sets each limit, soft and hard, and then execs the
worker command. No agent process can raise a hard limit, because that needs
`CAP_SYS_RESOURCE` in the initial namespace. A host without `prlimit` refuses
agent turns with the named requirement, the same way it refuses a missing
bubblewrap.

| Limit | rlimit | Default | What a step that hits it sees |
| --- | --- | --- | --- |
| `processes` | `RLIMIT_NPROC` | 4096 tasks, threads included | `fork: Resource temporarily unavailable` (`EAGAIN`) |
| `data` | `RLIMIT_DATA` | half the server's memory, per process (below) | `Out of memory` / `Cannot allocate memory` |
| `file_size` | `RLIMIT_FSIZE` | 16 GiB per file | SIGXFSZ terminates the writer (`File size limit exceeded` when the shell reports it); `File too large` (`EFBIG`) if the runtime handles or ignores the signal |
| `open_files` | `RLIMIT_NOFILE` | 65536 per process | `Too many open files` |

`RLIMIT_NPROC` is set inside the user namespace on purpose. The kernel counts
it per user and namespace. Set outside, it would count every process of the
server's uid and refuse the namespace itself. Set inside, it counts only the
worker's own tasks, so two workers do not share one budget. The kernel never
applies `RLIMIT_NPROC` to uid 0, so a root-run server's workers are bounded
only by a cgroup `pids.max`, and the status reports `processes` as absent with
that reason ([running as root](#running-the-server-as-root)).

"The server's memory" is physical memory, or less when a cgroup above the
server caps it: a systemd `MemoryMax=`, or a container started with
`--memory`. The memory defaults are half of it. On a small host they keep at
least 1 GiB, but never more than three quarters of it, so the server always
keeps headroom.

The per-process memory bound is `RLIMIT_DATA` rather than the address-space
limit `RLIMIT_AS`. Chromium reserves more than a terabyte of address space at
start. Measured on 2026-10-12 in the worker's namespaces, Chromium 152 crashed
under `RLIMIT_AS` at 8, 16 and 32 GiB, hung at 64 GiB, and started only from
1 TiB, where the limit bounds nothing. `RLIMIT_DATA` counts private writable
memory, not reservations. Chromium, Bun and Claude Code all started under
1 GiB, and an allocation past the limit failed inside the allocating process.

Any rlimit is lowered to the server's own hard limit when that is lower: an
unprivileged process cannot raise it.

**A cgroup per worker, when the host delegates one.** When the server runs
alone in a cgroup v2 subtree it can write, it creates one child cgroup per
worker. That is the case for a systemd service with `Delegate=yes`, or a
`systemd-run --user --scope -p Delegate=yes` scope.

| Limit | cgroup file | Default |
| --- | --- | --- |
| `memory` | `memory.max`, with `memory.swap.max` 0 | half the server's memory, for the whole worker |
| `pids` | `pids.max` | 4096 tasks for the whole worker |
| `cpu` | `cpu.max` | all CPUs but one |

The server moves itself into a `brain-server` leaf of its cgroup and creates
the workers under `brain-workers/`. This is the layout systemd expects of a
delegated unit. The trusted bootstrap joins the worker's cgroup before it
execs anything, so no worker process runs outside it. The worker sees `/sys`
read-only and cannot leave its cgroup or change its limits. A worker can mount
cgroup2 afresh from a nested user and cgroup namespace, but there its own
cgroup is the namespace root. The cgroup2 mount option `nsdelegate`, which
systemd sets by default, keeps a namespace root's limits out of reach from
inside it. A host whose cgroup2 lacks `nsdelegate` gets no per-worker cgroup,
and the status says why. A worker's cgroup has `cgroup.max.descendants` 0, so
a worker cannot leave child cgroups behind it either.

Swap is off inside a worker's cgroup, because a worker swapping past its limit
would fill the host's swap instead of stopping. A memory overrun kills the
largest process, usually the runaway command, and the agent keeps running.

The server takes over its cgroup only when it is the only process in it, as
a systemd unit's command is when the unit starts. A cgroup holding anything
else, even a process the server started, is never restructured. A terminal's
desktop scope is one example. Docker mounts the cgroup filesystem read-only, so
a container gets the rlimits only. If a worker's cgroup cannot be created
later, that launch is refused, and from then on the cgroup limits are reported
absent. The cgroup limits a host cannot apply are stated as absent, with the
reason, never silently assumed.

**Configuration.** `BRAIN_UI_WORKER_LIMITS` overrides single limits as
comma-separated `name=value` pairs, for example
`BRAIN_UI_WORKER_LIMITS=memory=8GiB,pids=2048,cpu=2`. Sizes take `KiB`, `MiB`,
`GiB` or `TiB`. `unlimited` turns one limit off, and `cgroup=off` skips the
per-worker cgroup. A malformed entry refuses agent turns with the entry named,
and the status lists every limit as absent for that reason: a limit the
operator asked for is never dropped silently.

**Where the limits are stated.** `GET /api/status` reports
`runtime.workerHost.limits`, with each limit enforced (with its value) or
absent (with why)
([contract](../integration-contract/http.md#worker-resource-limits-additive-1660)).
The boot log says the same once and warns for each limit the host cannot
enforce. The agent reads the same values before it starts, in the "Limits in
this turn" list of its sandbox note: each limit, how hitting it looks, and
those this host cannot enforce.

**When a worker hits one.** With a cgroup, each new hit is recorded in the
run's Activity as a `worker_resource_limit` event, and as a `resource_limit`
governance event kept with the session (#1651), next to the tool step that
caused it, naming the limit, its value and the kernel's count: the times the
worker reached its own `memory.max` (an OOM kill by the host or an ancestor
cgroup is not counted), refused a fork at `pids.max`, or was throttled at
`cpu.max`. A worker killed (exit 137) within a second of its own memory limit
firing and an OOM kill counts as ended by that limit. A command the limit
killed earlier, which the worker survived, does not. A limit that
ends the worker itself fails the turn with `failure.errorClass =
worker_resource_limit` and the limit named. An rlimit fails the step inside the
worker with the error in the table above and leaves no record the server can
read, so the server cannot attribute it. The agent's note names those errors
so the agent can recognise them.

**Measured headroom.** `tests/worker-limits-workloads.test.ts` runs the four
first-party workloads through the real launcher under the host's defaults,
behind an offline network namespace with loopback fixture inference. It
records each one's peak resident memory in `tmp/worker-limit-workloads.json`.
On 2026-10-12, on the Linux x86_64 row below and in its Docker container, the
peaks were:

| Workload | Peak resident memory (largest process) |
| --- | --- |
| A Claude Code turn with one shell tool | 232 MiB |
| A pi turn with one shell tool | 207–219 MiB |
| `brain index` of the fixture corpus | 114 MiB |
| A Chromium render through `brain render` | 189–203 MiB |

All four also passed with `data=1GiB,processes=256,open_files=1024`, far below
the defaults. `packages/host-runtime/tests/worker-limits.test.ts` proves the bounds.
A fixture that forks without bound stops at `RLIMIT_NPROC` while the host still
starts processes. An allocation past `RLIMIT_DATA` fails inside the worker.
Inside a delegated scope, `pids.max` stops a fork bomb, `memory.max`
OOM-kills inside the worker only, `cpu.max` throttles, and all three are
reported. A worker's own cgroup2 mount cannot raise its limits. The cgroup half
runs only where a systemd user manager can delegate a scope, and says so when
it cannot.

## Measured host-component matrix

These rows qualify the launcher/probe component. Where a row says so, the
integrated two-adapter proof (#1039) and the autonomous containment proof (#676)
have also passed on that tuple; both drive the installed adapters with loopback
fixture inference. Each automatic proof retains its exact tuple in
`tmp/worker-host-probe.json`, `tmp/policy-boundary-probe.json` or
`tmp/autonomous-containment-probe.json` and the unit-job logs/artifacts. Changing a tuple still requires the actual
per-turn capability check; an OS name alone never admits a turn.

| Host / architecture | Kernel / Bun / bubblewrap | Installed adapters and runtimes | Brain / scratch backing filesystems | Required capabilities and proof |
| --- | --- | --- | --- | --- |
| Linux x86_64, measured 2026-10-10 | `7.2.5-3-omarchy` / `1.4.2` / `0.12.0` | Claude adapter `0.40.0`, Agent SDK `0.3.293`, native Claude Code `2.1.293`; pi adapter `0.40.0`, coding-agent `0.99.2` | Brain Btrfs (`0x9123683e`); isolated scratch tmpfs (`0x01021994`) | Runnable bubblewrap; permitted unprivileged user/mount/PID/IPC/UTS namespaces; fresh proc/dev; `mkfifo`; Linux proc descriptor metadata and Bun execve. Actual probe, hardlink/scratch-alias bytes and membership checks, scratch readback, stdio/descriptor refusals, and active-gate turn regressions passed. The integrated proof `tests/policy-write-boundary.test.ts` (all 14 tests, both adapters) passed on this tuple on 2026-10-10. |
| Ubuntu 24.04 CI x86_64, measured 2026-10-10 | `6.17.0-1022-azure` / `1.4.2` / `0.9.0` | Claude adapter `0.40.0`, Agent SDK `0.3.293`, native Claude Code `2.1.293`; pi adapter `0.40.0`, coding-agent `0.99.2` | Brain ext4 (`0xef53`, confirmed with findmnt); isolated scratch tmpfs (`0x01021994`) | Same capabilities as the Linux row above. All seven real launcher/probe tests and all six refusal/authority gate tests passed in [the automatic unit job](https://github.com/schlessera/brain-kit/actions/runs/38014138934/job/114100926349). The exact tuple is retained in its logs/artifact; this component receipt is distinct from the full PR verdict. The integrated proof `tests/policy-write-boundary.test.ts` (all 14 tests, both adapters) passed on this tuple in [its automatic unit job](https://github.com/schlessera/brain-kit/actions/runs/38053535597/job/114217419653) on 2026-10-10; `tmp/policy-boundary-probe.json` in that job's artifact records the tuple. |
| Docker 29.7.2 container, Ubuntu 24.04 image, on Linux x86_64, measured 2026-10-11 | `7.2.5-3-omarchy` / `1.4.2` / `0.9.0` | Claude adapter `0.41.0`, Agent SDK `0.3.293`, native Claude Code `2.1.292`; pi adapter `0.41.0`, coding-agent `0.99.2` | Launcher tests: brain Btrfs bind mount (`0x9123683e`). Integrated proof: brain on the container's overlayfs (`0x794c7630`). Scratch tmpfs (`0x01021994`) | Same capabilities as the Linux row, with the [container options above](#running-the-server-in-a-docker-container): the derived seccomp profile and `systempaths=unconfined`, run as a non-root user, no added capabilities, on a host without AppArmor. The actual probe passed in both modes. The component proof passed (84 tests across the five files), as did `tests/policy-write-boundary.test.ts` (all 14 tests, both adapters) and `tests/autonomous-containment.test.ts` (all 4) with `packages/host-runtime/tests/inference-relay.test.ts`. Without `systempaths=unconfined` the probe refused at the `/proc` step. With Docker's default seccomp profile it refused at namespace creation, or at `pivot_root` with `SYS_ADMIN` added. |
| Native macOS / Windows | No qualified tuple | No qualified runtime pair | No qualified backing filesystems | Refused before writer initialization: required Linux namespaces unavailable. |

No new WSL2 tuple has passed this implementation's checks. WSL2 may qualify
only through the same actual launcher/probe and integrated adapter proof; the
investigation's historical WSL2 measurement is not a supported row.

The browser client's operating system is independent of this backend-host rule.

## Reproducing the component proof

After the frozen dependency install, run:

```sh
bun run test packages/host-runtime/tests/worker-launcher.test.ts \
  packages/host-runtime/tests/worker-sandbox.test.ts \
  packages/core/tests/cli-read-only.test.ts \
  packages/ui-server/tests/worker-host-gate.test.ts \
  packages/ui-server/tests/run-session.test.ts \
  packages/ui-server/tests/autonomous-turn.test.ts \
  packages/ui-server/tests/ws-handoff.test.ts
```

For the integrated two-adapter proof, run `bun run test tests/policy-write-boundary.test.ts`.
It needs bubblewrap, unprivileged namespaces and `python3`, and makes no request
beyond the loopback fixture inside its own network namespace.

For the autonomous containment proof, run `bun run test tests/autonomous-containment.test.ts
packages/host-runtime/tests/inference-relay.test.ts`. It also needs `/usr/bin/python3`,
which the attack runs inside the restricted envelope. Listeners outside the
worker and the server count every connection and datagram, and the fixture
upstream records the credential the relay injected.

The component fixture programs perform only filesystem/stdio operations and make no
network or provider requests. The probe's clear environment and exec boundary
do not propagate a JavaScript test preload into arbitrary future worker code;
the tests prove the named component operations, not runtime or egress containment.
The test harness keeps workspace output ownership with the existing ancestor
instead of transferring its writable lock descriptor into the worker bootstrap.

## Governed and strict hosted turns (0.42.0)

Interactive and voice turns default to `governed`: ordinary brain files are
writable inside the isolated worker. Policy, Git config/hooks, startup code,
installed dependencies and permission configuration remain protected. Existing
protected names are read-only, with self-bound ancestors; `.env*` is masked.
Unsafe linked or mounted protected paths select `strict`, with the cause in the
agent's note. Autonomous turns keep their restricted envelope.

`createApp({ workerProfile: "strict" })` opts ordinary hosted turns into strict.
Strict and restricted workers execute configuration from complete immutable
startup views, including imported helpers and absent names. Strict persistent
writes use `/tmp/brain-worker-areas/scratch` and
`/tmp/brain-worker-areas/workspaces`; link their canonical brain destinations.
Strict persistent writes are staged privately and validated after worker exit.
Maintenance writes use a separate server-validated output workspace. New
directory permissions are finalized after child publication. Finalization checks
the held and visible directory identity and temporary mode (using kernel
dentry paths if a peer removes ancestor search access), preserves a newer
peer mode, and processes every pending directory even if one final chmod fails;
the check and chmod are separate syscalls. The inaccessible-ancestor check
relies on workers having a separate mount namespace from the host. Worker-controlled unreadable private
copies are cleaned without following links, and cleanup failure cannot retain
the writer gate or staging reservation. Curated
writes retain their authoritative route. A governed turn triggers an incremental
index refresh after its workers exit, serialized on the server lock.

`runtime.workerHost.governed` states the selected default, resolved protected
paths, configuration view and shared-uid protection. Per-turn capabilities name
the actual mounts, fallback cause and limits. Both governed and strict notes
state that the worker shares the server's uid and server-state protection is
mask-only. A read-only brain does not prevent reads of other host paths
available to that uid. The separate-uid broker in
[#1677](https://github.com/schlessera/brain-kit/issues/1677) is not implemented
yet. Maintenance credentials and egress retain the interim limits stated in
the capabilities note. The journal keeps observed canonical
brain/workspace versions, not every write between observations; external
persisted Claude auto-memory remains outside that review/revert coverage.
Native read observations survive ordinary turns on the running backend but
not a host restart. Those remaining scopes do not change the shipped profiles.
Governed peers may see one another's configuration immediately; snapshot
consumers retain their startup inputs until the next launch. See the
[governed-worker decision](../decisions/governed-writable-workers.md).

### Secrets and provider keys in turn workers (#1666)

**The brain's `.env*` files.** Bun loads `.env`, `.env.local`,
`.env.<NODE_ENV>` and `.env.<NODE_ENV>.local` from its working directory into
every process it starts, and a `brain` command in a turn runs with the brain as
its working directory. No first-party code reads `.env` any other way. The
launcher binds `/dev/null` over every present `.env*` name at the brain root,
and over the file an `.env*` link leads to, after every other mount, so no
later bind can restore it (`maintenanceEnvMasks`,
`packages/host-runtime/src/server/maintenance-env-masks.ts`). The worker cannot
open them: a read fails with `EACCES`, so Bun loads nothing and `cat .env`
prints nothing. A new `.env*` name is a protected tier A path, so a turn
cannot create one in the brain either.

**Provider keys in the environment.** A governed or strict turn worker gets
none of the provider credentials in the subprocess descriptor
(`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
`OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `TYPESAFE_API_KEY`).
The exceptions are the credentials its backend declares for its own inference
and the names an operator admits through `BRAIN_UI_SUBPROCESS_ENV_EXTRA`. Names
outside the descriptor never reached a worker. The launcher applies this last,
for every governed and strict worker, so a backend cannot hand over a key by
leaving it in the environment. The worker learns which keys it lacks from
`BRAIN_WITHHELD_KEYS`, which holds names and never values: every descriptor
credential the server has, or the launch carried, that the worker does not
keep.

| Turn | Keeps |
| --- | --- |
| Claude through the host inference relay | Only placeholders under the Claude CLI's own variables |
| pi through the relay | Nothing |
| Restricted (autonomous) | Unchanged: its envelope's minimum environment |
| Maintenance workers | No relayed key (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and keys listed in `BRAIN_UI_CLI_PROVIDER_ORIGINS`) and no `.env*`; the CLI reaches those providers through the [metered relay](#metered-provider-relay-1673). Keys the relay does not carry for them stay: `TYPESAFE_API_KEY`, which their sync judge and propagation review send to TypeSafe directly (only turn workers relay it, #3792), and `CLAUDE_CODE_OAUTH_TOKEN` for a `brain sync` agent runner |

**Which commands need a key.** The audit of the first-party commands an agent
runs in its worker:

| Command | Key it reads (default variable) | In a worker that lacks it |
| --- | --- | --- |
| `brain search` (hybrid or vector), and `brain_search` from the brain's own `brain mcp` server | The embeddings provider's `apiKeyEnv` (`GEMINI_API_KEY`) for the query embedding | Keyword results. The warning names the provider, with `degraded_to=keyword_search` (`none` for `--mode vector`) |
| `brain search` with an enabled `jev` reranker or `--rerank jev` | The reranker's `apiKeyEnv` (`TYPESAFE_API_KEY`) | Lifecycle order, `degraded_to=lifecycle_order`, on a host without the relay; reranked through it otherwise (#3792) |
| `brain index --embeddings` | The embeddings key | A keyword index, `degraded_to=keyword_index` on stderr |
| `brain process` | The completions provider's `apiKeyEnv` (`GEMINI_API_KEY` for `gemini-flash`, `ANTHROPIC_API_KEY` for `anthropic-haiku`) | Refused, naming the provider |
| `brain image` | `OPENAI_API_KEY`, `GEMINI_API_KEY` | Refused, naming each withheld provider (the pinned one with `--provider` or `--model`) |
| `brain video watch` | The completions provider's key (`GEMINI_API_KEY` for the built-in Gemini model) | Refused, naming the provider: the built-in providers' own missing-key errors carry the notice when the key was withheld |
| `brain context`, `brain eval`, `brain doctor`, keyword `brain index` | The embeddings or completions key, when configured | The same degraded behaviour a keyless brain has, without a notice |

The server's own `brain_search` and `brain_add` tools are not on this list:
they run in a maintenance worker, not the turn's.

**The record.** A command that needs a withheld key prints a sentence that ends
in a fixed token, for example
`[provider_unavailable provider=gemini capability=embeddings key=GEMINI_API_KEY degraded_to=keyword_search]`
(`providerUnavailableNotice`,
`packages/common/src/provider-unavailable.ts`). The turn recorder reads
each tool result for the token and writes one `provider_unavailable`
governance event per distinct token, with the call's command, at most 20 per
turn (`providerUnavailablePayloads`,
`packages/ui-server/src/governance/provider-unavailable.ts`). As with the
roadblock classifier, the source is the tool output the host already relays:
output that hides it (`2>/dev/null`) leaves no record, and text the agent
prints or fetches can produce one. The record is a diagnostic and grants
nothing. A key that was never set is not withheld, so a keyless brain outside a
worker keeps its ordinary messages. The token's grammar is part of the
[CLI contract](../integration-contract/cli.md#withheld-provider-keys-additive-0440-1666).

**What #1673 changes.** On a turn with a turn proxy, the commands above that
use a Gemini, Anthropic or OpenAI image provider work again, through the
[metered relay](#metered-provider-relay-1673), with no key in the worker. The
same holds for `brain video watch` since #2738, and for the `jev` reranker
since #3792: a relayed turn's `brain search` and `brain_search` are reranked
instead of reporting `provider_unavailable`.
A relayed Claude API-key turn holds the inference placeholder under
`ANTHROPIC_API_KEY`; the launcher names that key in `BRAIN_WITHHELD_KEYS`, and
the CLI's `anthropic-haiku` reaches the host's key through the relay instead of
sending the placeholder.

### Metered provider relay (#1673)

**What it is.** A host-owned Unix socket for the `brain` CLI's own paid
providers. A governed or strict turn that runs on the turn egress proxy gets
one, linked beside the proxy at `/run/brain-egress/providers.sock`. A
credentialed maintenance run gets its
own at `/run/brain-providers/relay.sock`. The launcher names it in
`BRAIN_PROVIDER_RELAY_SOCKET`. A built-in provider whose key is withheld sends
its native request there (the routes are in the
[CLI contract](../integration-contract/cli.md#provider-relay-additive-0440-1673)):
Gemini embeddings and completions, the Gemini Files lifecycle a local video
needs (#2738), Anthropic completions, OpenAI and Gemini images, and the `jev`
reranker's one request (#3792). A maintenance run keeps its JeV key and does
not relay it.

**Video files (#2738).** A relayed `brain video watch` uploads, polls, uses and
deletes its file through the relay. The relay keeps the upload URL the provider
issued on the host and gives the worker a token URL instead; it accepts a
provider URL only on the authorized origin's `/upload/` path. It polls,
deletes or names in a generation only the Files handles its own uploads
created, so a worker cannot reach another file on the host's account, and it
has no other `GET` or `DELETE` route. The upload start and the bytes wait on the
budget like any other request; polling and deletion do not, so cleanup always
runs. Each step is its own attempt row (operation `files`), priced at zero
because the Files API is free; the video's tokens are charged on the
generation. Files a turn leaves behind, after a cancel or a killed worker, are
deleted with the host's key when the turn's relay stops.

**Who may receive a key.** The relay sends `GEMINI_API_KEY` only to
`https://generativelanguage.googleapis.com`, `ANTHROPIC_API_KEY` only to
`https://api.anthropic.com`, `OPENAI_API_KEY` only to
`https://api.openai.com` and `TYPESAFE_API_KEY` only to
`https://api.typesafe.ai`, in the header that provider expects. A custom
endpoint (`GOOGLE_GEMINI_BASE_URL`, `GEMINI_BASE_URL`, `OPENAI_BASE_URL`) or a
custom `apiKeyEnv` is refused, before any contact, unless the operator lists
that key and exact origin in `BRAIN_UI_CLI_PROVIDER_ORIGINS`:
`BRAIN_UI_CLI_PROVIDER_ORIGINS="GEMINI_API_KEY=https://gateway.ithaca.invalid;ITHACA_KEY=https://api.anthropic.com"`.
Origins are exact `https` origins, or `http` for a loopback host. The relay
strips every credential the worker sent, takes the key from the server's own
environment, never follows a redirect and never forwards a query string. A
maintenance run gets only the keys its own audience held: a cron job, which
never had `ANTHROPIC_API_KEY`, cannot reach it through the relay either. A key
kept only in the brain's `.env` is not available to it. The launcher names a
listed custom key in `BRAIN_WITHHELD_KEYS` from a list of names the server
writes beside the socket, so the CLI's custom `apiKeyEnv` uses the relay too.

**Limits.** A relay refuses streamed requests (their usage arrives in events
it does not read), serves at most 8 requests at once, holds at most 64 MiB of
request bodies across them, and needs each body within two minutes; a busy
relay answers `503`. It replaces any copy of the key in a response, header or
body, with `[redacted]`, so a gateway that echoes its credential cannot hand it
to the worker. A hosted `brain sync` gets no relay: its local phase is
credential-free, as before.

**Metering.** Each upstream attempt is one row, written as unknown spend just
before the request leaves and completed with the provider's reported units,
read from the raw response before any SDK drops them. An attempt a crash
interrupts therefore stays disclosed. When a turn ends, its relay waits for
in-flight attempts to report before the turn's accounting closes. Gemini embeddings
are priced at Google's published list price per modality; completions use
the same Activity price table as the agent's own inference; image units and
JeV reranking (operation `reranking`, #3792) stay unpriced. Reported tokens without a price count toward the unpriced-token
stops; a request whose provider reported no usage is unknown spend and never
blocks by itself. A turn's requests count toward its turn, conversation and
UTC-day budgets and appear in its budget receipt, whose coverage now names
the relayed providers. A maintenance run started from a turn's tool is
charged to that turn; any other (a search from the UI, a cron job, a module
action) counts toward its UTC day only. Once a scope is blocked, each further
request is refused with `budget_exceeded` before anything is sent; the check
runs on arrival and again just before dispatch. Nothing is reserved in advance, so requests already in flight when a scope becomes
blocked complete and are counted: a busy turn can end slightly above its
stop.

**Egress.** A turn's relayed request is turn egress (G5): it passes the turn's
deny and allowlist rules and byte ceiling, and appears as an
`egress_connection` with the provider's host and path, tagged `provider: true`. An `allowlist` policy
therefore has to allow the provider's host for the CLI to reach it. Since
#3246, a relayed request neither taints the session nor is narrowed by its
taint. Reranking and WebFetch therefore work in either order, and content can
still reach an approved provider after untrusted input. The worker's own
connections to the provider's host stay narrowed, in that turn and in later
ones: the tag keeps the relay's request from making the host a contacted one
([G6](../decisions/governed-writable-workers.md#untrusted-input-g6)).

**Every governed and strict turn has the relay.** The server boots only on
managed native storage (#1793), and a turn whose startup view the native
manager did not acquire there is refused at admission instead of running
without the relay (#3314). No supported host runs turns or credentialed
maintenance with the provider keys in the worker.

### Worker startup status

The live launcher reads bubblewrap's `--json-status-fd` through a dedicated,
unlinked pipe. Before releasing its start gate, it checks that the reported
child descends from this launch and runs in a different PID namespace.
Runtime-state and turn-temp mounts are verified and initial state is populated
while that gate is closed. The trusted bootstrap still rejects unexpected
inherited descriptors; a fixed host shell opens only the status and gate
channels afterwards. bubblewrap keeps the status channel out of the sandbox.
The gate channel reaches only the trusted absolute `/bin/sh` that runs first
inside it: that shell reads one line, requires exactly `go`, closes the gate
descriptor and only then becomes the payload, so the payload holds neither
channel and its stdin is untouched. End-of-file, a partial line or any other
line ends the sandbox unstarted. So a server that dies before release, which
closes the gate's only writer, never starts the payload. bubblewrap's own
`--block-fd` is not used, because it starts the payload on end-of-file.

Setup refusal ends the unstarted worker. As a second guard, a refused gate
stays open until bubblewrap and every process it gated are confirmed dead. The
refusal stops bubblewrap and kills its children and the verified sandbox
process itself. A gate whose processes never die stays open.

This startup qualification does not provide a separate worker UID or the
external descriptor broker. The separate-UID implementation remains tracked
in [#1677](https://github.com/schlessera/brain-kit/issues/1677).


## Egress transport qualification

The first-party internal transport offers HTTP forwarding and opaque CONNECT
through a private Unix socket. An explicitly selected governed or strict worker
has a private network namespace and a trusted loopback forwarder. Its existing
host masks, private sized temp, protected brain paths and dropped capabilities
remain in force. The host transport checks destination rules before opening an
upstream, charges a conservative HTTP wire bound (target, headers, bodies and framing)
and exact opaque CONNECT stream bytes against one turn counter, and
requires explicit host approval for outward destinations and cleartext writes.
Records contain host, port, method, cleartext path where observable, payload
bytes, accounting coverage, elapsed time and outcome; they omit headers, bodies
and query strings. HTTP accounting includes conservative framing allowances,
so it is an enforced upper bound rather than an exact network-byte measurement.
A CONNECT record never invents a cleartext path or method inside TLS.

Offline qualification on 2026-10-16 used Bun 1.4.2 and real bubblewrap workers
in both profiles. All upstreams were fixture loopback listeners. The same
controls preserve zero effective capabilities and refuse direct TCP access
and a host home-directory Unix socket.

| Measured path | Result |
| --- | --- |
| Bun fetch with explicit HTTP proxy | Fixture response through the Unix transport |
| Bun fetch with proxy environment only | Fixture response; this installed Bun honors HTTP_PROXY |
| curl over HTTP | Fixture response and cleartext path and conservative wire accounting |
| curl over HTTPS with a fixture CA | Verified TLS through CONNECT; only opaque bytes recorded |
| Destination omitted from allowlist | Refused before upstream contact |
| Byte budget exhausted across requests | Refused with max_bytes_per_turn |
| Turn cancelled during outward approval | Pending connection closed and private proxy storage removed |

These controls qualify the transport primitive, not default backend activation
or credential-free ordinary inference. The remaining inference, authentication,
Git/SSH, Chromium and complete socket-inventory qualification belongs to #1665.
Ordinary backend defaults and their existing unrecorded-egress disclosure remain
unchanged. In particular, this transport does not replace native account login
with a setup token or grant a network connection from a tool-classification
observation alone.

### First-party path measurement (#1665)

`tests/egress-first-party-paths.test.ts` runs each first-party path in a real
governed worker on its private network namespace, with the turn proxy as its
only way out. The whole fixture runs in its own network namespace with a
fixture `/etc/hosts` and `/run`, so the fictional origin host and every
upstream are loopback fixtures; nothing public is reachable. A path passes
when its worker succeeds and the proxy records a completed opaque CONNECT to
the fixture origin. The run writes `tmp/egress-first-party-paths.json`.

Measured 2026-10-22 on Linux x86_64 (WSL2 kernel 6.18), Bun 1.4.2,
bubblewrap 0.9.0, Git 2.51.0, OpenSSH 9.6p1, curl 8.5.0 and Google Chrome 140.
This is a measurement of the paths, not a qualified host tuple.

| Path | Result |
| --- | --- |
| Claude inference | Runs through the host inference relay, not the generic proxy, on the same turn counter and record (`inference: true`). Every governed and strict server turn composes it for subscription and API-key profiles alike; the worker holds a placeholder and the relay adds the host login or the profile's key. The real native CLI qualifies both offline (`packages/ui-backend-claude/tests/native-route-qualification.test.ts`). |
| Pi inference through the relay | Passes (2026-10-23): a real governed worker's pi session reaches inference only through the host relay over the turn proxy's socket, and each request is recorded with `inference: true`. Covered: API keys, the Codex login (with a host-side refresh) and the Anthropic login. Credentials that run a command, and provider and credential types outside the relay's matrix, are refused (`packages/ui-backend-pi/tests/host-relay.test.ts`). |
| `git` over HTTPS | Passes: clone through CONNECT, opaque bytes recorded. |
| `git` over SSH | Passes: clone through the first-party CONNECT helper, which the worker bootstrap sets as Git's `ProxyCommand` unless the caller already chose `GIT_SSH_COMMAND`. OpenSSH reads `~/.ssh` from the passwd home, which the worker masks, so keys and host keys must be supplied explicitly. |
| `curl` | Passes: HTTPS through CONNECT. |
| The `brain` CLI's providers | Passes: `brain index --embeddings` with the Gemini provider's native endpoint override, through CONNECT. Bun honours the proxy variables and `NODE_EXTRA_CA_CERTS`. |
| Headless Chromium | Passes: the page loads through CONNECT. Chrome's own background requests also go through the proxy and are recorded. |
| Socket walk | Passes in both profiles. The relay and proxy sockets are the only sockets below a mask, fixture sockets under `/run` and a home directory are unreachable, and the walk of the rest of the visible filesystem completed without finding a host socket. Before all of `/var` was masked ([#2657](https://github.com/schlessera/brain-kit/pull/2657)), a CUPS socket under `/var/snap` accepted a connection on this host. |

Every path passes. Default-on applies on every host: the server boots only on
managed native storage (#1793), and a turn whose startup view is not on it is
refused (#3314).

- **Claude.** A governed or strict Claude turn, on a subscription or an
  API-key profile, runs on its own turn proxy and the host inference relay. Every connection is a governance event, and a
  connection to an outward host waits for approval unless the call in progress
  was classified as a read or an approved outward action. Outward hosts are
  the GitHub API, mail submission (any host on port 25, 465 or 587, and the
  built-in mail-send APIs) and the policy's `outward.hosts`. The note says so.
- **Pi.** A governed or strict pi turn runs on the same turn proxy and relay,
  with the same records and outward approvals. The host keeps the credential:
  each request asks pi's own credential store on the host, so refresh and its
  writeback happen there, and the worker holds only a placeholder, shaped like
  the credential the relay sends: an Anthropic login supplied only as a
  configured header (`ANTHROPIC_AUTH_TOKEN`) gets a login-shaped placeholder,
  so the worker's pi builds the login's request (#5587). pi's tools
  keep their network through the turn proxy. The relay
  carries API keys on Anthropic Messages and OpenAI-compatible models and the
  `openai-codex` and `anthropic` logins. Anything else is refused before the
  worker starts, with the reason:
  - a key or header that runs a command (`!command`), which the host never
    runs;
  - another provider login, such as GitHub Copilot;
  - another provider API;
  - pi's `auth.json` linked into the brain.

  Before this, those turns ran with the credential inside the worker.
- **Status.** `GET /api/status` reports this as
  `runtime.workerHost.governed.egress` (`{ active, detail }`), which is
  `active: true` on every running server. `active: false` describes a brain
  that is not on managed native storage, where every governed and strict turn
  is refused; no turn runs without the turn proxy.

The native hosted proof checks the records on real managed Btrfs storage for
both backends. Each governed turn's proxied connection must be one durable
`egress_connection` governance event attributed to its turn, session, actor
and profile. Every pi model request is its own `inference: true` record
([scripts/native-proof/README.md](../../scripts/native-proof/README.md)).

**Custom inference origins.** A turn's relay forwards to the route the server
selects: the profile's `baseUrl` from `BRAIN_UI_CLAUDE_PROFILES`, else the
server's `ANTHROPIC_BASE_URL`, else `https://api.anthropic.com`. Only
first-party inference may receive the host's Claude login by default. To send
it to another origin, list that exact origin (scheme, host and port, no path)
in `BRAIN_UI_CLAUDE_OAUTH_ORIGINS`, for example
`BRAIN_UI_CLAUDE_OAUTH_ORIGINS=https://gateway.ithaca.invalid`. An unlisted
custom origin refuses the turn before its prompt is sent or the login is read.
A host that sets a custom `ANTHROPIC_BASE_URL` for subscription turns must
add this variable.

**Custom pi origins.** A pi credential may reach the origins of its
provider's built-in models. To send it elsewhere, for example where pi's
`models.json` points a provider at a gateway, list that exact origin for that
provider in `BRAIN_UI_PI_CREDENTIAL_ORIGINS`:
`BRAIN_UI_PI_CREDENTIAL_ORIGINS="anthropic=https://gateway.ithaca.invalid;openai-codex=https://codex.ithaca.invalid"`.
Each provider's list covers that provider's credential only, whether a login
or an API key. An unlisted origin refuses the turn before the credential is
read. A host that routes a pi provider to a custom origin must add it.

An API-key profile needs no listing: its key and its route come from the same
declaration in `BRAIN_UI_CLAUDE_PROFILES` (the profile's `baseUrl`, else the
server's `ANTHROPIC_BASE_URL`), so the relay sends the key only there. The
worker holds a placeholder under `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`,
the variable the profile names stays on the host, and the host login is
cleared. Project settings that move the route refuse the turn before its
prompt is sent.

**Provider policy recipients (#2695).** These origin lists authorize a
credential, not data. A governance policy's `providers` rules judge a turn by
the recipient its relay reaches. Built-in vendor origins name one, such as
`https://api.anthropic.com` for `anthropic`; any other origin is unknown, and
a turn on it sees no provider folder. If you run a gateway you trust with the
data a rule allows, name it with `BRAIN_UI_PROVIDER_RECIPIENT_ORIGINS`, for
example `BRAIN_UI_PROVIDER_RECIPIENT_ORIGINS="anthropic=https://gateway.ithaca.invalid"`.
Listing an origin in `BRAIN_UI_CLAUDE_OAUTH_ORIGINS` or
`BRAIN_UI_PI_CREDENTIAL_ORIGINS` alone does not. A turn with no proven
recipient sees no provider folder. The table and the rules are in
[supported inputs](../supported-inputs.md#governance-policy).

**Continuing a conversation under provider rules (#2726).** A turn whose
provider rules mask a folder continues an existing conversation only if the
server recorded that the conversation was born with that folder masked and
kept it masked on every turn since. A conversation started before the rule,
on a route that could see the folder, or on a server that kept no such record
is refused with a request to start a new conversation, before any of its
history is copied to a worker or sent; the saved transcript is not changed.
The same holds for a handoff from such a conversation, and drafting its
handoff summary is refused. Expect existing conversations to need a fresh start
the first time you add a provider rule.

### Untrusted input (#1667)

For interactive and voice turns, the host recorder marks the session tainted
when an admitted call returns untrusted content: web fetch and search tools,
reads (including brain-kit's own document readers) under `.brain-ui/inbox/`
or `workspaces/`, results from an MCP server
other than brain-kit's own, and Bash calls that visibly fetch content or that
the classifier cannot rule out as network-free. Static `ls` and `brain search`
calls remain clean; shell substitutions, redirections, scripts and unknown
wrappers do not borrow that exemption
(`commandTaintSource`, `packages/ui-server/src/activity/command-taint.ts`).
The first source is kept as a session `taint` governance event, using the same
SQLite transaction for the existing-source check and write
(`recordFirstTaint`, `packages/ui-server/src/governance/session-taint.ts`).
The recorder waits for a tool result and excludes known denied calls; failed
calls can still return untrusted partial output. It records the source kind
and tool name, without copying command text or content into the payload. If
the record cannot be written, the turn stops.

A tainted session's outward actions all ask, whatever `outward.allow` says,
on both backends. On the turn proxy, every admitted connection other than the
inference relay taints the session too, and a tainted session's new
connections reach only `taint.egress.allow` and hosts its proxies already
admitted. In an interactive turn, a connection to any other host first shows
a permission card naming the host and what tainted the session; allowing it
admits that host for the rest of the session (#3430). Voice turns refuse
without a card. With `taint.classifier: heuristics` in the governance policy
(off by default), the host also judges each call a tainted session makes
before it runs (#4088): a call that looks like it carries the session's
notes out is refused, or asks with the reason on the card, even to a host
the session already reached, and a clean read admits the hosts it names
without the card while it runs. Adding `taint.judge: { mode: jev }` (also
off by default) puts the heuristics' ambiguous calls to Jev with the host's
`TYPESAFE_API_KEY` instead of asking (#4089). Each such call is metered in the
turn budgets, and without the key, an answer, or budget it asks as before. Refusals, including a declined card, are `egress_denial`
events with reason `taint_allowlist`. Every refusal with a policy cause
(taint, the deny or allow list, the byte ceiling, an unapproved outward host)
answers with a status text and a body naming that cause, so `curl -v`, `git`
and HTTP clients show it, and a relayed provider request the proxy refused
reports it in `error.message` and `error.reason` (#3431).
Every governed and strict turn runs on the proxy; a turn that cannot is
refused (#3314). On a turn behind the proxy, the Bash
classifier above is off: the proxy's connection taint is the shell signal, so
ordinary commands such as `brain diagram --help` leave the session clean, and
a shell read of an untrusted file that opens no connection does not taint it
(#3429). Files the
user marks untrusted are not a source yet. The rules are in
[the decision record](../decisions/governed-writable-workers.md#untrusted-input-g6).

## Paid CLI provider qualification

The offline transport audit for [#2277](https://github.com/schlessera/brain-kit/issues/2277)
qualifies existing first-party request shapes. The
[metered provider relay](#metered-provider-relay-1673) built on it in
[#1673](https://github.com/schlessera/brain-kit/issues/1673) relays the rows
below except video and JeV; [#2738](https://github.com/schlessera/brain-kit/issues/2738)
added video and [#3792](https://github.com/schlessera/brain-kit/issues/3792)
JeV, for turn workers.

| CLI consumer / provider | Credential selection | Native destination and request family | Accounting at the consumer |
| --- | --- | --- | --- |
| `index --embeddings`, hybrid `search` / Gemini embeddings | `apiKeyEnv`, default `GEMINI_API_KEY`; SDK client initialized lazily | Installed Google SDK; `GOOGLE_GEMINI_BASE_URL` override; POST model embed/batchEmbed; text/query and inline image/PDF | Vectors only; raw HTTP usage is lost by the installed SDK converter |
| `process`, enrichment, asset descriptions / Gemini completions | `apiKeyEnv`, default `GEMINI_API_KEY`; lazy SDK client | Same SDK endpoint resolution; POST generateContent; image/PDF inline; video uses Files upload, polling and deletion | Completion text only |
| Completion consumers / Anthropic | `apiKeyEnv`, default `ANTHROPIC_API_KEY`; lookup per call | Fixed `https://api.anthropic.com/v1/messages`; POST JSON with `x-api-key` | Completion text only; raw response usage is discarded |
| `image <prompt>` / OpenAI | `OPENAI_API_KEY` | `OPENAI_BASE_URL`, default `https://api.openai.com/v1`; JSON generations or multipart edits with references/mask | Internal raw usage; estimated cost when the current model table supports it |
| `image <prompt>` / Gemini | `GEMINI_API_KEY` | `GEMINI_BASE_URL`, default `https://generativelanguage.googleapis.com/v1beta`; POST Interactions | Internal raw usage; model/resolution estimate, not a provider invoice |
| Reranked search / JeV (unqualified by this audit) | Configured `apiKeyEnv`, default `TYPESAFE_API_KEY` | Configured `baseUrl`, default `https://api.typesafe.ai/v1/systemone`; POST JSON | Separate usage-bearing direct request; no CLI relay coverage inferred |

The factories and concrete recipient provenance are implemented at
(`geminiEmbeddings`, `packages/core/src/providers/embeddings/gemini.ts`),
(`geminiCompletions`, `packages/core/src/providers/completions/gemini.ts`),
(`anthropicCompletions`, `packages/core/src/providers/completions/anthropic.ts`)
and (`jevReranker`, `packages/core/src/providers/rerankers/jev.ts`).
Configured model labels, endpoint overrides and key-variable names select native
routing; none grants permission to release a host-held credential.

The [qualification and proposed integration contract](paid-cli-provider-qualification.md)
records actual offline controls, SDK accounting loss, media lifecycle constraints
and the host-side admission/receipt design needed before activation. Existing
CLI JSON envelopes and ordinary backend defaults remain unchanged.


### Root dependency protection

Root dependencies continue to use the protected in-brain `node_modules` and
its existing alias walk. No module-store installation, activation, generation
binding or collection is enabled. Ignored dependencies inside a checkout are
disposable; root dependencies remain protected because later turns use them.
Operational state retains the existing path and alias guard; no filesystem
identity fast path or proof-mode status field is enabled.
